"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { clearCart, pruneCart, setQuantity, useCart, usePrunedCount } from "@/lib/cart";
import { formatPrice } from "@/lib/format";
import { inputClass, sendForm, web3formsKey } from "@/lib/web3forms";
import { ConfirmationCopy } from "./ConfirmationCopy";

export type OrderProduct = {
  slug: string;
  name: string;
  price: number;
  digital: boolean;
  onRequest: boolean;
  extras?: { name: string; price: number }[];
  stock?: number | null;
  /** Aufpreis zweites Symbol; null = nicht angeboten */
  secondSymbolPrice?: number | null;
};
type Status = "idle" | "sending" | "success" | "error";
type Payment = "invoice" | "twint";
type Placed = {
  orderNo: string;
  total: number;
  payment: Payment;
  hasRequests: boolean;
  email: string;
  summary: string;
};

// Kurze, gut lesbare Nummer, damit Evi Zahlungen (TWINT, QR-Rechnung) zuordnen kann
function newOrderNumber() {
  const d = new Date();
  const ymd = `${d.getFullYear() % 100}`.padStart(2, "0") + `${d.getMonth() + 1}`.padStart(2, "0") + `${d.getDate()}`.padStart(2, "0");
  return `EU-${ymd}-${Math.floor(1000 + Math.random() * 9000)}`;
}

export function OrderForm({
  products,
  shippingOptions,
  envelopeMaxItems,
  freeShippingFrom,
  giftWrapPrice,
  twintLink,
}: {
  products: OrderProduct[];
  /** envelope = Versandtasche für kleine Sendungen, sonst Paket */
  shippingOptions: { name: string; price: number; envelope?: boolean }[];
  /** Versandtasche bis zu so vielen (nicht digitalen) Produkten */
  envelopeMaxItems: number;
  freeShippingFrom?: number;
  giftWrapPrice?: number;
  /** TWINT-Zahlungslink aus dem Studio (der QR-Code selbst darf laut TWINT nicht online stehen) */
  twintLink?: string;
}) {
  const cart = useCart();
  const [status, setStatus] = useState<Status>("idle");
  const removed = usePrunedCount();

  // Artikel, die es nicht mehr gibt (gelöscht, umbenannt, ausgeschaltet), aus dem Browser-Speicher entfernen
  useEffect(() => pruneCart(products.map((p) => p.slug)), [products]);
  const removedNotice =
    removed > 0 ? (
      <p className="rounded-lg bg-sand/60 p-3 text-sm text-muted">
        {removed === 1 ? "Ein Artikel ist" : `${removed} Artikel sind`} nicht mehr erhältlich und{" "}
        {removed === 1 ? "wurde" : "wurden"} aus deinem Warenkorb entfernt.
      </p>
    ) : null;
  const [giftWrap, setGiftWrap] = useState(false);
  const [otherAddress, setOtherAddress] = useState(false);
  const [shippingChoice, setShippingChoice] = useState<string | null>(null);
  const [payment, setPayment] = useState<Payment>("invoice");
  const [placed, setPlaced] = useState<Placed | null>(null);

  // Aktuelle Namen und Preise aus Sanity; ausverkaufte/gelöschte Produkte fallen weg
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  const counted = new Map<string, number>();
  const lines = cart.flatMap((item) => {
    const product = bySlug.get(item.slug);
    if (!product) return [];
    // Aufpreise der gewählten Zusatzoptionen nach aktuellem Stand in Sanity
    const extras = (product.extras ?? []).filter((e) => item.extras?.includes(e.name));
    // Zweites Symbol nach aktuellem Aufpreis (fällt weg, wenn das Produkt es nicht mehr anbietet)
    const secondSymbol = item.symbol2 && product.secondSymbolPrice != null ? product.secondSymbolPrice : null;
    const unitPrice = product.price + extras.reduce((sum, e) => sum + e.price, 0) + (secondSymbol ?? 0);
    // Mehr bestellt als an Lager (über alle Zeilen desselben Produkts) → diese Zeile auf Anfrage
    const before = counted.get(item.slug) ?? 0;
    counted.set(item.slug, before + item.quantity);
    const overStock = typeof product.stock === "number" && before + item.quantity > product.stock;
    return [{ ...item, product, extras, secondSymbol, unitPrice, overStock, onRequest: product.onRequest || overStock }];
  });
  const subtotal = lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
  const needsShipping = lines.some((l) => !l.product.digital);
  const canGiftWrap = needsShipping && giftWrapPrice !== undefined;
  const wrapping = canGiftWrap && giftWrap ? giftWrapPrice : 0;
  // Bis envelopeMaxItems Produkte ohne Geschenkverpackung: Versandtasche, sonst Paket (digitale zählen nicht)
  const physicalItems = lines.reduce((sum, l) => sum + (l.product.digital ? 0 : l.quantity), 0);
  const envelope = !wrapping && physicalItems <= envelopeMaxItems && shippingOptions.some((o) => o.envelope);
  const fitting = shippingOptions.filter((o) => Boolean(o.envelope) === envelope);
  const options = fitting.length ? fitting : shippingOptions;
  const shippingOption = options.find((o) => o.name === shippingChoice) ?? options[0];
  const freeShipping = freeShippingFrom !== undefined && subtotal >= freeShippingFrom;
  // «Gratisversand ab» gilt für die erste (Standard-)Versandart
  const shipping = !needsShipping || (freeShipping && shippingOption === options[0]) ? 0 : shippingOption.price;
  const total = subtotal + shipping + wrapping;
  const hasRequests = lines.some((l) => l.onRequest);
  // TWINT nur mit hinterlegtem Zahlungslink und ohne Produkte auf Anfrage (dort steht der Preis noch nicht fest)
  const canTwint = Boolean(twintLink) && !hasRequests;
  const paymentMethod: Payment = canTwint ? payment : "invoice";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus("sending");
    const form = new FormData(event.currentTarget);
    const orderNo = newOrderNumber();
    const order = lines
      .map((l) => {
        const details = [
          l.onRequest && (l.overStock ? "AUF ANFRAGE – mehr bestellt als an Lager" : "AUF ANFRAGE – Verfügbarkeit prüfen"),
          l.color && `Farbe ${l.color}`,
          l.size && `Grösse ${l.size}`,
          ...(l.custom ?? []).map((c) => `${c.label}: ${c.value}`),
          ...l.extras.map((e) => `${e.name} (+${formatPrice(e.price)})`),
          l.symbol && `Symbol ${l.symbol}`,
          l.secondSymbol !== null && `2. Symbol ${l.symbol2} (+${formatPrice(l.secondSymbol)})`,
          l.name && `Namenwunsch: «${l.name}»`,
          l.text && `Bemerkung/Wunsch: «${l.text}»`,
        ]
          .filter(Boolean)
          .map((d) => `\n    → ${d}`)
          .join("");
        return `${l.quantity} × ${l.product.name} à ${formatPrice(l.unitPrice)}${l.product.digital ? " (digital)" : ""}${details}`;
      })
      .join("\n");
    const address = String(form.get("address") ?? "").trim();
    const shippingAddress = otherAddress ? String(form.get("shippingAddress") ?? "").trim() : "";
    const message = String(form.get("message") ?? "").trim();
    const nextSteps =
      paymentMethod === "twint"
        ? `Bezahlung per TWINT: ${formatPrice(total)} an evi’s universum, wenn möglich mit der Bestellnummer als Mitteilung.`
        : hasRequests
          ? "Bei Produkten auf Anfrage prüfe ich zuerst, ob ich deinen Wunsch umsetzen kann, und melde mich bei dir. Danach erhältst du eine QR-Rechnung per E-Mail."
          : "Du erhältst in den nächsten Tagen eine QR-Rechnung per E-Mail. Sobald die Zahlung eingegangen ist, mache ich mich an die Arbeit.";
    // Kopie für die Kundin (Anzeige, Mail an sich selbst, Ausdruck)
    const summary = [
      `Bestellnummer: ${orderNo}`,
      `Datum: ${new Date().toLocaleDateString("de-CH")}`,
      "",
      order,
      "",
      `Zwischentotal: ${formatPrice(subtotal)}`,
      needsShipping &&
        `Versand (${shippingOption.name}): ${shipping === 0 ? "gratis" : formatPrice(shipping)}`,
      wrapping > 0 && `Geschenkverpackung: ${formatPrice(wrapping)}`,
      `Total: ${formatPrice(total)}${hasRequests ? " (Produkte auf Anfrage noch nicht definitiv)" : ""}`,
      "",
      `Zahlung: ${paymentMethod === "twint" ? "TWINT" : "QR-Rechnung per E-Mail"}`,
      `Name: ${form.get("name")}`,
      `E-Mail: ${form.get("email")}`,
      address ? `Adresse:\n${address}` : null,
      shippingAddress ? `Versandadresse:\n${shippingAddress}` : null,
      message ? `Nachricht: ${message}` : null,
      "",
      nextSteps,
    ]
      .filter((line) => line !== false && line !== null)
      .join("\n");

    try {
      await sendForm({
        subject: `${hasRequests ? "Neue Bestellung/Anfrage" : "Neue Bestellung"} ${orderNo} von ${form.get("name")}`,
        botcheck: form.get("botcheck"),
        Bestellnummer: orderNo,
        Zahlungsart:
          paymentMethod === "twint"
            ? "TWINT – Kundin bezahlt direkt nach der Bestellung über den Zahlungslink (Zahlungseingang prüfen)"
            : "QR-Rechnung per E-Mail",
        Name: form.get("name"),
        email: form.get("email"),
        Adresse: form.get("address") || "–",
        Versandadresse: !needsShipping
          ? "– (nur digitale Produkte)"
          : otherAddress
            ? form.get("shippingAddress")
            : "wie Adresse",
        Bestellung: order,
        Zwischentotal: formatPrice(subtotal),
        Versand: needsShipping ? `${shippingOption.name}: ${formatPrice(shipping)}` : "– (nur digitale Produkte)",
        Geschenkverpackung: wrapping ? `Ja (+${formatPrice(wrapping)})` : "Nein",
        Total: formatPrice(total),
        Nachricht: form.get("message") || "–",
      });
      setPlaced({ orderNo, total, payment: paymentMethod, hasRequests, email: String(form.get("email")), summary });
      // Lagerbestand abziehen (Cloudflare-Worker); scheitert das, ist die Bestellung trotzdem verschickt
      const tracked = lines.filter((l) => typeof l.product.stock === "number");
      if (tracked.length) {
        fetch("/api/stock", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: tracked.map((l) => ({ slug: l.slug, quantity: l.quantity })) }),
          keepalive: true,
        }).catch(() => {});
      }
      clearCart();
      setStatus("success");
    } catch {
      setStatus("error");
    }
  }

  if (status === "success" && placed) {
    if (placed.payment === "twint" && twintLink) {
      return (
        <div className="flex flex-col gap-5 rounded-2xl bg-white p-6 shadow-sm">
          <div>
            <h2 className="mb-2 font-serif text-3xl">Vielen Dank für deine Bestellung! ♡</h2>
            <p className="text-muted">
              Bestellnummer <strong className="text-ink">{placed.orderNo}</strong> – jetzt nur noch mit TWINT bezahlen:
            </p>
          </div>
          <dl className="grid gap-3 rounded-xl bg-sand/60 p-4 sm:grid-cols-2">
            <div>
              <dt className="text-sm text-muted">Betrag</dt>
              <dd className="flex items-center gap-3">
                <strong className="text-2xl text-ink">{formatPrice(placed.total)}</strong>
                <CopyButton value={placed.total.toFixed(2)} label="Betrag kopieren" />
              </dd>
            </div>
            <div>
              <dt className="text-sm text-muted">Bestellnummer (als Mitteilung)</dt>
              <dd className="flex items-center gap-3">
                <strong className="text-lg text-ink">{placed.orderNo}</strong>
                <CopyButton value={placed.orderNo} label="Bestellnummer kopieren" />
              </dd>
            </div>
          </dl>
          <a
            href={twintLink}
            target="_blank"
            rel="noopener noreferrer"
            className="self-start rounded-full bg-accent px-6 py-3 text-lg font-semibold text-white hover:bg-accent-dark"
          >
            Jetzt mit TWINT bezahlen
          </a>
          <ol className="flex list-decimal flex-col gap-2 pl-5 text-muted">
            <li>Auf «Jetzt mit TWINT bezahlen» tippen – auf dem Handy öffnet sich die TWINT-App, am Computer die Zahlungsseite von TWINT.</li>
            <li>
              Falls TWINT danach fragt: Betrag <strong className="text-ink">{formatPrice(placed.total)}</strong> und als Mitteilung die
              Bestellnummer <strong className="text-ink">{placed.orderNo}</strong> eingeben.
            </li>
            <li>Zahlung bestätigen – fertig! Sobald sie eingegangen ist, mache ich mich an die Arbeit.</li>
          </ol>
          <p className="text-sm text-muted">Klappt es nicht, schreib mir einfach – dann schicke ich dir eine QR-Rechnung.</p>
          <OrderCopy placed={placed} />
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-5 rounded-2xl bg-white p-6 shadow-sm">
        <div>
          <h2 className="mb-2 font-serif text-3xl">Vielen Dank für deine Bestellung! ♡</h2>
          <p className="text-muted">
            Bestellnummer <strong className="text-ink">{placed.orderNo}</strong>
          </p>
        </div>
        <p className="text-muted">
          {placed.hasRequests
            ? "Bei Produkten auf Anfrage prüfe ich zuerst, ob ich deinen Wunsch umsetzen kann, und melde mich bei dir. Danach erhältst du eine QR-Rechnung per E-Mail."
            : "Du erhältst in den nächsten Tagen eine QR-Rechnung per E-Mail. Sobald die Zahlung eingegangen ist, mache ich mich an die Arbeit."}
        </p>
        <OrderCopy placed={placed} />
      </div>
    );
  }

  if (lines.length === 0) {
    return (
      <div className="flex flex-col items-start gap-4">
        {removedNotice}
        <p className="text-muted">Dein Warenkorb ist noch leer.</p>
        <Link href="/shop" className="rounded-full bg-accent px-6 py-3 text-white hover:bg-accent-dark">
          Zum Shop
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-6">
      {!web3formsKey && (
        <p className="rounded-lg bg-yellow-100 p-3 text-sm text-yellow-900">
          NEXT_PUBLIC_WEB3FORMS_KEY fehlt – das Formular kann noch nicht versendet werden.
        </p>
      )}

      <section className="flex flex-col gap-3">
        <ul className="flex flex-col gap-3">
          {lines.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-4 rounded-lg bg-white px-4 py-3">
              <div className="min-w-0">
                <p>
                  {l.product.name}
                  {l.onRequest && (
                    <span className="ml-2 rounded-full bg-mint/60 px-2 py-0.5 text-xs">auf Anfrage</span>
                  )}
                </p>
                {l.overStock && !l.product.onRequest && (
                  <p className="text-xs text-accent">
                    Nur noch {l.product.stock} an Lager – den Rest fertige ich auf Anfrage an.
                  </p>
                )}
                <p className="text-sm text-muted">
                  {[
                    formatPrice(l.unitPrice),
                    l.color,
                    l.size && `Grösse ${l.size}`,
                    ...(l.custom ?? []).map((c) => `${c.label}: ${c.value}`),
                    ...l.extras.map((e) => e.name),
                    l.symbol && `Symbol ${l.symbol}`,
                    l.secondSymbol !== null && `2. Symbol ${l.symbol2}`,
          l.secondSymbol !== null && `2. Symbol ${l.symbol2} (+${formatPrice(l.secondSymbol)})`,
                    l.name && `Name «${l.name}»`,
                    l.text && `«${l.text}»`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => setQuantity(l.id, l.quantity - 1)}
                  className="size-8 rounded-full border border-sand hover:border-accent"
                  aria-label={`${l.product.name}: eins weniger`}
                >
                  −
                </button>
                <span className="w-7 text-center" aria-label="Anzahl">
                  {l.quantity}
                </span>
                <button
                  type="button"
                  onClick={() => setQuantity(l.id, l.quantity + 1)}
                  className="size-8 rounded-full border border-sand hover:border-accent"
                  aria-label={`${l.product.name}: eins mehr`}
                >
                  +
                </button>
                <button
                  type="button"
                  onClick={() => setQuantity(l.id, 0)}
                  className="ml-2 text-sm text-muted hover:text-red-700"
                >
                  Entfernen
                </button>
              </div>
            </li>
          ))}
        </ul>
        {removedNotice}
        {needsShipping && options.length > 1 && (
          <fieldset className="ml-auto flex w-full max-w-xs flex-col gap-1 text-sm">
            <legend className="mb-1">Versandart</legend>
            {options.map((option, i) => (
              <label key={option.name} className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="shippingOption"
                    checked={shippingOption === option}
                    onChange={() => setShippingChoice(option.name)}
                    className="size-4 accent-accent"
                  />
                  {option.name}
                </span>
                <span className="text-muted">
                  {freeShipping && i === 0 ? "gratis" : formatPrice(option.price)}
                </span>
              </label>
            ))}
          </fieldset>
        )}
        <dl className="ml-auto grid w-full max-w-xs grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
          <dt className="text-muted">Zwischentotal</dt>
          <dd className="text-right">{formatPrice(subtotal)}</dd>
          {needsShipping && (
            <>
              <dt className="text-muted">{shippingOption.name}</dt>
              <dd className="text-right">{shipping === 0 ? "gratis" : formatPrice(shipping)}</dd>
            </>
          )}
          {wrapping > 0 && (
            <>
              <dt className="text-muted">Geschenkverpackung</dt>
              <dd className="text-right">{formatPrice(wrapping)}</dd>
            </>
          )}
          <dt className="border-t border-sand pt-1 text-base">Total</dt>
          <dd className="border-t border-sand pt-1 text-right text-base font-semibold">{formatPrice(total)}</dd>
        </dl>
        {needsShipping && freeShippingFrom !== undefined && !freeShipping && (
          <p className="text-right text-xs text-muted">Gratisversand ab {formatPrice(freeShippingFrom)}</p>
        )}
        <Link href="/shop" className="self-start text-sm text-accent hover:text-accent-dark">
          ← Weiter einkaufen
        </Link>
      </section>

      <fieldset className="flex flex-col gap-4">
        <legend className="mb-3 font-serif text-2xl">Deine Angaben</legend>
        <label className="flex flex-col gap-1 text-sm">
          Name
          <input name="name" required autoComplete="name" className={inputClass} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          E-Mail
          <input name="email" type="email" required autoComplete="email" className={inputClass} />
        </label>
        {needsShipping && (
          <>
            <label className="flex flex-col gap-1 text-sm">
              Deine Adresse
              <textarea
                name="address"
                required
                rows={3}
                autoComplete="street-address"
                placeholder={"Strasse Nr.\nPLZ Ort"}
                className={inputClass}
              />
            </label>
            {canGiftWrap && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={giftWrap}
                  onChange={(e) => setGiftWrap(e.target.checked)}
                  className="size-4 accent-accent"
                />
                Als Geschenk verpacken <span className="text-muted">+ {formatPrice(giftWrapPrice)}</span>
              </label>
            )}
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={otherAddress}
                onChange={(e) => setOtherAddress(e.target.checked)}
                className="size-4 accent-accent"
              />
              An eine andere Adresse senden (z. B. direkt an die beschenkte Person)
            </label>
            {otherAddress && (
              <label className="flex flex-col gap-1 text-sm">
                Versandadresse
                <textarea
                  name="shippingAddress"
                  required
                  rows={3}
                  placeholder={"Vorname Name\nStrasse Nr.\nPLZ Ort"}
                  className={inputClass}
                />
              </label>
            )}
          </>
        )}
        <label className="flex flex-col gap-1 text-sm">
          Nachricht (optional)
          <textarea name="message" rows={3} className={inputClass} />
        </label>
        {/* Spam-Schutz: für Menschen unsichtbar, Bots füllen es aus */}
        <input type="checkbox" name="botcheck" className="hidden" tabIndex={-1} autoComplete="off" />
      </fieldset>

      {twintLink && (
        <fieldset className="flex flex-col gap-2 text-sm">
          <legend className="mb-3 font-serif text-2xl">Bezahlung</legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="payment"
              checked={paymentMethod === "invoice"}
              onChange={() => setPayment("invoice")}
              className="size-4 accent-accent"
            />
            QR-Rechnung per E-Mail
          </label>
          <label className={`flex items-center gap-2 ${canTwint ? "" : "text-muted"}`}>
            <input
              type="radio"
              name="payment"
              checked={paymentMethod === "twint"}
              onChange={() => setPayment("twint")}
              disabled={!canTwint}
              className="size-4 accent-accent"
            />
            TWINT – direkt nach der Bestellung bezahlen
          </label>
          {!canTwint && (
            <p className="text-xs text-muted">
              Bei Produkten auf Anfrage ist TWINT nicht möglich – du erhältst eine QR-Rechnung, sobald ich deinen
              Wunsch geprüft habe.
            </p>
          )}
        </fieldset>
      )}

      {status === "error" && (
        <p className="text-sm text-red-700">
          Die Bestellung konnte nicht gesendet werden. Bitte versuche es nochmals oder schreib mir eine E-Mail.
        </p>
      )}

      <button
        type="submit"
        disabled={status === "sending" || !web3formsKey}
        className="self-start rounded-full bg-accent px-6 py-3 text-white hover:bg-accent-dark disabled:opacity-50"
      >
        {status === "sending" ? "Wird gesendet …" : "Verbindlich bestellen"}
      </button>
      <p className="text-xs text-muted">
        {paymentMethod === "twint"
          ? "Nach dem Absenden zeige ich dir den Betrag und den Knopf zum Bezahlen mit TWINT."
          : "Du bezahlst bequem per QR-Rechnung, die du nach der Bestellung per E-Mail erhältst."} Es gelten die{" "}
        <Link href="/agb" className="underline">
          AGB
        </Link>{" "}
        und die{" "}
        <Link href="/datenschutz" className="underline">
          Datenschutzerklärung
        </Link>
        .
      </p>
    </form>
  );
}

function OrderCopy({ placed }: { placed: Placed }) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-serif text-2xl">Deine Bestellung</h3>
      <ConfirmationCopy
        email={placed.email}
        subject={`Meine Bestellung ${placed.orderNo} bei evi’s universum`}
        summary={placed.summary}
      />
    </div>
  );
}

/** Kleiner Knopf, der einen Wert in die Zwischenablage kopiert (zum Einfügen in TWINT) */
function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          // Zwischenablage nicht erlaubt: Wert steht ja daneben
        }
      }}
      aria-label={label}
      className="rounded-full border border-ink/20 px-3 py-1 text-xs font-semibold text-muted hover:border-ink hover:text-ink"
    >
      {copied ? "Kopiert ✓" : "Kopieren"}
    </button>
  );
}

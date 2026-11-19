/**
 * Square `Money` objects are `{amount, currency}` with `amount` an integer in the
 * currency's smallest unit (ISO 4217 minor unit): 100 = $1.00, 100 = ¥100, 1000 =
 * 1.000 KWD. Convert exactly with the currency's exponent from a table, never `/100`.
 *
 * Every money column in this worker is DECIMAL(18,4) (the commerce vocabulary type),
 * carried as a bigint holding the unscaled value: value × 10^4.
 */

/** Money columns are DECIMAL(MONEY_PRECISION, MONEY_SCALE). */
export const MONEY_PRECISION = 18;
export const MONEY_SCALE = 4;

/** ISO 4217 minor-unit exponents that are not 2 (Square follows ISO 4217). */
const EXPONENTS: Record<string, number> = {
  // zero-decimal
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  // three-decimal
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  // four-decimal
  CLF: 4,
  UYW: 4,
};

/** Minor-unit digits for an ISO 4217 code (2 unless the table says otherwise). */
export function currencyExponent(currency: string): number {
  return EXPONENTS[currency.toUpperCase()] ?? 2;
}

/** Shape of a Square Money object. */
export interface Money {
  amount?: number | string | bigint | null;
  currency?: string | null;
}

function minorUnits(amount: unknown): bigint | null {
  if (typeof amount === "bigint") return amount;
  if (typeof amount === "number" && Number.isSafeInteger(amount)) return BigInt(amount);
  if (typeof amount === "string" && /^-?\d+$/.test(amount)) return BigInt(amount);
  return null;
}

/** Minor units of `currency` → unscaled DECIMAL(18,4), exactly. */
export function minorToDecimal(amount: unknown, currency: unknown): bigint | null {
  if (typeof currency !== "string" || currency === "") return null;
  const minor = minorUnits(amount);
  if (minor === null) return null;
  const shift = MONEY_SCALE - currencyExponent(currency);
  // Exponents above the scale (none in ISO 4217 today) would lose digits: refuse.
  if (shift < 0) return null;
  return minor * 10n ** BigInt(shift);
}

/** A Square Money object → unscaled DECIMAL(18,4), or null when absent. */
export function moneyToDecimal(m: Money | null | undefined): bigint | null {
  if (!m) return null;
  return minorToDecimal(m.amount, m.currency ? m.currency.toUpperCase() : null);
}

/** The minor-unit amount of a Money object as a bigint (0 when absent). */
export function minor(m: Money | null | undefined): bigint {
  return (m && minorUnits(m.amount)) ?? 0n;
}

/** Render an unscaled DECIMAL(18,4) as text (tests, logs). */
export function formatDecimal(unscaled: bigint): string {
  const neg = unscaled < 0n;
  const abs = neg ? -unscaled : unscaled;
  const s = abs.toString().padStart(MONEY_SCALE + 1, "0");
  return `${neg ? "-" : ""}${s.slice(0, -MONEY_SCALE)}.${s.slice(-MONEY_SCALE)}`;
}

/**
 * A Square decimal quantity string ("2", "1.5", "0.25") → unscaled DECIMAL(18,5)
 * (Square allows up to five fractional digits).
 */
export function quantityToDecimal(q: unknown): bigint | null {
  if (typeof q === "number" && Number.isFinite(q)) q = String(q);
  if (typeof q !== "string") return null;
  const m = q.trim().match(/^(-?)(\d+)(?:\.(\d{1,5}))?$/);
  if (!m) return null;
  const [, sign, whole, frac = ""] = m;
  const v = BigInt(whole as string) * 100000n + BigInt(`${frac}00000`.slice(0, 5));
  return sign === "-" ? -v : v;
}

/**
 * A Square quantity string → unscaled DECIMAL(18,4) (the commerce vocabulary's quantity type).
 * Exact for up to four fractional digits; a fifth digit (Square allows five) is rounded half
 * away from zero.
 */
export function quantityToDecimal4(q: unknown): bigint | null {
  const d = quantityToDecimal(q);
  if (d === null) return null;
  const neg = d < 0n;
  const abs = neg ? -d : d;
  const r = (abs + 5n) / 10n;
  return neg ? -r : r;
}

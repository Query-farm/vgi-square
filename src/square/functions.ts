/**
 * Scalar helpers for Square money: convert integer minor units to exact decimals
 * with the currency's ISO 4217 exponent (the same conversion every table uses).
 * They need no credentials or network.
 */

import { decimal128, defineScalarFunction, int32, int64, utf8, type VgiBatch } from "@query-farm/vgi";
import { objectTags } from "../meta.ts";
import { currencyExponent, MONEY_PRECISION, MONEY_SCALE, minorToDecimal } from "./money.ts";

function column<T>(batch: VgiBatch, i: number): (T | null)[] {
  return Array.from((batch.getChildAt(i) ?? []) as Iterable<T | null>);
}

const CURRENCY_DOC = "Three-letter ISO 4217 currency code of the amount (case-insensitive); NULL in, NULL out.";

export const minorToDecimalFn = defineScalarFunction({
  name: "minor_to_decimal",
  description: "Convert a Square minor-unit amount to an exact DECIMAL(18,4) using the currency's exponent",
  params: { amount: int64(), currency: utf8() },
  argDocs: {
    amount: "Amount in the currency's smallest unit, as in a Square Money object (cents, yen, fils).",
    currency: CURRENCY_DOC,
  },
  returns: decimal128(MONEY_PRECISION, MONEY_SCALE),
  compute: (batch) => {
    const amounts = column<bigint | number>(batch, 0);
    const currencies = column<string>(batch, 1);
    return amounts.map((a, i) => {
      const c = currencies[i];
      return a == null || c == null || c === "" ? null : minorToDecimal(a, c.toUpperCase());
    });
  },
  tags: objectTags({
    title: "Minor Units to Decimal",
    category: "money",
    keywords: "money, minor units, cents, currency exponent, decimal, jpy, kwd, square money",
    docLlm:
      "Convert an integer amount in a currency's smallest unit (Square Money.amount) to an exact `DECIMAL(18,4)` " +
      "in the major unit, using the ISO 4217 exponent of `currency`: 1599 USD is 15.99, 1500 JPY is 1500 (zero " +
      "decimals), 1250 KWD is 1.250 (three decimals). Never divides by 100 blindly. NULL amount or currency " +
      "returns NULL. Use it on raw Square amounts from other sources; the square tables already apply it.",
    docMd:
      "## minor_to_decimal(amount, currency)\n\nExact major-unit amount from Square minor units: " +
      "`1599, 'USD'` gives 15.9900, `1500, 'JPY'` gives 1500.0000, `1250, 'KWD'` gives 1.2500.",
  }),
  examples: [
    {
      sql:
        "SELECT c AS currency, square.main.minor_to_decimal(1250, c) AS amount " +
        "FROM (VALUES ('USD'), ('JPY'), ('KWD')) t(c) ORDER BY c",
      description: "The same 1250 minor units in a 2-, 0- and 3-decimal currency",
    },
  ],
});

export const currencyExponentFn = defineScalarFunction({
  name: "currency_exponent",
  description: "Number of minor-unit digits of an ISO 4217 currency (USD 2, JPY 0, KWD 3)",
  params: { currency: utf8() },
  argDocs: { currency: CURRENCY_DOC },
  returns: int32,
  compute: (batch) => column<string>(batch, 0).map((c) => (c == null || c === "" ? null : currencyExponent(c))),
  tags: objectTags({
    title: "Currency Exponent",
    category: "money",
    keywords: "currency exponent, minor unit, decimals, iso 4217, zero-decimal currency",
    docLlm:
      "Return the number of decimal digits of a currency's minor unit per ISO 4217, as Square applies it: " +
      "2 for most currencies, 0 for JPY, KRW, VND, ISK and other zero-decimal currencies, 3 for KWD, BHD, JOD, " +
      "OMR, TND, IQD and LYD, 4 for CLF and UYW. NULL in, NULL out.",
    docMd:
      "## currency_exponent(currency)\n\nMinor-unit digits of a currency: USD 2, JPY 0, KWD 3. Divide a Square " +
      "amount by 10 to this power to get the major-unit value.",
  }),
  examples: [
    {
      sql:
        "SELECT c AS currency, square.main.currency_exponent(c) AS digits " +
        "FROM (VALUES ('USD'), ('JPY'), ('KWD')) t(c) ORDER BY digits",
      description: "Minor-unit digits of three currencies",
    },
  ],
});

minorToDecimalFn.meta.tags = {
  ...minorToDecimalFn.meta.tags,
  "vgi.executable_examples": JSON.stringify([
    {
      description: "1250 minor units in USD, JPY and KWD",
      sql:
        "SELECT c AS currency, square.main.minor_to_decimal(1250, c) AS amount " +
        "FROM (VALUES ('USD'), ('JPY'), ('KWD')) t(c) ORDER BY c",
      expected_result: [
        ["JPY", "1250.0000"],
        ["KWD", "1.2500"],
        ["USD", "12.5000"],
      ],
    },
  ]),
};

currencyExponentFn.meta.tags = {
  ...currencyExponentFn.meta.tags,
  "vgi.executable_examples": JSON.stringify([
    {
      description: "Exponents of a zero-, two- and three-decimal currency",
      sql:
        "SELECT c AS currency, square.main.currency_exponent(c) AS digits " +
        "FROM (VALUES ('USD'), ('JPY'), ('KWD')) t(c) ORDER BY digits",
      expected_result: [
        ["JPY", 0],
        ["USD", 2],
        ["KWD", 3],
      ],
    },
  ]),
};

export const FUNCTIONS = [minorToDecimalFn, currencyExponentFn];

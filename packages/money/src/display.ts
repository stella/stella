/**
 * Renders a stored minor-unit amount as text.
 *
 * Separate from `format.ts` for code that shows an amount and reads none, such
 * as an error message the web app loads at startup.
 *
 * The locale is always a parameter. A package cannot read the reader's
 * formatting locale, and one that guessed would render a number differently
 * from the app around it.
 */

import { panic, Result } from "better-result";

import { cents } from "./cents";

/**
 * Two, the ISO 4217 default, used when a stored code is one `Intl` will not
 * accept. Validation at the API boundary keeps those out, but a row written
 * before that constraint existed must still render rather than throw.
 */
const DEFAULT_MINOR_UNIT_DIGITS = 2;
const FORMATTER_CACHE_MAX = 256;

const minorUnitDigitsCache = new Map<string, number>();
const currencyFormatterCache = new Map<string, Intl.NumberFormat>();
const localizedDigitsCache = new Map<string, readonly string[]>();

const boundedCacheSet = <V>(
  cache: Map<string, V>,
  key: string,
  value: V,
): void => {
  if (cache.size >= FORMATTER_CACHE_MAX) {
    cache.clear();
  }
  cache.set(key, value);
};

const currencyFormatterFor = (
  locale: string,
  currency: string,
  digits: number,
): Intl.NumberFormat => {
  const key = `${locale}\0${currency}\0${digits}`;
  const cached = currencyFormatterCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const formatter = new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  boundedCacheSet(currencyFormatterCache, key, formatter);
  return formatter;
};

const localizedDigitsFor = (locale: string): readonly string[] => {
  const cached = localizedDigitsCache.get(locale);
  if (cached !== undefined) {
    return cached;
  }
  const digitFormatter = new Intl.NumberFormat(locale, { useGrouping: false });
  const digits: string[] = [];
  for (let i = 0; i <= 9; i += 1) {
    digits.push(digitFormatter.format(i));
  }
  boundedCacheSet(localizedDigitsCache, locale, digits);
  return digits;
};

/**
 * How many minor units make a major one, for this currency: 100 for CZK, 1 for
 * JPY, 1000 for KWD. It is a property of the currency and not of the reader, so
 * the lookup is deliberately locale-independent.
 *
 * A malformed code makes the `Intl.NumberFormat` constructor throw, before any
 * `?? 2` on its result could help, so the fallback has to wrap the call.
 */
export const currencyMinorUnitDigits = (currency: string): number => {
  const cached = minorUnitDigitsCache.get(currency);
  if (cached !== undefined) {
    return cached;
  }
  const resolved = Result.try(
    () =>
      new Intl.NumberFormat("en", {
        style: "currency",
        currency,
      }).resolvedOptions().maximumFractionDigits,
  );

  const digits = resolved.isErr()
    ? DEFAULT_MINOR_UNIT_DIGITS
    : (resolved.value ?? DEFAULT_MINOR_UNIT_DIGITS);
  boundedCacheSet(minorUnitDigitsCache, currency, digits);
  return digits;
};

export type FormatMoneyCentsParams = {
  amountCents: number;
  currency: string;
  locale: string;
  /**
   * Digits to show, minimum and maximum alike. Defaults to the currency's own
   * exponent; pass 0 for a rounded summary that has no room for decimals.
   */
  fractionDigits?: number;
};

/**
 * Money is stored in minor units, and how many of them make a major one is a
 * property of the currency. Ask the currency rather than assuming a hundred.
 *
 * A code `Intl` rejects falls back to the amount beside the raw code: a column
 * showing "15.00 A1C" is wrong-looking data, which is the truth, where a thrown
 * RangeError would take the whole board down with it.
 */
export const formatMoneyCents = ({
  amountCents,
  currency,
  locale,
  fractionDigits,
}: FormatMoneyCentsParams): string => {
  const minorDigits = currencyMinorUnitDigits(currency);
  const digits = fractionDigits ?? minorDigits;
  if (!Number.isInteger(digits) || digits < 0 || digits > 100) {
    return panic("Money fraction digits must be an integer from 0 to 100");
  }
  const magnitude = BigInt(Math.abs(cents(amountCents)));
  const negative = amountCents < 0 || Object.is(amountCents, -0);
  const displayUnits =
    digits >= minorDigits
      ? magnitude * 10n ** BigInt(digits - minorDigits)
      : (magnitude + 10n ** BigInt(minorDigits - digits) / 2n) /
        10n ** BigInt(minorDigits - digits);
  const scale = 10n ** BigInt(digits);
  const whole = displayUnits / scale;
  const fraction = (displayUnits % scale).toString().padStart(digits, "0");
  const formatted = Result.try(() => {
    const formatter = currencyFormatterFor(locale, currency, digits);
    const localizedDigits = localizedDigitsFor(locale);
    let localizedFraction = "";
    for (let i = 0; i < fraction.length; i += 1) {
      const code = fraction.codePointAt(i);
      if (code !== undefined) {
        localizedFraction += localizedDigits.at(code - 48) ?? "";
      }
    }
    // BigInt has no negative zero: -1 supplies the locale's sign and bidi
    // literals for subunit credits, then only its integer digit is replaced.
    const negativeSubunit = negative && whole === 0n;
    let template = whole;
    if (negative) {
      template = negativeSubunit ? -1n : -whole;
    }
    const zeroDigit = localizedDigits.at(0) ?? "0";
    return formatter
      .formatToParts(template)
      .map((part) => {
        if (part.type === "fraction") {
          return localizedFraction;
        }
        if (negativeSubunit && part.type === "integer") {
          return zeroDigit;
        }
        return part.value;
      })
      .join("");
  });

  return formatted.isErr()
    ? `${negative ? "-" : ""}${whole}${digits === 0 ? "" : `.${fraction}`} ${currency}`
    : formatted.value;
};

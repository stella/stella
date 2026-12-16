/**
 * Moving between a stored minor-unit amount and the major-unit number a
 * person types, and rendering either as text.
 *
 * The brand keeps the arithmetic honest; this keeps the scale honest. Both
 * live here because "how many minor units make a major one" is a property of
 * the currency, and every surface that touches money has to answer it the
 * same way — a workspace column header, a billing form, an invoice line, an
 * export row.
 *
 * The locale is always a parameter. A package cannot read the reader's
 * formatting locale, and one that guessed would render a number differently
 * from the app around it.
 */

import { panic, Result } from "better-result";

import { cents, type CentsAmount } from "./cents";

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

/** A decimal amount in major units: an optional sign, digits, an optional point. */
const DECIMAL_AMOUNT = /^(?<sign>[+-]?)(?<whole>\d*)(?:\.(?<fraction>\d*))?$/u;

export type LocaleAmountParseError = {
  reason:
    | "empty"
    | "syntax"
    | "ambiguous"
    | "precision"
    | "unsafe-integer"
    | "locale";
  message: string;
};

export type ParseLocaleMinorUnitsParams = {
  amount: string;
  currency: string;
  locale: string;
};

const localeSeparators = (locale: string) =>
  Result.try(() => {
    const formatter = new Intl.NumberFormat(locale, { useGrouping: false });
    const groupedParts = new Intl.NumberFormat(locale).formatToParts(
      1_234_567_890_123,
    );
    const digits = new Map<string, string>();
    for (let digit = 0; digit <= 9; digit += 1) {
      digits.set(formatter.format(digit), String(digit));
    }
    const integerGroups = groupedParts
      .filter((part) => part.type === "integer")
      .map((part) => part.value.length);
    return {
      decimal:
        new Intl.NumberFormat(locale)
          .formatToParts(12_345.6)
          .find((part) => part.type === "decimal")?.value ?? ".",
      group: groupedParts.find((part) => part.type === "group")?.value,
      primaryGroupSize: integerGroups.at(-1) ?? 3,
      secondaryGroupSize: integerGroups.at(-2) ?? integerGroups.at(-1) ?? 3,
      digits,
    };
  });

type NormalizeGroupedWholeParams = {
  whole: string;
  grouping: string;
  primaryGroupSize: number;
  secondaryGroupSize: number;
};

const normalizeGroupedWhole = ({
  whole,
  grouping,
  primaryGroupSize,
  secondaryGroupSize,
}: NormalizeGroupedWholeParams): string | null => {
  const groups = whole.split(grouping);
  const leadingGroup = groups.at(0) ?? "";
  const trailingGroup = groups.at(-1) ?? "";
  const middleGroups = groups.slice(1, -1);
  if (
    !new RegExp(`^[0-9]{1,${secondaryGroupSize}}$`, "u").test(leadingGroup) ||
    !new RegExp(`^[0-9]{${primaryGroupSize}}$`, "u").test(trailingGroup) ||
    middleGroups.some(
      (part) => !new RegExp(`^[0-9]{${secondaryGroupSize}}$`, "u").test(part),
    )
  ) {
    return null;
  }
  return groups.join("");
};

const ASCII_DECIMAL_MARKS = [".", ","] as const;

type NormalizeInputSeparatorsParams = {
  unsigned: string;
  decimal: string;
  group: string | undefined;
  primaryGroupSize: number;
};

const normalizeInputSeparators = ({
  unsigned,
  decimal,
  group,
  primaryGroupSize,
}: NormalizeInputSeparatorsParams) => {
  // A locale whose own mark is neither (Arabic "٫") takes either ASCII mark.
  const alternateDecimal =
    ASCII_DECIMAL_MARKS.filter((mark) => mark !== decimal).find((mark) =>
      unsigned.includes(mark),
    ) ?? (decimal === "," ? "." : ",");
  const alternateParts = unsigned.split(alternateDecimal);
  const hasLocaleDecimal = unsigned.includes(decimal);
  const hasSingleAlternate = alternateParts.length === 2;
  const alternateFractionLength = alternateParts.at(1)?.length;
  if (
    !hasLocaleDecimal &&
    hasSingleAlternate &&
    alternateFractionLength === primaryGroupSize
  ) {
    return { status: "ambiguous" } as const;
  }
  if (
    !hasLocaleDecimal &&
    hasSingleAlternate &&
    alternateFractionLength !== primaryGroupSize
  ) {
    return {
      status: "normalized",
      unsigned: unsigned.replace(alternateDecimal, () => decimal),
      grouping: group,
    } as const;
  }
  let grouping = group;
  if (decimal === "," && unsigned.split(decimal).at(0)?.includes(".")) {
    grouping = ".";
  }
  return { status: "normalized", unsigned, grouping } as const;
};

/**
 * The fraction kept at the allowed places, undefined when none is left, or
 * null when a digit past them is not zero. Trailing zeros carry no value
 * (100.00 yen is 100 yen); any other extra digit would need rounding.
 */
const exactFraction = (
  fraction: string | undefined,
  maximumFractionDigits: number | undefined,
): string | undefined | null => {
  if (
    fraction === undefined ||
    maximumFractionDigits === undefined ||
    fraction.length <= maximumFractionDigits
  ) {
    return fraction;
  }
  if (!/^0*$/u.test(fraction.slice(maximumFractionDigits))) {
    return null;
  }
  const kept = fraction.slice(0, maximumFractionDigits);
  return kept === "" ? undefined : kept;
};

export type ParseLocaleDecimalParams = {
  amount: string;
  locale: string;
  maximumFractionDigits?: number;
};

declare const localeInputTextBrand: unique symbol;

/** Text whose separators and digits belong to a person's formatting locale. */
export type LocaleInputText = string & {
  readonly [localeInputTextBrand]: "LocaleInputText";
};

/** The control a person typed into: an input or textarea element. */
export type LocaleInputSource = {
  readonly value: string;
  readonly tagName: string;
};

function brandLocaleInputText(value: string): LocaleInputText;
function brandLocaleInputText(value: string): string {
  return value;
}

/**
 * The text of the control a person typed into. It takes the element, not its
 * string, so canonical stored text cannot be passed off as locale input; stored
 * values reach a field only through the redisplay formatters below.
 */
export const localeInputText = (source: LocaleInputSource): LocaleInputText =>
  brandLocaleInputText(source.value);

/** The text of a cleared locale input. */
export const EMPTY_LOCALE_INPUT_TEXT: LocaleInputText =
  brandLocaleInputText("");

/** Normalize a human-entered locale decimal without converting through a float. */
export const parseLocaleDecimal = ({
  amount,
  locale,
  maximumFractionDigits,
}: ParseLocaleDecimalParams): Result<string, LocaleAmountParseError> => {
  const text = amount.trim();
  if (text.length === 0) {
    return Result.err({
      reason: "empty",
      message: "Amount is empty",
    });
  }
  const separators = localeSeparators(locale);
  if (separators.isErr()) {
    return Result.err({
      reason: "locale",
      message: "Invalid locale",
    });
  }
  const { decimal, group, primaryGroupSize, secondaryGroupSize, digits } =
    separators.value;
  const whitespaceGroup = group !== undefined && /^\s$/u.test(group);
  let localizedDigits = "";
  for (const character of text) {
    localizedDigits += digits.get(character) ?? character;
  }
  const normalizedWhitespace = whitespaceGroup
    ? localizedDigits.replace(/[\u0020\u00a0\u202f]/gu, () => group)
    : localizedDigits;
  const sign = /^[+-]/u.exec(normalizedWhitespace)?.at(0) ?? "";
  const unsignedInput = sign
    ? normalizedWhitespace.slice(1)
    : normalizedWhitespace;
  const normalizedSeparators = normalizeInputSeparators({
    unsigned: unsignedInput,
    decimal,
    group,
    primaryGroupSize,
  });
  if (normalizedSeparators.status === "ambiguous") {
    return Result.err({
      reason: "ambiguous",
      message: "Amount has an ambiguous separator",
    });
  }
  const { unsigned, grouping } = normalizedSeparators;
  const decimalParts = unsigned.split(decimal);
  if (
    decimalParts.length > 2 ||
    (decimalParts.length === 1 && decimalParts.at(0)?.length === 0) ||
    (decimalParts.length === 2 && decimalParts.at(1)?.length === 0)
  ) {
    return Result.err({
      reason: "syntax",
      message: "Invalid amount format",
    });
  }
  const whole = decimalParts.at(0) || "0";
  const fraction = decimalParts.at(1);
  let wholeDigits = whole;
  if (grouping !== undefined && whole.includes(grouping)) {
    const normalizedWhole = normalizeGroupedWhole({
      whole,
      grouping,
      primaryGroupSize,
      secondaryGroupSize,
    });
    if (normalizedWhole === null) {
      return Result.err({
        reason: "syntax",
        message: "Invalid amount grouping",
      });
    }
    wholeDigits = normalizedWhole;
  }
  if (
    !/^[0-9]+$/u.test(wholeDigits) ||
    (fraction !== undefined && !/^[0-9]+$/u.test(fraction))
  ) {
    return Result.err({
      reason: "syntax",
      message: "Invalid amount format",
    });
  }
  const exact = exactFraction(fraction, maximumFractionDigits);
  if (exact === null) {
    return Result.err({
      reason: "precision",
      message: "Amount has too many fraction digits",
    });
  }
  return Result.ok(
    `${sign}${wholeDigits}${exact === undefined ? "" : `.${exact}`}`,
  );
};

/** Parse human-entered major units according to their formatting locale. */
export const parseLocaleMinorUnits = ({
  amount,
  currency,
  locale,
}: ParseLocaleMinorUnitsParams): Result<
  CentsAmount,
  LocaleAmountParseError
> => {
  const normalized = parseLocaleDecimal({
    amount,
    locale,
    maximumFractionDigits: currencyMinorUnitDigits(currency),
  });
  if (normalized.isErr()) {
    return normalized;
  }
  const parsed = tryToMinorUnits({
    amount: normalized.value,
    currency,
  });
  return parsed === null
    ? Result.err({
        reason: "unsafe-integer",
        message: "Amount exceeds the supported range",
      })
    : Result.ok(parsed);
};

export type FormatLocaleMinorUnitsInputParams = {
  amountCents: number;
  currency: string;
  locale: string;
};

const localizeAsciiDigits = (
  value: string,
  digits: Map<string, string>,
): string => {
  const localizedByAscii = new Map(
    [...digits].map(([localized, ascii]) => [ascii, localized]),
  );
  const localized = value
    .split("")
    .map((character) => localizedByAscii.get(character) ?? character)
    .join("");
  return localized;
};

export type FormatLocaleDecimalInputParams = {
  amount: string;
  locale: string;
};

/** Render canonical decimal text using locale digits and its decimal mark. */
export const formatLocaleDecimalInput = ({
  amount,
  locale,
}: FormatLocaleDecimalInputParams): LocaleInputText => {
  const groups = DECIMAL_AMOUNT.exec(amount)?.groups;
  const whole = groups?.["whole"] ?? "";
  const fraction = groups?.["fraction"];
  if (groups === undefined || `${whole}${fraction ?? ""}`.length === 0) {
    return panic(
      `formatLocaleDecimalInput(${JSON.stringify(amount)}): not a canonical decimal`,
    );
  }
  const separators = localeSeparators(locale).unwrap(
    "formatLocaleDecimalInput: invalid locale",
  );
  const canonical = `${groups["sign"] ?? ""}${whole || "0"}${
    fraction === undefined ? "" : `${separators.decimal}${fraction}`
  }`;
  return brandLocaleInputText(
    localizeAsciiDigits(canonical, separators.digits),
  );
};

/** Render stored minor units as locale input text that parses back unchanged. */
export const formatLocaleMinorUnitsInput = ({
  amountCents,
  currency,
  locale,
}: FormatLocaleMinorUnitsInputParams): LocaleInputText => {
  const fractionDigits = currencyMinorUnitDigits(currency);
  const sign = amountCents < 0 ? "-" : "";
  const digits = String(Math.abs(amountCents)).padStart(
    fractionDigits + 1,
    "0",
  );
  const split = digits.length - fractionDigits;
  const canonical =
    fractionDigits === 0
      ? `${sign}${digits}`
      : `${sign}${digits.slice(0, split)}.${digits.slice(split)}`;
  return formatLocaleDecimalInput({ amount: canonical, locale });
};

/** Scientific notation, which `String(1e21)` and `String(1e-7)` both produce. */
const EXPONENT_AMOUNT =
  /^(?<sign>[+-]?)(?<whole>\d+)(?:\.(?<fraction>\d+))?[eE](?<exponent>[+-]?\d+)$/u;

/**
 * The widest exponent a finite double prints with (`5e-324`, `1.8e308`).
 * Text past it names no amount any currency stores, and expanding it would
 * mean materialising that many zeros.
 */
const MAX_EXPONENT_MAGNITUDE = 324;

const expandExponent = (text: string): string | null => {
  const groups = EXPONENT_AMOUNT.exec(text)?.groups;
  if (!groups) {
    return null;
  }
  const exponent = Number(groups["exponent"]);
  if (Math.abs(exponent) > MAX_EXPONENT_MAGNITUDE) {
    return null;
  }
  const sign = groups["sign"] ?? "";
  const digits = `${groups["whole"] ?? ""}${groups["fraction"] ?? ""}`;
  const point = (groups["whole"] ?? "").length + exponent;
  if (point <= 0) {
    return `${sign}0.${"0".repeat(-point)}${digits}`;
  }
  if (point >= digits.length) {
    return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  }
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
};

/**
 * The amount as decimal text, or null when it is not a decimal amount.
 *
 * A number is rendered by `String`, which produces the SHORTEST text that
 * round-trips back to the same double. That is what makes the number path
 * exact: the double nearest 1.005 prints as "1.005", which is the amount the
 * person typed, where multiplying that double by 100 yields 100.49999999999999.
 */
const decimalText = (amount: number | string): string | null => {
  if (typeof amount === "number") {
    if (!Number.isFinite(amount)) {
      return null;
    }
    const rendered = String(amount);
    return rendered.includes("e") ? expandExponent(rendered) : rendered;
  }
  const trimmed = amount.trim();
  return /[eE]/u.test(trimmed) ? expandExponent(trimmed) : trimmed;
};

type AmountDigits = { sign: string; whole: string; fraction: string };

/** The digits of a decimal amount, or null when the text is not one. */
const amountDigits = (amount: number | string): AmountDigits | null => {
  const text = decimalText(amount);
  const groups = text === null ? undefined : DECIMAL_AMOUNT.exec(text)?.groups;
  if (groups === undefined) {
    return null;
  }
  const whole = groups["whole"] ?? "";
  const fraction = groups["fraction"] ?? "";
  if (`${whole}${fraction}`.length === 0) {
    return null;
  }
  return { sign: groups["sign"] ?? "", whole, fraction };
};

export type ToMinorUnitsParams = {
  /**
   * The amount in major units: the decimal text a form holds, or a number.
   * Text is preferred where the caller has it, because it is what the person
   * typed rather than the nearest double to it.
   */
  amount: number | string;
  currency: string;
};

/**
 * A typed major-unit amount as the minor units the currency actually counts:
 * 12.5 USD is 1250, 1500 JPY is 1500, 12.5 KWD is 12500.
 *
 * The scaling is decimal, not a float multiply. `1.005 * 100` is
 * 100.49999999999999 in binary floating point, so `Math.round` of it is 100
 * and a $1.005 line item silently loses a cent; the same shortfall appears at
 * a different decimal for every currency. Splitting the text on the point and
 * moving the digits instead keeps the amount the person typed: the kept
 * fraction digits are appended to the whole part, and the first digit dropped
 * decides a half-up carry on the magnitude.
 *
 * Rounding is still the point -- a typed amount carries more places than the
 * currency has -- and it happens on digits, exactly. Text this cannot parse,
 * and a result outside the safe integer range, are caller defects: gate the
 * text with `isDecimalAmount` first.
 */
export const toMinorUnits = (params: ToMinorUnitsParams): CentsAmount =>
  tryToMinorUnits(params) ??
  panic(
    `toMinorUnits(${JSON.stringify(params.amount)}): not an amount ${params.currency} can store`,
  );

/** Parsed digits scaled to `digits` minor-unit places, rounded half-up. */
const scaledMinorUnits = (
  parsed: AmountDigits,
  digits: number,
): CentsAmount | null => {
  const kept = parsed.fraction.slice(0, digits).padEnd(digits, "0");
  const dropped = parsed.fraction.charAt(digits);
  // Half-up on the magnitude: the sign is reattached after, so -0.005 and
  // 0.005 both move away from zero rather than both moving up.
  const magnitude =
    BigInt(`${parsed.whole || "0"}${kept}`) + (dropped >= "5" ? 1n : 0n);
  const value = Number(parsed.sign === "-" ? -magnitude : magnitude);

  return Number.isSafeInteger(value) ? cents(value) : null;
};

/**
 * The same conversion for text nobody has vouched for yet: null when the text
 * is not a decimal amount, and null when the scaled value would leave the safe
 * integer range, where a total silently stops adding up.
 *
 * A form holds whatever was typed and has to be able to decline it. Everything
 * past that gate calls `toMinorUnits`, which panics, because by then the
 * decision has been made.
 */
export const tryToMinorUnits = ({
  amount,
  currency,
}: ToMinorUnitsParams): CentsAmount | null => {
  const parsed = amountDigits(amount);
  return parsed === null
    ? null
    : scaledMinorUnits(parsed, currencyMinorUnitDigits(currency));
};

/**
 * The same conversion with no rounding: null when the amount carries a
 * non-zero digit past the currency's exponent ("1.005" USD), where
 * `tryToMinorUnits` would round it to the nearest minor unit. Trailing zeros
 * are exact ("1.500" USD is 150). A number is judged by its `String()` text,
 * so `0.1 + 0.2` ("0.30000000000000004") is declined.
 *
 * For amounts that must already be exact, such as values read back from a
 * file or another system: a malformed value is declined so the caller can
 * report it, instead of quietly becoming a neighbouring amount.
 */
export const tryToExactMinorUnits = ({
  amount,
  currency,
}: ToMinorUnitsParams): CentsAmount | null => {
  const parsed = amountDigits(amount);
  if (parsed === null) {
    return null;
  }
  const digits = currencyMinorUnitDigits(currency);
  return /[1-9]/u.test(parsed.fraction.slice(digits))
    ? null
    : scaledMinorUnits(parsed, digits);
};

export type ToMajorUnitsParams = {
  amountCents: number;
  currency: string;
};

/** The inverse: a stored amount as the major-unit number a person reads. */
export const toMajorUnits = ({
  amountCents,
  currency,
}: ToMajorUnitsParams): number =>
  amountCents / 10 ** currencyMinorUnitDigits(currency);

/**
 * A stored amount as exact major-unit decimal text, with no grouping and a
 * dot separator: 123456 EUR is "1234.56", 1500 JPY is "1500". The digits are
 * moved, not divided, so a value near the safe-integer edge keeps every minor
 * unit that `toMajorUnits` would round away. For machine readers (a prompt,
 * an export), not for display; display goes through `formatMoneyCents`.
 */
export const toMajorUnitsText = ({
  amountCents,
  currency,
}: ToMajorUnitsParams): string => {
  const digits = currencyMinorUnitDigits(currency);
  const magnitude = BigInt(Math.abs(amountCents)).toString();
  const sign = amountCents < 0 ? "-" : "";
  if (digits === 0) {
    return `${sign}${magnitude}`;
  }
  const padded = magnitude.padStart(digits + 1, "0");
  return `${sign}${padded.slice(0, -digits)}.${padded.slice(-digits)}`;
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

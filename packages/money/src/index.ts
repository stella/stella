/**
 * Branded monetary amounts and minor-unit billing arithmetic.
 *
 * Money in this codebase is stored and computed in minor units
 * ("cents" for USD/EUR, halere for CZK, etc.). The `CentsAmount`
 * brand prevents the canonical 100x bug where a major-unit value
 * (12.50 dollars) is silently mixed with minor-unit math (1250 cents).
 *
 * The brand lives in this package, so it threads end to end:
 * the same `CentsAmount` flows from a Drizzle column declared with
 * `.$type<CentsAmount>()`, across the API boundary (the API route types
 * carry the brand from the handler's return type), into browser previews
 * and back.
 * A plain `number` is not assignable to `CentsAmount`; mint one with
 * `cents()` after validating minor-unit input, or `unsafeCents()` at a
 * documented boundary.
 *
 * Currency-agnostic: the currency code lives alongside the amount in the
 * schema (e.g. invoices.currency); pairing them is the call site's
 * responsibility.
 */

import { panic } from "better-result";

import { cents, type CentsAmount } from "./cents";
import { isMinorUnitAmount } from "./minor-unit-amount";

export { type CentsAmount, cents, unsafeCents } from "./cents";

export type ProrateHourlyCentsInput = {
  billedMinutes: number;
  hourlyRateCents: CentsAmount;
};

export const prorateHourlyCents = ({
  billedMinutes,
  hourlyRateCents,
}: ProrateHourlyCentsInput): CentsAmount => {
  assertNonNegativeInteger("billedMinutes", billedMinutes);
  assertNonNegativeInteger("hourlyRateCents", hourlyRateCents);

  const product = BigInt(billedMinutes) * BigInt(hourlyRateCents);
  return cents(Number((product + 30n) / 60n));
};

type TimeEntryAmountInput = {
  billedMinutes: number;
  rateAtEntry: CentsAmount;
  noCharge: boolean;
};

export const timeEntryAmount = (entry: TimeEntryAmountInput): CentsAmount =>
  entry.noCharge
    ? cents(0)
    : prorateHourlyCents({
        billedMinutes: entry.billedMinutes,
        hourlyRateCents: entry.rateAtEntry,
      });

export type ApplyMarkupCentsInput = {
  amountCents: CentsAmount;
  markupPercent: number;
};

export const applyMarkupCents = ({
  amountCents,
  markupPercent,
}: ApplyMarkupCentsInput): CentsAmount => {
  assertNonNegativeInteger("amountCents", amountCents);
  assertNonNegativeInteger("markupPercent", markupPercent);

  const product = BigInt(amountCents) * (100n + BigInt(markupPercent));
  return cents(Number((product + 50n) / 100n));
};

function assertNonNegativeInteger(name: string, value: number) {
  if (!Number.isSafeInteger(value) || value < 0) {
    panic(
      `${name} must be a finite non-negative integer within the safe range`,
    );
  }
}

declare const __currency: unique symbol;

/**
 * A `CentsAmount` additionally branded with its ISO 4217-ish currency code
 * `C`. This makes cross-currency addition a compile error instead of a
 * runtime bug: `addCents` only accepts two `CurrencyCents` sharing the same
 * `C`, so `addCents(usdAmount, eurAmount)` fails to typecheck rather than
 * silently producing a meaningless sum.
 *
 * Mint one with `currencyCents()`; there is no unsafe escape hatch because
 * the underlying `CentsAmount` validation (`cents()`) is cheap and the
 * currency code is a plain string carried alongside it, so there is no
 * boundary that needs to skip it.
 */
export type CurrencyCents<C extends string = string> = CentsAmount & {
  readonly [__currency]: C;
};

// The currency brand is nominal and carried only at the type level: a valid
// minor-unit amount paired with a non-empty currency code is a
// `CurrencyCents` of that code.
const isCurrencyCents = <C extends string>(
  amount: CentsAmount,
  currency: C,
): amount is CurrencyCents<C> => currency !== "" && isMinorUnitAmount(amount);

/**
 * Construct a `CurrencyCents<C>` from a currency code and a minor-unit
 * amount. The only producer of `CurrencyCents`; downstream code narrows `C`
 * from the literal `currency` argument (e.g. `currencyCents("USD", 100)`
 * infers `CurrencyCents<"USD">`).
 */
export const currencyCents = <C extends string>(
  currency: C,
  amount: number,
): CurrencyCents<C> => {
  if (!currency) {
    return panic("currencyCents(): currency must be a non-empty code");
  }
  const minorUnits = cents(amount);
  return isCurrencyCents(minorUnits, currency)
    ? minorUnits
    : panic("currencyCents(): currency must be a non-empty code");
};

// Arithmetic on amounts of one currency yields an amount of that currency:
// the brand is type-level only, so `source` names the currency and
// `amount`, a valid minor-unit amount, takes it.
const sharesCurrency = <C extends string>(
  amount: CentsAmount,
  source: CurrencyCents<C>,
): amount is CurrencyCents<C> =>
  isMinorUnitAmount(amount) && isMinorUnitAmount(source);

const inCurrencyOf = <C extends string>(
  source: CurrencyCents<C>,
  amount: number,
): CurrencyCents<C> => {
  const minorUnits = cents(amount);
  return sharesCurrency(minorUnits, source)
    ? minorUnits
    : panic("money arithmetic produced an invalid minor-unit amount");
};

// Standard "distribute over the union, then intersect" trick: for a union
// `U = "USD" | "EUR"`, this produces `(x: "USD") => void & (x: "EUR") =>
// void`, and inferring a single parameter type `I` from that intersection
// hits TypeScript's contravariant-position inference, which turns the
// union into an intersection (`"USD" & "EUR"`, i.e. `never` for disjoint
// string literals) instead of preserving it as a union.
type UnionToIntersection<U> = (
  U extends unknown ? (x: U) => void : never
) extends (x: infer I) => void
  ? I
  : never;

// True (evaluates to `C` itself) only when `C` is a single string-literal
// currency code such as `"USD"` — never the WIDE `string` type, and never a
// finite union of literals such as `"USD" | "EUR"`. A union only survives
// `UnionToIntersection` intact when it has exactly one member (intersecting
// one type with itself is a no-op); intersecting two or more distinct
// string literals collapses to `never`, so `[C] extends
// [UnionToIntersection<C>]` fails for any multi-member union.
type IsSingletonCurrency<C extends string> = string extends C
  ? never
  : [C] extends [UnionToIntersection<C>]
    ? C
    : never;

/**
 * Add two `CurrencyCents` amounts of the SAME currency. The second
 * parameter's currency `B` is constrained to `extends A`, so passing a
 * different currency literal (e.g. `addCents(usdAmount, eurAmount)`) is a
 * compile error, not a runtime bug — see `packages/money/src/index.test.ts`
 * for the `@ts-expect-error` proof.
 *
 * Both operands are further constrained by `IsSingletonCurrency` to reject
 * any non-singleton currency type: the WIDE `CurrencyCents<string>`, and
 * also a finite union such as `CurrencyCents<"USD" | "EUR">` (e.g. from a
 * validator's `v.picklist`). A currency read back from a DB row or
 * narrowed only to a finite set of allowed codes types as `string` or a
 * union, not a single literal, so without this, `addCents(currencyCents(a,
 * x), currencyCents(b, y))` would still typecheck even when `a`/`b` are
 * both known only up to a union of currencies that could differ at
 * runtime — the compile-time guarantee above only bites for a genuine
 * single-literal currency type on both operands. Code that aggregates rows
 * with a dynamic or union (non-singleton) currency must use `MoneyTotals`
 * instead, which buckets by currency at runtime and is the runtime-correct
 * tool for that case.
 */
export const addCents = <A extends string, B extends A = A>(
  a: IsSingletonCurrency<A> extends never ? never : CurrencyCents<A>,
  b: IsSingletonCurrency<B> extends never ? never : CurrencyCents<B>,
): CurrencyCents<A> => inCurrencyOf(a, a + b);

/**
 * Subtract `b` from `a`, both of the SAME currency, with the same
 * compile-time guarantees as `addCents`: a different currency literal, a
 * wide `CurrencyCents<string>` or a currency union is a compile error.
 */
export const subtractCents = <A extends string, B extends A = A>(
  a: IsSingletonCurrency<A> extends never ? never : CurrencyCents<A>,
  b: IsSingletonCurrency<B> extends never ? never : CurrencyCents<B>,
): CurrencyCents<A> => inCurrencyOf(a, a - b);

/**
 * The amount with its sign flipped, in the same currency. Zero stays
 * positive zero (`0 - x`, not `-x`), so a negated zero never formats as
 * "-0.00".
 */
export const negateCents = <C extends string>(
  amount: IsSingletonCurrency<C> extends never ? never : CurrencyCents<C>,
): CurrencyCents<C> => inCurrencyOf(amount, 0 - amount);

/**
 * Per-currency accumulator for aggregating money across rows that may carry
 * different currencies (e.g. time entries across matters, expenses across
 * clients). There is deliberately no method that returns a single combined
 * number: the only way to read totals out is `entries()`, which groups by
 * currency and sorts deterministically by currency code. This keeps
 * cross-currency summation structurally unreachable through this package's
 * API — callers must handle each currency's total explicitly.
 *
 * Division of responsibility with `addCents`: `addCents` gives a
 * compile-time guarantee, but only when both operands carry a single
 * string-literal currency type (`CurrencyCents<"USD">`); it rejects both
 * the wide `CurrencyCents<string>` and a finite union such as
 * `CurrencyCents<"USD" | "EUR">` outright. Any flow whose currency is
 * dynamic or only known up to a union of allowed codes (read from a DB row,
 * request body, etc.) cannot satisfy that singleton-literal constraint and
 * must bucket through `MoneyTotals` instead, which enforces
 * the same "never sum across currencies" invariant at runtime via the
 * per-currency `Map`.
 */
export type MoneyTotalsEntry = {
  currency: string;
  amountCents: CentsAmount;
};

export class MoneyTotals {
  readonly #totals = new Map<string, CentsAmount>();

  /** Add `amountCents` to the running total for `currency`. */
  add(currency: string, amountCents: CentsAmount): void {
    if (!currency) {
      panic("MoneyTotals.add(): currency must be a non-empty code");
    }
    const running = this.#totals.get(currency) ?? cents(0);
    this.#totals.set(currency, cents(running + amountCents));
  }

  /**
   * Per-currency totals, sorted deterministically by currency code so
   * output (PDF lines, API responses) does not depend on insertion order.
   * Sorts by UTF-16 code unit (default `Array.sort`) rather than
   * `localeCompare`, so ordering does not vary with the runtime's locale.
   */
  entries(): MoneyTotalsEntry[] {
    return [...this.#totals.keys()].toSorted().map((currency) => ({
      currency,
      amountCents: this.#totals.get(currency) ?? cents(0),
    }));
  }
}

export {
  currencyMinorUnitDigits,
  formatMoneyCents,
  type FormatMoneyCentsParams,
} from "./display";
export {
  EMPTY_LOCALE_INPUT_TEXT,
  formatLocaleDecimalInput,
  type FormatLocaleDecimalInputParams,
  formatLocaleMinorUnitsInput,
  type FormatLocaleMinorUnitsInputParams,
  type LocaleAmountParseError,
  type LocaleInputSource,
  type LocaleInputText,
  localeInputText,
  parseLocaleDecimal,
  type ParseLocaleDecimalParams,
  parseLocaleMinorUnits,
  type ParseLocaleMinorUnitsParams,
  toMajorUnits,
  type ToMajorUnitsParams,
  toMajorUnitsText,
  toMinorUnits,
  type ToMinorUnitsParams,
  tryToExactMinorUnits,
  tryToMinorUnits,
} from "./format";

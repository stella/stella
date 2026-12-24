// parser-output-unchanged: Raised provision numbers serve statute reads and search only; decision parsers call none of this module.
// parser-output-unchanged: Dropping raised footnote calls serves the same statute reads; decision parsers call none of this module.
// parser-output-unchanged: The digits of a raised index, for subdivision values, serve provision citations and statute reads only; decision parsers call none of this module.
// parser-output-unchanged: [case-law-citations] The citation producer calls no function of this module: it loads the module through statute-anchor-scheme.ts, whose two readers that use it, statuteSubdivisionDesignator and readStatuteSubdivisionDesignator, are called outside the producer only.
import { normalizeUnicode } from "@stll/text-normalize";

/**
 * How the provisions of an act are numbered beyond a number and a letter.
 *
 * - `plain`: `§ 265b`. A raised digit after a number is a footnote mark, so
 *   `§ 10¹` names § 10.
 * - `raised`: a raised index numbers a provision of its own, so `Art. 385¹`
 *   is neither Art. 385 nor Art. 3851. A footnote call carries a raised
 *   bracket (`Art. 54²⁾`) and is no part of the number.
 *
 * This module is the one owner of how a raised index is written: as printed
 * (`385¹`), or as `385^1` or `385[1]` where the keyboard has no raised digit.
 */
export type ProvisionNumbering = "plain" | "raised";

const PLAIN_DIGITS = "0123456789";
export const RAISED_DIGITS = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const RAISED_DIGIT_RE = new RegExp(`[${RAISED_DIGITS}]`, "gu");
const UNRAISED_RUN_RE = new RegExp(`[^${RAISED_DIGITS}]+`, "gu");

/** A raised index as an act prints it: up to three digits (`479¹⁰⁰`). */
export const RAISED_INDEX_SOURCE = String.raw`[${RAISED_DIGITS.slice(1)}][${RAISED_DIGITS}]{0,2}`;

/** Digits as a raised index prints them: `12` is `¹²`. */
export const raisedDigits = (digits: string): string =>
  digits.replace(/\d/gu, (digit) =>
    RAISED_DIGITS.charAt(PLAIN_DIGITS.indexOf(digit)),
  );

/** A raised index in plain digits, without the number before it: `¹²` is `12`. */
export const plainDigits = (index: string): string =>
  index.replace(RAISED_DIGIT_RE, (digit) =>
    PLAIN_DIGITS.charAt(RAISED_DIGITS.indexOf(digit)),
  );

// An index has up to three digits (`479¹⁰⁰`). One index behind another
// (`1^1^2`, `1^1²`) numbers nothing an act prints, so neither is written
// raised.
const TYPED_RAISED_INDEX_RE = new RegExp(
  String.raw`(?<=(?<![\d^])\d+)(?:\^\d{1,3}(?![\d^[${RAISED_DIGITS}])|\[\d{1,3}\](?![\^[${RAISED_DIGITS}]))`,
  "gu",
);

/**
 * Text with every typed raised index as an act prints it: `385^1` and
 * `385[1]` both become `385¹`. Run before any compatibility folding, which
 * would turn `385¹` into `3851`.
 */
const printRaisedIndices = (text: string): string =>
  text.replace(TYPED_RAISED_INDEX_RE, (typed) =>
    raisedDigits(typed.replace(/\D/gu, "")),
  );

// A call is a number or stars closed by a raised bracket. After a raised index
// a space sets it apart (`22¹ ²⁾`); a line break before it is not its own.
// Search text writes a raised number after a digit as `^2`, so `54²⁾` arrives
// there as `54^2⁾`.
const RAISED_CALL_RE = new RegExp(
  String.raw`[^\S\r\n]?(?:(?<![${RAISED_DIGITS}])[${RAISED_DIGITS}]+|\^\d+|(?<!\*)\*+)⁾`,
  "gu",
);

/**
 * Text without the footnote calls an act prints beside a provision's number:
 * `Art. 54²⁾` is article 54, `Art. 22¹ ²⁾` is article 22¹. Only the raised
 * bracket tells a call from an index, so run before any compatibility
 * folding, which levels it.
 */
export const withoutFootnoteCalls = (text: string): string =>
  text.replace(RAISED_CALL_RE, "");

/**
 * Compatibility spellings (`５`) made plain, with every raised index kept and
 * every footnote call dropped: folded, `54²⁾` would read as article 54².
 */
export const normalizeKeepingRaised = (text: string): string =>
  withoutFootnoteCalls(text).replace(UNRAISED_RUN_RE, (run) =>
    normalizeUnicode(run, "NFKC"),
  );

/**
 * A provision's number as a pattern reads it, for text `provisionNumberText`
 * has prepared.
 */
export const PROVISION_NUMBER_SOURCE = {
  plain: String.raw`\d+[a-z]*`,
  raised: String.raw`\d+[${RAISED_DIGITS}]*[a-z]*`,
} as const satisfies Record<ProvisionNumbering, string>;

/** Text as `PROVISION_NUMBER_SOURCE` reads it under the same numbering. */
export const provisionNumberText = (
  text: string,
  numbering: ProvisionNumbering,
): string =>
  numbering === "raised"
    ? printRaisedIndices(withoutFootnoteCalls(text))
    : text;

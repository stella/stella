// parser-output-unchanged: Raised provision numbers serve statute reads and search only; decision parsers call none of this module.
// parser-output-unchanged: Dropping raised footnote calls serves the same statute reads; decision parsers call none of this module.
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

const RAISED_DIGITS = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const UNRAISED_RUN_RE = new RegExp(`[^${RAISED_DIGITS}]+`, "gu");

// An index has up to three digits (`479¹⁰⁰`).
const TYPED_RAISED_INDEX_RE = /(?<=\d)(?:\^\d{1,3}(?!\d)|\[\d{1,3}\])/gu;

/**
 * Text with every typed raised index as an act prints it: `385^1` and
 * `385[1]` both become `385¹`. Run before any compatibility folding, which
 * would turn `385¹` into `3851`.
 */
const printRaisedIndices = (text: string): string =>
  text.replace(TYPED_RAISED_INDEX_RE, (typed) =>
    typed
      .replace(/\D/gu, "")
      .replace(/\d/gu, (digit) =>
        RAISED_DIGITS.charAt("0123456789".indexOf(digit)),
      ),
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

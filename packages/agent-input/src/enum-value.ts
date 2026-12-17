/**
 * Closed vocabularies on the agent wire: a style name, a registry slug, an
 * input type, a select option.
 *
 * Case and surrounding whitespace never carry meaning in a closed set, so they
 * are read. Neither do word separators: an advertised value is an identifier,
 * and a model rewrites its separators to the convention it writes in, so
 * `court reasoning`, `court-reasoning` and `courtReasoning` all name
 * `court_reasoning`. That is read only while one allowed value is left; two
 * allowed values that differ only by separators ask. A near miss is not read:
 * `"lookup"` for `"lookups"` is one edit away from a real value and also one
 * edit away from a value the model invented, so it asks and names the closest
 * allowed value instead of guessing which.
 */

import { distance } from "@stll/fuzzy-search";
import { foldToAscii } from "@stll/text-normalize";

import type { Normalized } from "./normalized";
import {
  AGENT_INPUT_REFUSAL_REASON,
  askForFix,
  readValueAs,
} from "./normalized";

/** How far a spelling may sit from an allowed value and still be reported as
 *  "did you mean". Beyond one edit the closest value is noise. */
const NEAR_MISS_DISTANCE = 1;

const fold = (value: string): string => foldToAscii(value.trim()).toLowerCase();

const WORD_SEPARATORS = /[\s_.-]+/gu;

/** The comparison form without word separators. Case is folded first, so
 *  camelCase, snake_case, kebab-case and spaced words meet in one key. */
const foldWords = (value: string): string =>
  fold(value).replaceAll(WORD_SEPARATORS, "");

const quote = (values: readonly string[]): string =>
  values.map((value) => `"${value}"`).join(", ");

export type EnumValueOptions = {
  /** What the set is called in the ask: "The styles", "The registries". */
  label?: string;
  /** What the set is, as a noun phrase for `expected`: "a date style". */
  expected?: string;
};

/**
 * Read one value of a closed set. An exact hit is taken verbatim; a hit that
 * differs only in case, spacing, diacritics or word separators is read with a
 * note; a value one edit from an allowed one asks and names it; anything else
 * asks with the whole set, which is short enough to copy from.
 */
export const normalizeEnumValue = <TValue extends string>(
  input: unknown,
  allowed: readonly TValue[],
  options?: EnumValueOptions,
): Normalized<TValue> => {
  const label = options?.label ?? "The allowed values";
  const expected = options?.expected ?? "one of a closed set of values";
  const listed = `${label} are ${quote(allowed)}.`;
  if (typeof input !== "string") {
    return askForFix({
      input,
      expected,
      hint: listed,
      reason: AGENT_INPUT_REFUSAL_REASON.wrongType,
    });
  }

  const exact = allowed.find((value) => value === input);
  if (exact !== undefined) {
    return readValueAs(input, exact);
  }

  const folded = fold(input);
  const loose = allowed.find((value) => fold(value) === folded);
  if (loose !== undefined) {
    return readValueAs(input, loose);
  }

  const words = foldWords(input);
  const sameWords =
    words.length === 0
      ? []
      : allowed.filter((value) => foldWords(value) === words);
  const [onlyMatch, ...otherMatches] = sameWords;
  if (onlyMatch !== undefined && otherMatches.length === 0) {
    return readValueAs(input, onlyMatch);
  }
  if (onlyMatch !== undefined) {
    return askForFix({
      input,
      expected,
      hint: `That names ${quote(sameWords)}; send the one you mean.`,
      reason: AGENT_INPUT_REFUSAL_REASON.ambiguous,
    });
  }

  const closest = allowed.find(
    (value) => distance(folded, fold(value)) <= NEAR_MISS_DISTANCE,
  );
  return askForFix({
    input,
    expected,
    hint:
      closest === undefined ? listed : `Did you mean "${closest}"? ${listed}`,
    reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
  });
};

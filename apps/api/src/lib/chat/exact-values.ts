import { arrayOrEmpty } from "@/api/lib/array";

/** Values that differ in their first characters are told apart by these. */
const HEAD_LENGTH = 3;

/** Any number of values, ready to be found in a text exactly as written. */
export type ExactValues = {
  firstUnits: ReadonlySet<string>;
  /** The lengths of the values that begin alike, the longest first. */
  lengthsByHead: ReadonlyMap<string, number[]>;
  values: ReadonlySet<string>;
};

/** The text is looked up in the values, not searched for each of them, so
 *  their number costs a text next to nothing. */
export const exactValuesOf = (all: Iterable<string>): ExactValues => {
  const values = new Set(all);
  values.delete("");
  const lengthSets = new Map<string, Set<number>>();
  for (const value of values) {
    const head = value.slice(0, HEAD_LENGTH);
    const lengths = lengthSets.get(head) ?? new Set();
    lengthSets.set(head, lengths.add(value.length));
  }
  return {
    firstUnits: new Set([...lengthSets.keys()].map((head) => head.charAt(0))),
    lengthsByHead: new Map(
      [...lengthSets].map(([head, lengths]) => [
        head,
        [...lengths].toSorted((left, right) => right - left),
      ]),
    ),
    values,
  };
};

type ValueAtOptions = {
  exact: ExactValues;
  /** Whether `value` may stand from `start` up to `end`. */
  fits: (value: string, start: number, end: number) => boolean;
  start: number;
};

/** Whether a character of `text` has one half before `at` and one after. */
const splitsCharacter = (text: string, at: number): boolean =>
  at > 0 && (text.codePointAt(at - 1) ?? 0) > 0xff_ff;

/** The longest value that begins at `start` in `text` and fits there. */
export const exactValueAt = (
  text: string,
  { exact, fits, start }: ValueAtOptions,
): string | undefined => {
  if (!exact.firstUnits.has(text.charAt(start))) {
    return undefined;
  }
  for (let size = HEAD_LENGTH; size > 0; size -= 1) {
    const head = text.slice(start, start + size);
    for (const length of arrayOrEmpty(exact.lengthsByHead.get(head))) {
      const end = start + length;
      if (end > text.length) {
        continue;
      }
      const value = text.slice(start, end);
      if (
        exact.values.has(value) &&
        !splitsCharacter(text, end) &&
        fits(value, start, end)
      ) {
        return value;
      }
    }
  }
  return undefined;
};

/**
 * `text` with each value it holds written as `replace` says: the longest where
 * several begin at one place, and none inside another.
 */
export const replaceExactValues = (
  text: string,
  {
    exact,
    fits = () => true,
    replace,
  }: {
    exact: ExactValues;
    fits?: ValueAtOptions["fits"];
    replace: (value: string) => string;
  },
): string => {
  let replaced = "";
  let from = 0;
  let at = 0;
  while (at < text.length) {
    const value = exactValueAt(text, { exact, fits, start: at });
    if (value === undefined) {
      at += (text.codePointAt(at) ?? 0) > 0xff_ff ? 2 : 1;
      continue;
    }
    replaced += text.slice(from, at) + replace(value);
    at += value.length;
    from = at;
  }
  return replaced + text.slice(from);
};

/** Writes each key of `replacements` a text holds as its value. The keys are
 *  read here, once for all the texts. */
export const mappedValuesReplacer = (
  replacements: ReadonlyMap<string, string>,
): ((text: string) => string) => {
  if (replacements.size === 0) {
    return (text) => text;
  }
  const exact = exactValuesOf(replacements.keys());
  return (text) =>
    replaceExactValues(text, {
      exact,
      replace: (value) => replacements.get(value) ?? value,
    });
};

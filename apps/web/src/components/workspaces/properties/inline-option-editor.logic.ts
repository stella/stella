import type { OptionInUse } from "@/lib/errors/api";
import type { SelectPropertyOption } from "@/lib/types";

type MissingOptionsArgs = {
  /** What the server refused to give up. */
  inUse: readonly OptionInUse[];
  /** The options as the editor opened with them. */
  initial: readonly SelectPropertyOption[];
  options: readonly SelectPropertyOption[];
  /** Beside each of `options`, the name it opened with; null for a new one. */
  origins: readonly (string | null)[];
};

/** An option in use that is gone from the list, and how it comes back. */
export type MissingOption = { columns: string[] } & (
  | { type: "renamed"; index: number; name: string }
  /** `index` is the place it had between the options that are still there. */
  | { type: "removed"; index: number; option: SelectPropertyOption }
);

export const missingOptions = ({
  inUse,
  initial,
  options,
  origins,
}: MissingOptionsArgs): MissingOption[] =>
  initial.flatMap((option, place): MissingOption[] => {
    const used = inUse.find((candidate) => candidate.option === option.value);
    if (!used || options.some(({ value }) => value === option.value)) {
      return [];
    }
    const { columns } = used;
    const renamedAt = origins.indexOf(option.value);
    if (renamedAt !== -1) {
      return [
        { type: "renamed", columns, index: renamedAt, name: option.value },
      ];
    }
    const before = new Set(initial.slice(0, place).map(({ value }) => value));
    const index =
      origins.findLastIndex((origin) => origin !== null && before.has(origin)) +
      1;
    return [{ type: "removed", columns, index, option }];
  });

/**
 * Option lists arrive pasted as often as typed: a taxonomy copied from a
 * document, a comma list from a chat. One pasted line that carries a
 * separator is several options, not one option with commas in it.
 */
const OPTION_SEPARATOR = /[,;\n]/u;

/** Whether a draft carries more than one option. */
export const hasOptionSeparator = (text: string): boolean =>
  OPTION_SEPARATOR.test(text);

type SplitOptionValuesOptions = {
  text: string;
  /** Values already in the list; a pasted duplicate is dropped, not repeated. */
  existing: readonly string[];
};

/** The distinct, trimmed, non-empty values a draft holds, in the order written. */
export const splitOptionValues = ({
  text,
  existing,
}: SplitOptionValuesOptions): string[] => {
  const seen = new Set(existing);
  const values: string[] = [];
  for (const part of text.split(OPTION_SEPARATOR)) {
    const value = part.trim();
    if (value.length === 0 || seen.has(value)) {
      continue;
    }
    seen.add(value);
    values.push(value);
  }
  return values;
};

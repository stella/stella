import { panic } from "better-result";

/** A text's length as PostgreSQL counts a varchar's: in characters, not UTF-16 units. */
export const characterCount = (value: string): number =>
  Array.from(value).length;

/** The width a varchar column declares, from its `length`. */
export const columnWidth = (length: number | undefined): number =>
  length === undefined || length <= 0
    ? panic("A bounded text column states no width")
    : length;

export const fitsColumn = (
  column: { length: number | undefined },
  value: string,
): boolean => characterCount(value) <= columnWidth(column.length);

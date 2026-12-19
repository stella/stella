/**
 * A `<` that opens no tag.
 *
 * Scanned headnotes print signs the scan read as `<S=95 (2)`, `<fcc.` or
 * `<g^For`, and a reader of markup would drop the words after one.
 */
import { escapeMarks } from "@stll/html/stray-marks";

/** `markup` with every `<` that opens no tag escaped, so its words stay. */
export const escapeStrayMarks = (markup: string): string =>
  escapeMarks(markup).markup;

/** Whether any `<` of `text` opens a tag. */
export const holdsTag = (text: string): boolean => escapeMarks(text).hasTag;

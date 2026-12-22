/**
 * A `<` that opens no tag.
 *
 * Scanned headnotes print signs the scan read as `<S=95 (2)`, `<fcc.` or
 * `<g^For`, and a reader of markup would drop the words after one.
 */
import { type EscapedMarkup, escapeMarks } from "@stll/html/stray-marks";

/**
 * `markup` with every `<` that opens no tag escaped, so its words stay, or
 * `unsettled` where it prints too many to tell.
 */
export const escapeStrayMarks = (markup: string): EscapedMarkup =>
  escapeMarks(markup);

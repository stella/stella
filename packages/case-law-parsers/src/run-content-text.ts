import { panic } from "better-result";

import { isOoxmlSymbolCharacter, type RunContent } from "@stll/docx-core/model";
import {
  normalizeWordHyphens,
  WORD_NON_BREAKING_HYPHEN,
  WORD_OPTIONAL_HYPHEN,
} from "@stll/legal-ast/word-hyphens";

// Legacy runs encode line and page breaks as VT and FF. Surface unknown
// controls as undecodable characters rather than silently joining words.
const visibleWordText = (text: string): string =>
  normalizeWordHyphens(text).replace(/\p{Cc}/gu, (character) => {
    switch (character) {
      case "\v":
      case "\f":
        return "\n";
      case "\r":
      case "\n":
      case "\t":
        return character;
      default:
        return character < " " ? "�" : character;
    }
  });

/** Visible characters only; note anchors and field instructions have separate owners. */
export const runContentVisibleText = (item: RunContent): string => {
  switch (item.type) {
    case "text":
    case "preservedXml":
      return visibleWordText(item.text);
    case "tab":
      return "\t";
    case "break":
      return "\n";
    case "noBreakHyphen":
      return WORD_NON_BREAKING_HYPHEN;
    case "softHyphen":
      return WORD_OPTIONAL_HYPHEN;
    case "symbol":
      // Match Folio's visible/markdown projection of the authored symbol code.
      return visibleWordText(
        isOoxmlSymbolCharacter(item.char)
          ? String.fromCodePoint(Number.parseInt(item.char, 16))
          : item.char,
      );
    case "footnoteRef":
    case "endnoteRef":
    case "noteMarker":
    case "fieldChar":
    case "instrText":
    case "renderedPageBreak":
    case "drawing":
    case "shape":
      return "";
    default:
      item satisfies never;
      return panic("Unhandled document run content");
  }
};

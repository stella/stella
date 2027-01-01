// parser-output-unchanged: signed indices leave recorded decision fixtures unchanged and the law projection is opt-in.
// parser-output-unchanged: [case-law-citations] fixture citation text and offsets retain their rendered axis.
// parser-output-unchanged: [cz-uohs] the reader supplies fulltext and every block plainText directly; its stored footnote inlines and replay fixture fields are unchanged.
// parser-output-unchanged: [at-asylgh] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-bks] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-bvwg] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-courts] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-findok] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-lvwg] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-ubas] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-umse] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-uvs] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-verg] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-vfgh] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-vwgh] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-ns] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-nss] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-regional] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-us] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [hu-bhgy] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [pl-kis] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [pl-nsa] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [pl-uokik] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [sk-courts] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [sk-us] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [uk-fcl] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [us-courtlistener] registered replay fixture fields are unchanged by numeric index normalization.
import { normalizeUnicode } from "./unicode.js";

const NUMERIC_SUPERSCRIPT_INDEX = /(?<=\p{Nd})[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu;
/** An index with a digit right behind it (`505⁹9`) has no readable end. */
const CLOSED_SUPERSCRIPT_INDEX =
  /(?<=\p{Nd})[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+(?![⁰¹²³⁴⁵⁶⁷⁸⁹\p{Nd}])/gu;
const SIGNED_INDEX = /(?<=\^)[\p{Dash}⁻⁺](?=\p{Nd})/gu;

const plainSign = (sign: string): string =>
  sign === "+" || sign === "⁺" ? "+" : "-";

const delimitIndices = (
  text: string,
  indices: RegExp,
  inserted?: number[],
): string =>
  text
    .replace(indices, (index, offset: number) => {
      inserted?.push(offset + inserted.length);
      return `^${normalizeUnicode(index, "NFKC")}`;
    })
    .replace(SIGNED_INDEX, plainSign);

/** Fold before NFKC, which otherwise joins an index to its base. */
export const normalizeNumericIndices = (text: string): string =>
  delimitIndices(text, NUMERIC_SUPERSCRIPT_INDEX);

/**
 * The text a quotation is compared in. An index a digit follows stays as it
 * is written, so `505⁹9` never reads as `505^99`. An inserted caret addresses
 * the first raised character on the original UTF-16 axis.
 */
export const numericIndicesWithOffsets = (
  source: string,
): { text: string; original: (index: number) => number } => {
  const inserted: number[] = [];
  const text = delimitIndices(source, CLOSED_SUPERSCRIPT_INDEX, inserted);
  const origin: number[] = [];
  if (inserted.length > 0) {
    let count = 0;
    for (let i = 0; i < text.length; i++) {
      origin.push(i - count);
      if (inserted[count] === i) {
        count++;
      }
    }
  }
  return { text, original: (index: number) => origin[index] ?? index };
};

// What a quotation may write differently in a signed index: a space after its
// sign ("10^- 6"). Only a number standing alone takes it: "NO3^- 6 mg" is a
// charge and an amount. The caret always stays, or "(1 + r)-1" would confirm
// "(1 + r)^-1".
const SPACE_AFTER_SIGN =
  /(?<=(?<![\p{L}\p{Nd}_])\p{Nd}{1,15}\^[\p{Dash}+⁺])\p{Zs}+(?=\p{Nd})/gu;

/**
 * {@link numericIndicesWithOffsets} with one spelling per index, for comparing
 * a quotation. The caret stays: "10-6" is no quotation of "10^-6".
 */
export const quotedIndicesWithOffsets: typeof numericIndicesWithOffsets = (
  source,
) => {
  const indexed = numericIndicesWithOffsets(source);
  if (!indexed.text.includes("^")) {
    return indexed;
  }
  const kept: number[] = [];
  let text = "";
  let from = 0;
  const keep = (to: number) => {
    text += indexed.text.slice(from, to);
    for (let index = from; index < to; index += 1) {
      kept.push(indexed.original(index));
    }
  };
  for (const { 0: spaces, index } of indexed.text.matchAll(SPACE_AFTER_SIGN)) {
    keep(index);
    from = index + spaces.length;
  }
  if (from === 0) {
    return indexed;
  }
  keep(indexed.text.length);
  return {
    text: text.replace(SIGNED_INDEX, plainSign),
    original: (index) => kept[index] ?? index,
  };
};

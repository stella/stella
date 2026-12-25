// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: the projected source is the validation paragraphs the parsed HTML held, joined as its text was.
import { panic } from "better-result";

import type { ValidationResult } from "@stll/case-law-parsers/validate-ast";

import { conservesText, publishedBlockText } from "./blocks";
import { markupResidueMatchesIn } from "./markup-residue";
import type { ParsedOpinionText } from "./outcome";

/** Traits of the published text, kept as published without another decode. */
export type PublishedTextDefect = {
  readonly type:
    | "entity-reference"
    | "letter-spaced"
    | "literal-tag"
    | "repeated-glyph"
    | "malformed-identifier";
  readonly anchorId: string;
};

/** A shorter block may be a list of initials. */
const LETTER_SPACED_WORDS = 20;
/** Share of one-letter words; ordinary prose holds about one in thirty. */
const LETTER_SPACED_SHARE = 0.3;
/**
 * One-letter words in a row that ordinary text does not reach: "Plan A v B"
 * has three, a table of Y and N two in a line.
 */
const LETTERS_APART = 4;
/** Bare: "N. L. R. B." is a name, and a list of citations is full of them. */
const SINGLE_LETTER = /^\p{L}$/u;

/** The most one-letter words that stand in a row. */
const longestRunOfLetters = (words: readonly string[]): number => {
  let [longest, run] = [0, 0];
  for (const word of words) {
    run = SINGLE_LETTER.test(word) ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
};

const lettersIn = (text: string) => text.replace(/\s/gu, "").length;

/**
 * Blocks the publisher prints as "t h e  c o u r t". Where one word ends and
 * the next begins is lost, so the text is kept as read and marked. Each block
 * answers for itself: a spaced heading or quotation marks no other. A block
 * may hold the letters closed up, so the spaces are read off its stretch of
 * the source, which prints the same letters in the same order.
 */
const letterSpacedDefects = (
  text: ParsedOpinionText,
): PublishedTextDefect[] => {
  const source = text.validationParagraphs.join("\n");
  const words = source.match(/\S+/gu) ?? [];
  if (
    longestRunOfLetters(words) < LETTERS_APART ||
    !conservesText(source, text.units)
  ) {
    return [];
  }
  const defects: PublishedTextDefect[] = [];
  let [at, read, due] = [0, 0, 0];
  for (const block of text.units.flatMap(({ blocks }) => [...blocks])) {
    due += lettersIn(publishedBlockText(block));
    const from = at;
    for (; read < due && at < words.length; at += 1) {
      read += words[at]?.length ?? 0;
    }
    const own = words.slice(from, at);
    const single = own.filter((word) => SINGLE_LETTER.test(word)).length;
    if (
      own.length >= LETTER_SPACED_WORDS &&
      single >= own.length * LETTER_SPACED_SHARE &&
      longestRunOfLetters(own) >= LETTERS_APART
    ) {
      defects.push({ type: "letter-spaced", anchorId: block.anchorId });
    }
  }
  return defects;
};

/** Null means parser failure or actual unsupported markup, rather than a faithful literal. */
export const publishedTextDefects = (
  text: ParsedOpinionText,
  validation: ValidationResult,
): PublishedTextDefect[] | null => {
  if (validation.ok) {
    return letterSpacedDefects(text);
  }
  if (
    validation.issues.some(
      ({ code, severity }) => severity === "error" && code !== "MARKUP_RESIDUE",
    )
  ) {
    return null;
  }
  // Compare every non-whitespace character in order with the independently
  // projected source. A parser leak cannot qualify as published wording.
  const source = text.validationParagraphs.join("");
  if (!conservesText(source, text.units)) {
    return null;
  }
  const storedText = text.units
    .flatMap(({ blocks }) => blocks.map(({ plainText }) => plainText))
    .join("");
  if (source.replace(/\s/gu, "") !== storedText.replace(/\s/gu, "")) {
    return null;
  }
  const defects: PublishedTextDefect[] = [];
  const blocksByAnchor = new Map(
    text.units.flatMap(({ blocks }) =>
      blocks.map((block) => [block.anchorId, block] as const),
    ),
  );
  for (const { anchorId } of validation.stats.markupResidue) {
    const block = blocksByAnchor.get(anchorId);
    if (block === undefined) {
      return panic("Residue anchor is absent from the parsed source");
    }
    // A labelled identifier with an incomplete hexadecimal prefix stays
    // published, with its diagnostic; an unlabelled payload does not qualify.
    const malformedIdentifiers = new Set(
      [
        ...block.plainText.matchAll(
          /\bWallet[ \t]+Owner[ \t]+x[\da-fA-F]{40}(?![\p{L}\p{N}])/gu,
        ),
      ].map((match) => match.index + match[0].length - 40),
    );
    const types = new Set<PublishedTextDefect["type"]>();
    for (const residue of markupResidueMatchesIn(block.plainText)) {
      switch (residue.rule) {
        case "entity":
          types.add("entity-reference");
          break;
        case "html-tag":
          types.add("literal-tag");
          break;
        case "digit-run":
        case "hex-run":
          if (malformedIdentifiers.has(residue.index)) {
            types.add("malformed-identifier");
            break;
          }
          // Inspect the complete context-qualified run, not a bounded excerpt.
          if (new Set(residue.matched).size !== 1) {
            return null;
          }
          types.add("repeated-glyph");
          break;
        case "rtf-control":
        case "xml-marker":
        case "pdf-object":
          return null;
        default:
          residue.rule satisfies never;
          return panic("Unhandled published text residue");
      }
    }
    for (const type of types) {
      defects.push({ type, anchorId });
    }
  }
  return [...defects, ...letterSpacedDefects(text)];
};

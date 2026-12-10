// parser-output-unchanged: the break handling its callers spelled by hand, moved to one owner; each caller reads the text it read before.
import type * as cheerio from "@stll/html";
import { type AnyNode, hasChildren, isTag, isText } from "@stll/html/nodes";

import { isExcludedHtmlTag } from "./visible-html-text";

/**
 * What a publisher's `<br>` becomes once its markup is read as text.
 *
 * `LINE` keeps it as a line break, for a cell whose lines the caller splits
 * or reflows. `SPACE` keeps it as a word boundary, for a paragraph whose
 * printed lines are one run of prose.
 */
export const PUBLISHER_BREAK = {
  LINE: "\n",
  SPACE: " ",
} as const;

export type PublisherBreak =
  (typeof PUBLISHER_BREAK)[keyof typeof PUBLISHER_BREAK];

export type PublisherCellTextOptions = {
  /**
   * Elements whose end also ends a line (`p`, `div`, `li` in a field cell),
   * matched by tag name on the selection's descendants only: the selection's
   * own elements end where the caller's text ends.
   */
  lineEndingTags?: readonly string[];
};

/**
 * Read a publisher cell to text without losing its line breaks.
 *
 * Cheerio's `.text()` drops a `<br>` outright, so the words on either side of
 * one run together (`věta<br>Osoba` reads `větaOsoba`), and a break with
 * spaces around it leaves a double space. This reads every `<br>` as a line
 * break, ends a line after each `lineEndingTags` element, and skips `script`
 * and `style` the way `visibleHtmlText` does. It never mutates the DOM it
 * reads, so a caller can walk the same cell again afterwards. Pass one
 * element per cell: line ends apply to its descendants, not to it.
 *
 * Ingestion readers rewrite a `<br>` element through this or
 * `replacePublisherBreaks`; `publisher-cell-text-census.test.ts` fails on a
 * Cheerio `("br")` selector rewrite anywhere else. Retention projections keep
 * their own reading: they are the independent check on this one.
 */
export const publisherCellText = (
  el: cheerio.Cheerio<AnyNode>,
  options: PublisherCellTextOptions = {},
): string => {
  const lineEnding = new Set(options.lineEndingTags);
  const roots = new Set(el.toArray());
  let text = "";
  // A pending entry is a node to read, or the line end its element owes once
  // its children have been read.
  const pending: (AnyNode | typeof PUBLISHER_BREAK.LINE)[] = el
    .toArray()
    .toReversed();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next === PUBLISHER_BREAK.LINE) {
      text += PUBLISHER_BREAK.LINE;
      continue;
    }
    if (isText(next)) {
      text += next.data;
      continue;
    }
    if (isTag(next) && next.name === "br") {
      text += PUBLISHER_BREAK.LINE;
      continue;
    }
    if (!hasChildren(next) || (isTag(next) && isExcludedHtmlTag(next.name))) {
      continue;
    }
    if (isTag(next) && !roots.has(next) && lineEnding.has(next.name)) {
      pending.push(PUBLISHER_BREAK.LINE);
    }
    for (const child of next.children.toReversed()) {
      pending.push(child);
    }
  }
  return text;
};

/**
 * Words a publisher prints with only breaks between them. A match starts only
 * where a word does, so a failed try never re-walks it.
 */
const WORDS_BETWEEN_BREAKS =
  /(?<![\p{L}\p{M}])\p{L}[\p{L}\p{M}]*(?:(?:<br\s*\/?>)+\p{L}[\p{L}\p{M}]*)+/giu;
const BREAKS = /(?:<br\s*\/?>)+/iu;
const ANY_BREAK = /<br\s*\/?>/giu;

type StoredTextField = {
  field: string;
  value: string;
};

/** A word stored text holds that only exists by dropping a source break. */
export type DroppedBreak = {
  field: string;
  /** The joined word, as the stored text prints it. */
  joined: string;
};

const escapeRegExp = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** A word on its own, not part of a longer one. */
const wholeWordPattern = (word: string): RegExp =>
  new RegExp(`(?<![\\p{L}\\p{M}])${escapeRegExp(word)}(?![\\p{L}\\p{M}])`, "u");

/**
 * The dropped-break family, language-blind: every place stored text prints
 * as one word the two words a source separated with only a `<br>`
 * (`věta<br>Osoba` stored as `větaOsoba`). A joined word any source also
 * prints as a word of its own is not evidence and is skipped, so a finding is
 * a break some reader lost, never the publisher's own spelling.
 *
 * It reads literal `<br>`, `<br/>` and `<br />` between letters. A break the
 * source writes as an entity or with attributes is out of its reach, and a
 * publisher's own break inside a word (`Ústav<br>ní`) reads as a finding.
 */
export const droppedBreaksIn = (
  sources: readonly string[],
  fields: readonly StoredTextField[],
): DroppedBreak[] => {
  // Every run of two or more neighbouring words in a chain: a reader that
  // drops all of a chain's breaks joins all of its words at once.
  const joined = new Set<string>();
  for (const source of sources) {
    for (const [chain] of source.matchAll(WORDS_BETWEEN_BREAKS)) {
      const words = chain.split(BREAKS);
      for (let first = 0; first < words.length - 1; first += 1) {
        for (let last = first + 2; last <= words.length; last += 1) {
          joined.add(words.slice(first, last).join(""));
        }
      }
    }
  }
  if (joined.size === 0) {
    return [];
  }
  const unbroken = sources.map((source) =>
    source.replaceAll(ANY_BREAK, "\u0000"),
  );
  const patterns = [...joined]
    .map((word) => ({ word, pattern: wholeWordPattern(word) }))
    .filter(({ pattern }) => !unbroken.some((text) => pattern.test(text)));
  return fields.flatMap(({ field, value }) =>
    patterns
      .filter(({ pattern }) => pattern.test(value))
      .map(({ word }) => ({ field, joined: word })),
  );
};

/**
 * Replace every `<br>` inside a selection, in place, for a reader that walks
 * the DOM afterwards (an inline walker, a reference-text extractor) rather
 * than reading it to text here. Pass `$.root()` for a whole document.
 */
export const replacePublisherBreaks = (
  selection: cheerio.Cheerio<AnyNode>,
  replacement: PublisherBreak,
): void => {
  selection.find("br").replaceWith(replacement);
};

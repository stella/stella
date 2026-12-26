// parser-output-unchanged: parser primitives moved to @stll/legal-ast without behavior changes.
// parser-output-unchanged: [cz-nss] only the typewriter reflow changed; this parser reads positioned lines, never a typescript.
// parser-output-unchanged: [cz-uohs] only the typewriter reflow changed; this parser reads positioned lines, never a typescript.
// parser-output-unchanged: [pl-kio] only the typewriter reflow changed; this parser reads positioned lines, never a typescript.
// parser-output-unchanged: [pl-kis] only the typewriter reflow changed; this parser reads positioned lines, never a typescript.
// parser-output-unchanged: [pl-sn] only the typewriter reflow changed; this parser reads positioned lines, never a typescript.
// parser-output-unchanged: [pl-uokik] only the typewriter reflow changed; this parser reads positioned lines, never a typescript.
// parser-output-unchanged: [sk-courts] only the typewriter reflow changed; this parser reads positioned lines, never a typescript.
import { panic } from "better-result";

import {
  classifyLineWrap,
  LINE_JOIN,
  LINE_WRAP_TYPE,
  lineJoinOf,
  PRENOMINAL_TITLE_END_RE,
} from "@stll/legal-ast/line-wrap";
import {
  HANGING_ITEM_MARKER_RE,
  LIST_ITEM_OPENING_RE,
  LIST_POINT_RE,
  NUMBERED_POINT_RE,
  opensWithDate,
  printedLabelOpensParagraph,
  splitsDate,
  takesANumber,
} from "@stll/legal-ast/printed-paragraph-labels";
import { normalizeUnicode } from "@stll/text-normalize";

/**
 * Printed lines of a typewriter-era text, read back as paragraphs.
 *
 * Decisions from the 1990s reach the publisher as the court's fixed-width
 * typescript: every printed line is its own paragraph, broken at a margin
 * of about 65 characters, justified with doubled spaces, with words split
 * at the margin by a hyphen. Read line by line, a decision of thirteen
 * thousand characters becomes two hundred paragraphs, sentences and dates
 * are cut in half (`ze dne 7.` / `10. 1991 …`), and a line that happens to
 * open with a number or a Roman numeral reads as a heading or a paragraph
 * number.
 *
 * Paragraphs are rebuilt here, at ingestion: a parser stores real
 * paragraphs, and the raw payload stays the verbatim published record.
 * Whether a text is fixed-width wrapped at all, and at which column, is
 * decided by the one shared classifier (`classifyLineWrap` in
 * `@stll/legal-ast/line-wrap`): most lines end near one column, and many
 * line boundaries fall inside a sentence. Short paragraphs of similar
 * length share a width too, but each ends its sentence. This module owns
 * what a typescript's line ends mean: which continue a paragraph, which
 * hyphen a margin added, and what residue the typewriter left.
 */

/** Where a printed line sits on the page, from its untrimmed text. */
export type PrintedLine = {
  /** Leading spaces: the paragraph indent or a centred line's offset. */
  readonly indent: number;
  /** Characters up to the last visible one, indent included. */
  readonly width: number;
  /** The visible text, trimmed. */
  readonly text: string;
};

/** How a line continues into the next one. */
export const LINE_JOINS = {
  /** The next line opens a new paragraph. */
  BREAK: "break",
  /** The margin broke the line between two words. */
  SPACE: "space",
  /** The margin broke a word: the hyphen is the break's and goes. */
  WORD: "word",
  /** The margin fell after the hyphen of a compound, which stays. */
  COMPOUND: "compound",
} as const;

type PrintedLineJoin = (typeof LINE_JOINS)[keyof typeof LINE_JOINS];

/** A join that continues the paragraph. */
export type ContinuingJoin = Exclude<PrintedLineJoin, typeof LINE_JOINS.BREAK>;

const HARD_WRAP = {
  /**
   * A justified line ends at the margin; a ragged one (a bold ruling, a
   * line whose next word was long) up to a short word before it.
   */
  slackBelow: 8,
  /** A line may overrun the margin by a character or two. */
  slackAbove: 2,
  /**
   * A line this close to the margin was filled to it: a document typed on
   * two machines has two margins a character or two apart.
   */
  filledSlack: 2,
  /** An indent at least this deep centres a line: a heading, never prose. */
  centredIndent: 10,
} as const;

export const printedLine = (raw: string): PrintedLine => {
  const visible = raw.replaceAll("\t", " ").trimEnd();
  const text = visible.trimStart();
  return {
    indent: visible.length - text.length,
    width: visible.length,
    text,
  };
};

/** What a typescript's line ends are, once a text is known to be one. */
export type HardWrapReading = {
  /** The width the typescript's lines end at. */
  readonly margin: number;
  /** How each line continues into the next: one join per adjacent pair. */
  readonly joins: readonly PrintedLineJoin[];
  /**
   * Typewriter residue removed from the text of a reflowed paragraph: the
   * doubled spaces lines were justified with, and a hyphen a margin left
   * inside a line when the text was rewrapped before it reached the
   * publisher ("Ústavního sou- du"), where the text itself spells the word
   * whole elsewhere.
   */
  readonly clean: (text: string) => string;
};

/**
 * A sentence ends here: a full stop, a question, an exclamation, a colon.
 * Not after an initial ("proti žalovanému P." / "F. (dále jen …").
 */
const SENTENCE_END_RE = /(?<!(?:^|[\s(])\p{Lu})[.!?:]["'“”’)]*$/u;
const OPENS_SENTENCE_RE = /^["'„“(]*\p{Lu}/u;
const SOFT_HYPHEN = "\u00ad";
const LETTER_RE = /\p{L}/u;

/** Where the run of letters ending just before `end` starts. */
const lettersStartBefore = (text: string, end: number): number => {
  let start = end;
  while (start > 0 && LETTER_RE.test(text.charAt(start - 1))) {
    start -= 1;
  }
  return start;
};

/** Where the run of letters starting at `start` ends. */
const lettersEndAfter = (text: string, start: number): number => {
  let end = start;
  while (end < text.length && LETTER_RE.test(text.charAt(end))) {
    end += 1;
  }
  return end;
};

type LineEndHyphen = { readonly stem: string; readonly soft: boolean };

/**
 * A line ending in a hyphen the margin may have put there, after a word.
 * Read by scanning back from the end, so a long line costs its length once.
 */
const lineEndHyphenOf = (text: string): LineEndHyphen | null => {
  const mark = text.at(-1);
  if (mark !== "-" && mark !== SOFT_HYPHEN) {
    return null;
  }
  const end = text.length - 1;
  const stem = text.slice(lettersStartBefore(text, end), end);
  return stem === "" ? null : { stem, soft: mark === SOFT_HYPHEN };
};
/** The typewriter stretched the line: words apart by more than a space. */
const JUSTIFIED_RE = /\S {2,}\S/u;

const endsAtMargin = (line: PrintedLine, margin: number): boolean =>
  line.width >= margin - HARD_WRAP.slackBelow &&
  line.width <= margin + HARD_WRAP.slackAbove;

/**
 * The column a typescript's lines end at, or `null` for a text that is not
 * one. Whether a text is fixed-width wrapped is decided by the one shared
 * classifier, which the reader's display of unreparsed rows uses too.
 */
const hardWrapMarginOf = (
  lines: readonly (PrintedLine | null)[],
): number | null => {
  const classification = classifyLineWrap(
    lines.map((line) =>
      line === null ? null : `${" ".repeat(line.indent)}${line.text}`,
    ),
  );
  return classification.type === LINE_WRAP_TYPE.FIXED_WIDTH_WRAPPED
    ? classification.width
    : null;
};

const hangingIndentOf = (line: PrintedLine): number => {
  const marker = HANGING_ITEM_MARKER_RE.exec(line.text)?.[0];
  return line.indent + (marker?.length ?? 0);
};

/**
 * A line of spaced-out letters ("t a k t o :", "O d ů v o d n ě n í") is
 * display type set on a line of its own, whatever the margin did above it.
 */
const SPACED_DISPLAY_LINE_RE = /^\S(?:\s+\S){3,}$/u;

/**
 * The next item of a list: a marker opening a word, under a line that closed
 * the item before it. A marker before a digit is a date wrapped at the
 * margin (`7.` / `10. 1991`), a dash after an unfinished line is part of a
 * name (`v Praze 5` / `- Stodůlky`), and a letter after a line that ended
 * on one goes on citing points of a provision (`písm. b), c),` / `d) …`).
 */
const CLOSES_ITEM_RE = /[.,;:]$/u;
const CITES_POINT_RE = /(?:^|[\s(])(?:\p{L}|\d{1,3})\)[,;]?$/u;

const opensListItem = (above: PrintedLine, line: PrintedLine): boolean =>
  CLOSES_ITEM_RE.test(above.text) &&
  !CITES_POINT_RE.test(above.text) &&
  !takesANumber(above.text) &&
  LIST_ITEM_OPENING_RE.test(line.text);

/**
 * A sentence ending at a line end ends the paragraph when the next line
 * opens a new sentence, unless the line is filled to the margin: the
 * typewriter filled every line of a paragraph but its last, stretching it
 * with doubled spaces where the words fell short. A colon is read the same
 * way: short, it closes a lead-in ("… takto:" / the ruling); filled, it
 * goes on into a citation or a quotation ("Ústavní soud ČR:" / "Sbírka
 * nálezů …"). A line going on in lowercase or with a digit continues an
 * abbreviation or a date (`sp. zn.` / `18 Co 140/2000`, `ze dne 7.` /
 * `10. 1991`).
 */
const endsParagraph = (
  above: PrintedLine,
  line: PrintedLine,
  margin: number,
): boolean =>
  SENTENCE_END_RE.test(above.text) &&
  OPENS_SENTENCE_RE.test(line.text) &&
  above.width < margin - HARD_WRAP.filledSlack &&
  !JUSTIFIED_RE.test(above.text);

/** The sentence goes on: no closing punctuation above, a lowercase word below. */
const typescriptRunsOn = (
  above: PrintedLine,
  line: PrintedLine,
  margin: number,
): boolean =>
  above.indent < HARD_WRAP.centredIndent &&
  above.width >= margin / 2 &&
  !/[.:;!?]$/u.test(above.text) &&
  /^\p{Ll}/u.test(line.text);

/**
 * A line indented deeper than the one above it opens a paragraph, unless it
 * is aligned under the text of the list item above it, or the sentence above
 * plainly goes on into it (`jakákoli podobná` / ` pojistka.`). A list item
 * never opens after a word its number belongs to (`písm.` / `b)`).
 */
const opensParagraph = (
  above: PrintedLine,
  line: PrintedLine,
  margin: number,
): boolean =>
  line.indent >= HARD_WRAP.centredIndent ||
  SPACED_DISPLAY_LINE_RE.test(above.text) ||
  SPACED_DISPLAY_LINE_RE.test(line.text) ||
  opensListItem(above, line) ||
  endsParagraph(above, line, margin) ||
  (line.indent > above.indent &&
    line.indent > hangingIndentOf(above) &&
    !typescriptRunsOn(above, line, margin));

/**
 * Words a suspended hyphen stands before: in "dvou- a tříletý" the hyphen is
 * the author's, and a margin after it must not weld "dvoua".
 */
const SUSPENDED_HYPHEN_NEXT = new Set([
  "a",
  "i",
  "nebo",
  "anebo",
  "či",
  "až",
  "ani",
]);
/**
 * The words a text spells, to tell a word the margin split ("dis-" /
 * "kriminaci", with "diskriminaci" spelled whole elsewhere) from a compound
 * whose hyphen is the author's ("česko-" / "slovenský"). Only the whole
 * word counts as evidence: "Československo" elsewhere does not make
 * "česko-" / "slovenský" one word. Without that evidence a hyphen is kept:
 * a compound read as one word changes the word, a split word read with its
 * hyphen does not.
 */
type Vocabulary = {
  /** Every whole word, lowercased and NFC-normalised. */
  readonly words: ReadonlySet<string>;
  /** Hyphenated compounds the text spells within a line, likewise. */
  readonly compounds: ReadonlySet<string>;
};

const wordKey = (word: string): string =>
  normalizeUnicode(word, "NFC").toLowerCase();

const vocabularyOf = (texts: readonly string[]): Vocabulary => {
  const words = new Set<string>();
  const compounds = new Set<string>();
  for (const text of texts) {
    const normalized = normalizeUnicode(text, "NFC");
    let previous: { word: string; end: number } | null = null;
    for (const match of normalized.matchAll(/\p{L}+/gu)) {
      const [word] = match;
      words.add(wordKey(word));
      // Two words joined by a single hyphen and nothing else are a compound.
      if (
        previous !== null &&
        match.index === previous.end + 1 &&
        normalized.charAt(previous.end) === "-"
      ) {
        compounds.add(wordKey(`${previous.word}-${word}`));
      }
      previous = { word, end: match.index + word.length };
    }
  }
  return { words, compounds };
};

/** How the halves of a hyphenated word read: welded, or as a compound. */
const hyphenatedJoin = (
  vocabulary: Vocabulary,
  stem: string,
  next: string,
): PrintedLineJoin => {
  const rest = /^\p{L}+/u.exec(normalizeUnicode(next, "NFC"))?.[0] ?? "";
  if (SUSPENDED_HYPHEN_NEXT.has(rest)) {
    return LINE_JOINS.SPACE;
  }
  if (vocabulary.compounds.has(wordKey(`${stem}-${rest}`))) {
    return LINE_JOINS.COMPOUND;
  }
  return vocabulary.words.has(wordKey(`${stem}${rest}`))
    ? LINE_JOINS.WORD
    : LINE_JOINS.COMPOUND;
};

const joinOf = (
  above: PrintedLine | null,
  line: PrintedLine | null,
  margin: number,
  vocabulary: Vocabulary,
): PrintedLineJoin => {
  if (
    above === null ||
    line === null ||
    above.text === "" ||
    line.text === "" ||
    opensParagraph(above, line, margin) ||
    !(endsAtMargin(above, margin) || typescriptRunsOn(above, line, margin))
  ) {
    return LINE_JOINS.BREAK;
  }
  const hyphen = lineEndHyphenOf(above.text);
  if (hyphen === null || !/^\p{Ll}/u.test(line.text)) {
    return LINE_JOINS.SPACE;
  }
  return hyphen.soft
    ? LINE_JOINS.WORD
    : hyphenatedJoin(vocabulary, hyphen.stem, line.text);
};

const STRANDED_HYPHEN = "- ";
const STEM_MIN_LETTERS = 2;

/**
 * Join "sou- du" where the text spells "soudu" whole: each "- " is read
 * once, with the letters on either side of it.
 */
const joinStrandedHyphens = (vocabulary: Vocabulary, text: string): string => {
  const parts: string[] = [];
  let copied = 0;
  let at = text.indexOf(STRANDED_HYPHEN);
  while (at !== -1) {
    const stemStart = lettersStartBefore(text, at);
    const restStart = at + STRANDED_HYPHEN.length;
    const restEnd = lettersEndAfter(text, restStart);
    const stem = text.slice(stemStart, at);
    const rest = text.slice(restStart, restEnd);
    if (
      stem.length >= STEM_MIN_LETTERS &&
      /^\p{Ll}/u.test(rest) &&
      hyphenatedJoin(vocabulary, stem, rest) === LINE_JOINS.WORD
    ) {
      parts.push(text.slice(copied, at));
      copied = restStart;
    }
    at = text.indexOf(STRANDED_HYPHEN, restStart);
  }
  parts.push(text.slice(copied));
  return parts.join("");
};

const cleanTypescript =
  (vocabulary: Vocabulary) =>
  (text: string): string =>
    joinStrandedHyphens(vocabulary, text.replaceAll(/ {2,}/gu, " "));

/**
 * Read a text's printed lines as a typescript: `null` for a text that is
 * not one, whose lines then stay as they are. `null` entries (anything that
 * is not body text at that position) always break.
 */
export const readHardWrap = (
  lines: readonly (PrintedLine | null)[],
): HardWrapReading | null => {
  const margin = hardWrapMarginOf(lines);
  if (margin === null) {
    return null;
  }
  const vocabulary = vocabularyOf(
    lines.flatMap((line) => (line === null ? [] : [line.text])),
  );
  return {
    margin,
    joins: lines
      .slice(0, -1)
      .map((above, index) =>
        joinOf(above, lines[index + 1] ?? null, margin, vocabulary),
      ),
    clean: cleanTypescript(vocabulary),
  };
};

/**
 * Plain-text lines (an abstract cell, one `<br>` per printed line) as
 * paragraphs. A text that is not a typescript keeps its lines.
 */
export const reflowPrintedText = (rawLines: readonly string[]): string[] => {
  const lines = rawLines.map(printedLine);
  const reading = readHardWrap(lines);
  if (reading === null) {
    return lines.map(({ text }) => text);
  }
  const paragraphs: string[] = [];
  let current: string[] = [lines[0]?.text ?? ""];
  for (const [index, join] of reading.joins.entries()) {
    const next = lines[index + 1]?.text ?? "";
    switch (join) {
      case LINE_JOINS.BREAK:
        paragraphs.push(reading.clean(current.join("")));
        current = [next];
        break;
      case LINE_JOINS.SPACE:
        current.push(" ", next);
        break;
      case LINE_JOINS.WORD:
        current[current.length - 1] = (current.at(-1) ?? "").slice(0, -1);
        current.push(next);
        break;
      case LINE_JOINS.COMPOUND:
        current.push(next);
        break;
      default: {
        join satisfies never;
        panic("Unhandled line join");
      }
    }
  }
  paragraphs.push(reading.clean(current.join("")));
  return paragraphs;
};

const PDF_PARAGRAPH = {
  indentHeightShare: 0.5,
  // Sparse pages still need a bound on ordinary line spacing.
  maxPitchHeightShare: 2,
  minPitchObservations: 2,
  pitchRounding: 2,
  gapToleranceHeightShare: 0.5,
  shortLineWidthShare: 0.75,
  shortLineGapHeightShare: 2,
} as const;

/**
 * PDF geometry is in points; page coordinates restart on each page. Whether
 * a line's printed label opens a paragraph is the label grammar's call, made
 * here with the layout, so a caller passes text and geometry only.
 */
export type PdfPrintedLine = {
  readonly text: string;
  readonly layout?: {
    readonly x: number;
    readonly y: number;
    readonly height: number;
    readonly width: number;
    readonly pageIndex: number;
  };
};

/** How often each rounded line pitch occurs, and the modal one. */
type PitchTally = {
  pitch: number;
  pitches: Map<number, number>;
};

type PdfPageLayout = PitchTally & {
  left: number;
  right: number;
  height: number;
  /**
   * The pitch tally of each type size on the page. A page that sets quotes or
   * notes in smaller type has two leadings; prose is measured against its own.
   */
  leadings: Map<number, PitchTally>;
};

const roundedPoints = (value: number): number =>
  Math.round(value * PDF_PARAGRAPH.pitchRounding) / PDF_PARAGRAPH.pitchRounding;

/** Count one pitch; the most frequent wins, the smaller one on a tie. */
const tallyPitch = (tally: PitchTally, pitch: number): void => {
  const count = (tally.pitches.get(pitch) ?? 0) + 1;
  tally.pitches.set(pitch, count);
  const modalCount = tally.pitches.get(tally.pitch) ?? 0;
  if (count > modalCount || (count === modalCount && pitch < tally.pitch)) {
    tally.pitch = pitch;
  }
};

/** Whether a tally saw its modal pitch often enough to trust it. */
const settledPitch = (tally: PitchTally | undefined): number | null =>
  tally !== undefined &&
  (tally.pitches.get(tally.pitch) ?? 0) >= PDF_PARAGRAPH.minPitchObservations
    ? tally.pitch
    : null;

/**
 * The ordinary step between two lines of type `height`: the leading of that
 * type size when the page sets enough of it, else the page's own, bounded on
 * a sparse page.
 */
const linePitch = (page: PdfPageLayout, height: number): number =>
  settledPitch(page.leadings.get(roundedPoints(height))) ??
  settledPitch(page) ??
  Math.min(page.pitch, page.height * PDF_PARAGRAPH.maxPitchHeightShare);

/** The modal line pitch tolerates extraction jitter without using a paragraph gap. */
const pdfPageLayouts = (lines: readonly (PdfPrintedLine | null)[]) => {
  const pages = new Map<number, PdfPageLayout>();
  let previous: PdfPrintedLine["layout"];
  for (const line of lines) {
    const layout = line?.layout;
    if (layout === undefined) {
      previous = undefined;
      continue;
    }
    const page = pages.get(layout.pageIndex) ?? {
      left: layout.x,
      right: layout.x + layout.width,
      height: layout.height,
      pitch: layout.height * PDF_PARAGRAPH.maxPitchHeightShare,
      pitches: new Map<number, number>(),
      leadings: new Map<number, PitchTally>(),
    };
    page.left = Math.min(page.left, layout.x);
    page.right = Math.max(page.right, layout.x + layout.width);
    page.height = Math.max(page.height, layout.height);
    if (previous?.pageIndex === layout.pageIndex) {
      const step = Math.abs(layout.y - previous.y);
      const height = Math.max(layout.height, previous.height);
      if (step >= height) {
        const pitch = roundedPoints(step);
        tallyPitch(page, pitch);
        const size = roundedPoints(height);
        const leading = page.leadings.get(size) ?? {
          pitch,
          pitches: new Map<number, number>(),
        };
        tallyPitch(leading, pitch);
        page.leadings.set(size, leading);
      }
    }
    pages.set(layout.pageIndex, page);
    previous = layout;
  }
  return pages;
};

type PdfParagraphLayout =
  | { type: "first-line"; pageIndex: number; firstX: number }
  | {
      type: "continuation";
      pageIndex: number;
      firstX: number;
      continuationX: number;
    };

type PdfParagraphMarginsOptions = {
  paragraph: PdfParagraphLayout;
  layout: NonNullable<PdfPrintedLine["layout"]>;
  tolerance: number;
};

const pdfParagraphMargins = ({
  paragraph,
  layout,
  tolerance,
}: PdfParagraphMarginsOptions) => {
  switch (paragraph.type) {
    case "first-line":
      return { continuationX: paragraph.firstX, returnsToFirstLine: false };
    case "continuation":
      return {
        continuationX: paragraph.continuationX,
        returnsToFirstLine:
          paragraph.pageIndex === layout.pageIndex &&
          Math.abs(paragraph.firstX - paragraph.continuationX) > tolerance &&
          Math.abs(layout.x - paragraph.firstX) <= tolerance,
      };
    default:
      paragraph satisfies never;
      return panic("Unhandled PDF paragraph layout");
  }
};

/**
 * PDF geometry, rather than punctuation, decides where printed paragraphs end.
 * The right margin and ordinary line pitch come from the page's running prose;
 * null entries isolate titles and other display lines. Without geometry the
 * shared text classifier and sentence boundaries must decide the wrap.
 */
type OpensByIndentOptions = {
  above: string;
  line: string;
  /** A continuation line of the current paragraph has set its margin. */
  marginSet: boolean;
  indented: boolean;
  returnsToFirstLine: boolean;
  shortFinalLine: boolean;
};

/**
 * Whether a line's indentation opens a paragraph. Once a continuation line
 * has set the paragraph's margin, a line indented right of it does, however
 * full the line above; a list item's hanging lines sit on that margin and
 * continue it. Before then indentation alone is ambiguous: the first
 * continuation can hang right of a marker or return left from an ordinary
 * paragraph's first-line indent, so it opens one only after a short line.
 */
const opensByIndent = ({
  above,
  line,
  marginSet,
  indented,
  returnsToFirstLine,
  shortFinalLine,
}: OpensByIndentOptions): boolean => {
  if (marginSet && indented) {
    return true;
  }
  return (
    shortFinalLine &&
    !PRENOMINAL_TITLE_END_RE.test(above) &&
    (indented || returnsToFirstLine || OPENS_SENTENCE_RE.test(line))
  );
};

export const readPdfLineJoins = (lines: readonly (PdfPrintedLine | null)[]) => {
  const classification = classifyLineWrap(
    lines.map((line) => line?.text ?? null),
  );
  const pages = pdfPageLayouts(lines);
  let paragraph: PdfParagraphLayout | null = null;
  return lines.map((line, index) => {
    const above = index > 0 ? lines.at(index - 1) : null;
    if (above === undefined || above === null || line === null) {
      // parser-output-unchanged: the absent-object case takes the same branch as before; only its spelling changed.
      paragraph =
        line?.layout !== undefined
          ? {
              type: "first-line",
              pageIndex: line.layout.pageIndex,
              firstX: line.layout.x,
            }
          : null;
      return LINE_JOIN.BREAK;
    }
    const previousLayout = above.layout;
    const layout = line.layout;
    if (previousLayout === undefined || layout === undefined) {
      paragraph =
        layout === undefined
          ? null
          : {
              type: "first-line",
              pageIndex: layout.pageIndex,
              firstX: layout.x,
            };
      if (
        printedLabelOpensParagraph({ above: above.text, line: line.text }) ||
        (SENTENCE_END_RE.test(above.text) &&
          OPENS_SENTENCE_RE.test(line.text) &&
          !PRENOMINAL_TITLE_END_RE.test(above.text))
      ) {
        return LINE_JOIN.BREAK;
      }
      return lineJoinOf(classification, above.text, line.text);
    }
    const page =
      pages.get(previousLayout.pageIndex) ??
      panic("PDF line has no page layout");
    const height = Math.max(previousLayout.height, layout.height);
    if (
      paragraph === null ||
      paragraph.pageIndex !== previousLayout.pageIndex
    ) {
      paragraph = {
        type: "first-line",
        pageIndex: previousLayout.pageIndex,
        firstX: previousLayout.x,
      };
    }
    const indentTolerance = height * PDF_PARAGRAPH.indentHeightShare;
    const { continuationX, returnsToFirstLine } = pdfParagraphMargins({
      paragraph,
      layout,
      tolerance: indentTolerance,
    });
    const samePage = previousLayout.pageIndex === layout.pageIndex;
    const pitch = linePitch(page, height);
    const paragraphGap =
      samePage &&
      Math.abs(layout.y - previousLayout.y) >
        pitch + height * PDF_PARAGRAPH.gapToleranceHeightShare;
    const indented = samePage && layout.x - continuationX > indentTolerance;
    const shortFinalLine =
      previousLayout.width <
        (page.right - page.left) * PDF_PARAGRAPH.shortLineWidthShare &&
      page.right - previousLayout.x - previousLayout.width >
        height * PDF_PARAGRAPH.shortLineGapHeightShare;
    if (
      printedLabelOpensParagraph({
        above: above.text,
        line: line.text,
        aboveFilled: !shortFinalLine,
      }) ||
      paragraphGap ||
      opensByIndent({
        above: above.text,
        line: line.text,
        marginSet: paragraph.type === "continuation",
        indented,
        returnsToFirstLine,
        shortFinalLine,
      })
    ) {
      paragraph = {
        type: "first-line",
        pageIndex: layout.pageIndex,
        firstX: layout.x,
      };
      return LINE_JOIN.BREAK;
    }
    if (!samePage) {
      paragraph = {
        type: "first-line",
        pageIndex: layout.pageIndex,
        firstX: layout.x,
      };
      return LINE_JOIN.SPACE;
    }
    switch (paragraph.type) {
      case "first-line":
        paragraph = {
          type: "continuation",
          pageIndex: layout.pageIndex,
          firstX: paragraph.firstX,
          continuationX: layout.x,
        };
        break;
      case "continuation":
        break;
      default:
        paragraph satisfies never;
        return panic("Unhandled PDF paragraph layout");
    }
    return LINE_JOIN.SPACE;
  });
};

// ── Positioned lines ──────────────────────────────────────

/*
 * Paragraphs read back from positioned printed lines.
 *
 * A decision that reaches a publisher as a printed page keeps one signal a
 * reader can trust: where each line starts and where it stops. A first line
 * sits past the body margin, a list point opens on its marker, and a line
 * that stopped short of the right edge ended its paragraph. A PDF reader
 * measures both edges from the text layer; a converter's pages state the
 * start and leave the end to be estimated. Both decide paragraphs here, with
 * the labels read by the one printed-label grammar.
 */

/** Where a printed line starts and, when known, where it stops, in points. */
export type PositionedLine = {
  readonly text: string;
  readonly x: number;
  readonly right?: number | undefined;
};

/**
 * How far past the body margin a first line has to sit to read as an indent.
 *
 * The observed step is a full tab (72pt body, 108pt indent). Half of that is
 * comfortably above the sub-point jitter the extractor reports for lines that
 * begin at the same margin, and comfortably below a real indent.
 */
export const INDENT_THRESHOLD_PT = 18;

/**
 * Whether the line above runs into the number `line` opens with: it ends on
 * a word the number belongs to (`art.`, `lit.`), or the number is a date
 * (`11. února 2015`) or a date wrapped after its day (`dnia 22.` / `10. 2003`).
 */
const runsIntoNumber = (
  previous: PositionedLine,
  line: PositionedLine,
): boolean =>
  takesANumber(previous.text) ||
  opensWithDate(line.text) ||
  splitsDate(previous.text.trimEnd(), line.text.trimStart());

/**
 * Whether `line` opens a numbered point of its own. A numbered point opens
 * its own paragraph however full the line above ran, unless that line ended
 * on a word the number belongs to (`art.`).
 */
export const opensNumberedPoint = (
  previous: PositionedLine,
  line: PositionedLine,
): boolean =>
  NUMBERED_POINT_RE.test(line.text.trimStart()) &&
  !runsIntoNumber(previous, line);

/** How a publisher marks the points and paragraphs a line can open. */
export type PointMarkers = {
  /** A list point's own number or bullet. */
  readonly list: RegExp;
  /** A number no wrapped sentence starts with. */
  readonly numbered: RegExp;
  /**
   * The number a publisher hangs out left of each paragraph: it opens one
   * where the line below starts further right. A sentence can wrap onto the
   * same characters (`w pkt 3 podpkt.` / `(1) i (2) pisma`), set flush with
   * the lines around it, so the characters alone are not a point.
   */
  readonly paragraphNumber?: RegExp | undefined;
};

export const POINT_MARKERS: PointMarkers = {
  list: LIST_POINT_RE,
  numbered: NUMBERED_POINT_RE,
};

/** A line ending a sentence or a list point, closing quotes included. */
const ENDS_SENTENCE = /[.;:!?…]["”')\]]*$/u;
/** A capital, or an opening bracket or quote: also how a clerk's mark (`[SOP]`) starts. */
const STARTS_SENTENCE = /^[\p{Lu}[(„"]/u;

/**
 * Whether the line above ended only because `line`'s first word no longer
 * fit on it. A line that stopped short of that ended its paragraph.
 *
 * A short first word fits almost any gap, so a line that ended a sentence
 * before a capital or a list point is taken as the paragraph's end: two
 * paragraphs merged would hide the structure, where a missed continuation
 * only leaves the line break the reading had before.
 */
type RanOutOfRoomOptions = {
  previous: PositionedLine;
  line: PositionedLine;
  rightEdge: number;
  markers?: PointMarkers | undefined;
};

export const ranOutOfRoom = ({
  previous,
  line,
  rightEdge,
  markers = POINT_MARKERS,
}: RanOutOfRoomOptions): boolean => {
  const opening = line.text.trimStart();
  if (
    previous.right === undefined ||
    line.right === undefined ||
    (ENDS_SENTENCE.test(previous.text.trimEnd()) &&
      (STARTS_SENTENCE.test(opening) || markers.list.test(opening)))
  ) {
    return false;
  }
  const firstWord = opening.split(/\s/u, 1).at(0) ?? "";
  const characterWidth = (line.right - line.x) / Math.max(1, line.text.length);
  return rightEdge - previous.right < (firstWord.length + 1) * characterWidth;
};

/**
 * Whether the sentence on the line above goes on in `line`: it closes on no
 * punctuation, `line` opens on a lower-case word or a number, and the line
 * above fills at least half its measure, so it is no heading or label.
 *
 * A reader that knows line ends only roughly needs this beside
 * {@link ranOutOfRoom}: a ragged or estimated line end can look short where
 * the sentence plainly runs on.
 */
export const continuesSentence = (
  previous: PositionedLine,
  line: PositionedLine,
  rightEdge: number,
): boolean =>
  previous.right !== undefined &&
  previous.right - previous.x >= (rightEdge - previous.x) / 2 &&
  !ENDS_SENTENCE.test(previous.text.trimEnd()) &&
  /^[\p{Ll}\d]/u.test(line.text.trimStart());

/**
 * A line ending inside a sentence that lists points by their labels: on a
 * label followed by a comma or a joining word (`písm. e), i), l),`,
 * `písm. a), c) a`). The label is captured.
 */
const ENDS_ON_POINT_REFERENCE =
  /(?:^|[\s(,])(\d{1,3}|\p{Ll})\)(?:,|\s+(?:a|i|aj|nebo|anebo|či|až|alebo|lub|albo|oraz|and|or))$/u;
/** A line opening on a point label of the kind such a list cites: `m)`, `3)`. */
const OPENS_ON_POINT_REFERENCE = /^(\d{1,3}|\p{Ll})\)\s/u;

const isNumberLabel = (label: string): boolean => /^\d/u.test(label);

/**
 * Whether `line` goes on with a list of point labels the full line above
 * broke off (`… písm. e), i), l),` / `m) a n) a loterií …`), so its label is
 * a cited point and not a point of its own.
 *
 * The list goes on in the same kind of label: letters after a letter,
 * numbers after a number. The line above has to have run out of room, and
 * it must not itself open on a list point: a point of a printed list ends
 * its paragraph on a ragged last line, and a one-line point that happens to
 * fill the measure (`a) podle písm. b),` / `c) …`) still stands as a point,
 * so the next label opens the next point. Nor may the line step back left
 * of the line above: in a hanging list a point's wrapped lines sit right of
 * the markers, so a label back at the marker margin opens the next point.
 */
const continuesPointEnumeration = ({
  previous,
  line,
  rightEdge,
  markers,
}: {
  previous: PositionedLine;
  line: PositionedLine;
  rightEdge: number;
  markers: PointMarkers;
}): boolean => {
  const cited = ENDS_ON_POINT_REFERENCE.exec(previous.text.trimEnd())?.[1];
  const opening = OPENS_ON_POINT_REFERENCE.exec(line.text.trimStart())?.[1];
  return (
    cited !== undefined &&
    opening !== undefined &&
    isNumberLabel(cited) === isNumberLabel(opening) &&
    !markers.list.test(previous.text.trimStart()) &&
    previous.x - line.x < INDENT_THRESHOLD_PT &&
    ranOutOfRoom({ previous, line, rightEdge, markers })
  );
};

/**
 * Whether `line` opens a paragraph, where the indent alone misreads blocks
 * and lists.
 *
 * An indented line carries on the full line above it when it sits no
 * deeper than that line, or when that line is a list point's first line
 * set with a hanging indent. A short line above ended its paragraph, which
 * is what keeps two one-line points of an operative part apart. A list
 * point opens a paragraph wherever it starts, though nothing indents it.
 */
type PrintedParagraphOptions = {
  previous: PositionedLine | undefined;
  line: PositionedLine;
  next?: PositionedLine | undefined;
  indented: boolean;
  rightEdge: number;
  markers?: PointMarkers | undefined;
};

export const opensBlockParagraph = ({
  previous,
  line,
  next,
  indented,
  rightEdge,
  markers = POINT_MARKERS,
}: PrintedParagraphOptions): boolean => {
  if (previous === undefined || previous.text.length === 0) {
    return indented;
  }
  // A numbered point opens its own paragraph however full the line above
  // ran, unless that line ended on a word the number belongs to (`art.`).
  // Dashes, initials (`C. B.`) and abbreviations (`w. z`) wrap inside
  // sentences, so only the full-line test reads those.
  if (
    (markers.numbered.test(line.text.trimStart()) &&
      !runsIntoNumber(previous, line) &&
      !continuesPointEnumeration({ previous, line, rightEdge, markers })) ||
    (markers.paragraphNumber?.test(line.text.trimStart()) === true &&
      next !== undefined &&
      next.text.length > 0 &&
      next.x - line.x >= INDENT_THRESHOLD_PT)
  ) {
    return true;
  }
  const full = ranOutOfRoom({ previous, line, rightEdge, markers });
  if (!indented) {
    return (
      !full &&
      markers.list.test(line.text.trimStart()) &&
      !runsIntoNumber(previous, line)
    );
  }
  return !(
    full &&
    (line.x - previous.x < INDENT_THRESHOLD_PT ||
      markers.list.test(previous.text.trimStart()) ||
      markers.paragraphNumber?.test(previous.text.trimStart()) === true)
  );
};

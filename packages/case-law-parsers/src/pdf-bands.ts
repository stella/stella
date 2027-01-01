// parser-output-unchanged: The enrolled band readers retain their recorded styled runs and note offsets.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: lists are appended one element at a time and minima read in a loop (from Infinity) instead of spread call arguments; same values.
// parser-output-unchanged: parser primitives moved to @stll/legal-ast without behavior changes.
// parser-output-unchanged: replacing static Record lookup tables with Map preserves identical parser output.
// parser-output-unchanged: [pl-sn] the PDF reader moved here from pl-sn.ts; the Supreme Court page reading is the same code, reached the same way.
// parser-output-unchanged: [pl-kis] the PDF reader moved here from pl-sn.ts; the default reading pl-kis uses is the same code.
// parser-output-unchanged: [cz-nss] the PDF reader moved here from pl-sn.ts; the default reading the NSS document reader uses is the same code.
// parser-output-unchanged: [cz-nss] stripRepeatedFurniture is opt-in and only pl-kis enables it.
// parser-output-unchanged: [cz-uohs] stripRepeatedFurniture is opt-in and only pl-kis enables it.
// parser-output-unchanged: [pl-sn] stripRepeatedFurniture is opt-in and only pl-kis enables it.
// parser-output-unchanged: [pl-uokik] stripRepeatedFurniture is opt-in and only pl-kis enables it.
// parser-output-unchanged: [cz-isir] stripRepeatedFurniture is opt-in and only pl-kis enables it.
/**
 * Reading a decision PDF's typeset pages back as body lines and footnotes.
 *
 * Several publishers serve decisions as PDFs with a real text layer and
 * nothing richer. What the text layer states is their typesetting: a
 * paragraph's first line indented past (or hung out of) the body margin,
 * empty lines between paragraphs, emphasis in the font, superscript
 * references raised over their line, footnotes in smaller type at the foot of
 * the page, and the furniture the page prints around the text: running
 * headers and footers, a letterhead, the page's own number. This module is
 * the one reader of those signals for every source that has them (the Polish
 * Supreme Court, UOKiK, the tax authority's PDF renditions, ÚOHS, NSS
 * documents); a source's parser reads the lines it returns, never the text
 * layer itself.
 *
 * The page's bands are told by shape, never by a publisher's wording:
 *
 * - a running header or footer is a line set apart from the text at the top
 *   or bottom edge of the page, printed at the same place with the same text
 *   on most pages;
 * - a letterhead footer on the first page is the block of small type set
 *   apart below the text that carries the office's contact lines;
 * - a footnote is a numbered line of small type at the page's foot that a
 *   superscript reference above it refers to, and becomes a note line, its
 *   reference a superscript linked to it.
 */

import { panic } from "better-result";

// parser-output-unchanged: imports the document AST from its package owner
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  buildFontStyleRanges,
  normalizeSpanText,
  printedSpanText,
  readPdfTextPages,
  readStandalonePdfTextPages,
} from "@stll/case-law-parsers/court-pdf-text";
import type {
  PdfSpan,
  PdfTextPage,
} from "@stll/case-law-parsers/court-pdf-text";
import { minOf, pushEach } from "@stll/collections";
import type { Inline } from "@stll/legal-ast/document-ast";
import {
  continuesSentence,
  INDENT_THRESHOLD_PT,
  opensBlockParagraph,
  POINT_MARKERS,
  type PointMarkers,
} from "@stll/legal-ast/hard-wrapped-lines";
import { whitespaceEdits } from "@stll/legal-ast/inline-line";
import { AUTHORITY_PARAGRAPH_NUMBER_RE } from "@stll/legal-ast/printed-paragraph-labels";
import { collapsePrintedSpacing } from "@stll/text-normalize";

export type PdfFootnoteReference = {
  readonly label: string;
  readonly noteId: string;
};

const footnoteReferenceOf = (label: string): PdfFootnoteReference => ({
  label,
  noteId: `footnote-${label}`,
});

/** A run of characters sharing font emphasis. */
export type PdfRun = {
  text: string;
  bold: boolean;
  italic?: true | undefined;
  footnoteReference?: PdfFootnoteReference | undefined;
  /** Set raised in small type: an article's or a unit's index (`394¹`). */
  superscript?: true | undefined;
};

/**
 * One typeset line: its runs, and whether the publisher indented it.
 *
 * `blank` lines carry no runs and exist only as the paragraph separator the
 * source prints; keeping them is what lets paragraph assembly stay a reading
 * of the page rather than a guess about sentence endings.
 */
export type PdfLine =
  | {
      readonly type: "text";
      readonly runs: readonly PdfRun[];
      readonly indented: boolean;
      readonly footnote?: PdfFootnoteReference | undefined;
    }
  | { readonly type: "blank" };

/**
 * A line ending in a hyphen that follows a letter: this publisher's line
 * break inside a word. The two halves join with no space between them —
 * "rozpo- znaniu" is a word no search finds again — and the hyphen itself
 * survives only where the break fell inside a real compound.
 */
const SOFT_HYPHEN_END = /\p{L}-$/u;

/**
 * A continuation in lower case resumes a broken word, so the hyphen goes
 * ("rozpo-" + "znaniu"). One in upper case is the second half of a compound
 * the publisher happened to break there, so the hyphen stays
 * ("Administracyjnego-" + "Ośrodka").
 */
const RESUMES_A_BROKEN_WORD = /^\p{Ll}/u;

const HTML_ESCAPES = new Map<string, string>(
  Object.entries({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
  }),
);

const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>]/gu,
    (character) => HTML_ESCAPES.get(character) ?? character,
  );

/**
 * The x every body line of a page starts at: the most common one.
 *
 * Read per page rather than per document because a decision's pages are not
 * all set the same way — a first page carrying a centred heading block has a
 * different spread of positions than a page of running text.
 */
const bodyMarginOf = (
  positions: readonly number[],
  preferHangingMargin = false,
): number => {
  const counts = new Map<number, number>();
  for (const position of positions) {
    const rounded = Math.round(position);
    counts.set(rounded, (counts.get(rounded) ?? 0) + 1);
  }
  let margin = positions.at(0) ?? 0;
  let best = 0;
  for (const [position, count] of counts) {
    if (count > best || (count === best && position < margin)) {
      margin = position;
      best = count;
    }
  }
  if (preferHangingMargin) {
    const continuation = [...counts]
      .filter(
        ([position, count]) =>
          position - margin >= INDENT_THRESHOLD_PT &&
          position - margin <= INDENT_THRESHOLD_PT * 2 &&
          count >= best / 2,
      )
      .toSorted(([, left], [, right]) => right - left)
      .at(0);
    return continuation?.at(0) ?? margin;
  }
  return margin;
};

type ExtractedLine = {
  readonly spans: readonly PdfSpan[];
  readonly text: string;
  readonly x: number;
  /** Where the line ends; read only where block continuation is asked for. */
  readonly right?: number | undefined;
  /**
   * Small digits the text layer printed apart from the line's own text,
   * placed back into it.
   */
  readonly marks?: readonly LineMark[] | undefined;
  /** The line's height up the page; read only where spacing is asked for. */
  readonly y?: number | undefined;
  /**
   * Where the line's first printed character starts: past `x` where the
   * line opens with spaces typed as an indent.
   */
  readonly printedX?: number | undefined;
};

/**
 * Digits set back into their line, placed by how many of its printed
 * characters (whitespace aside) stand before them: counting printed
 * characters survives the spacing the line's text is normalised with.
 *
 * - `superscript`: raised as an index or a reference (`394¹`);
 * - `on-line`: small digits the text layer read apart from the line that are
 *   still its text, a number's next group (`10 000`) or digits not raised
 *   enough to be an index. `spaced` where the type sets them a space apart
 *   from what precedes them; `raised` where three digits right after a
 *   number are raised as far as an index is, which a footnote at the page's
 *   foot can still show to be its reference (`2015¹⁰⁰`).
 */
type LineMark =
  | {
      readonly type: "superscript";
      readonly footnoteReference?: PdfFootnoteReference | undefined;
      readonly after: number;
      readonly text: string;
    }
  | {
      readonly type: "on-line";
      readonly after: number;
      readonly text: string;
      readonly spaced: boolean;
      readonly raised?: true | undefined;
    };

type SuperscriptMark = Extract<LineMark, { type: "superscript" }>;

export type ExtractPdfLinesOptions = {
  /**
   * Read the Supreme Court's page the way it is set, given the decision's
   * docket:
   *
   * - the running header atop every page after the first (`I CSK 2978/25 2`,
   *   or the bare `2`) is dropped rather than read into the paragraph it
   *   interrupts;
   * - empty lines at a page's edges, and empty lines set in small type,
   *   end no paragraph: the first set off the header and the empty footer,
   *   the second are spacing marks left inside running text;
   * - an indented block keeps its lines in one paragraph. The operative part
   *   is set as a block indented past the body margin, each point's first
   *   line indented again, so measured against the body margin every line
   *   of it reads as a first line. A line continues the one above it when
   *   that line ran out of room for this line's first word and this line
   *   sits no deeper than it;
   * - a word space the text layer marks only by a gap between two glyphs,
   *   with no space glyph, is read as a space.
   */
  readonly supremeCourt?: { readonly docket: string } | undefined;
  /**
   * Drop repeated headers, footers, and page numbers via
   * `withoutRepeatedFurniture` without altering paragraph or footnote reading.
   */
  readonly stripRepeatedFurniture?: boolean | undefined;
};

/**
 * Whether a page's first line is its running header: the page's own number,
 * alone or after the docket. Requiring both the page's number and the
 * decision's docket is what keeps a line of text that merely ends in a
 * number in the text.
 */
const isRunningHeader = (
  text: string,
  docket: string,
  pageNumber: number,
): boolean => {
  const words = text.trim().split(/\s+/u);
  if (words.at(-1) !== String(pageNumber)) {
    return false;
  }
  const label = words.slice(0, -1).join(" ");
  return label === "" || label === docket.trim().split(/\s+/u).join(" ");
};

/**
 * How far down the page a running header may sit. The Supreme Court prints it
 * about 6% down and starts the body near 12%; a tenth keeps the two apart.
 */
const RUNNING_HEADER_ZONE_RATIO = 0.1;
// parser-output-unchanged: book pages reuse the same small-type threshold, mode calculation and plain superscript test.
export const SMALL_TYPE_RATIO = 0.86;

const bodyFontSizeOf = (
  lines: readonly {
    readonly spans: readonly { fontSize: number; text: string }[];
  }[],
): number => {
  const counts = new Map<number, number>();
  for (const { spans } of lines) {
    for (const { fontSize, text } of spans) {
      const size = Math.round(fontSize * 10) / 10;
      counts.set(size, (counts.get(size) ?? 0) + text.trim().length);
    }
  }
  let bodySize = 0;
  let best = 0;
  for (const [size, count] of counts) {
    if (count > best) {
      bodySize = size;
      best = count;
    }
  }
  return bodySize;
};

/**
 * The runs of one line, with letter-spaced emphasis collapsed.
 *
 * This court sets its section markers letter by letter
 * (`U z a s a d n i e n i e`), which no search for the word matches and
 * which no heading rule recognises. Collapsed after the bold ranges are
 * mapped, because that mapping finds each span's text inside the line and
 * would miss it once the spacing is gone.
 */
const runsOfLine = (line: ExtractedLine): PdfRun[] => {
  const ranges = buildFontStyleRanges(line.spans, line.text);
  const read = collapsePrintedSpacing(line.text);
  const edits =
    read === line.text
      ? undefined
      : (whitespaceEdits(line.text, read) ??
        panic("Letter spacing changed printed characters"));
  const runs = ranges.flatMap((range) => {
    const text =
      edits === undefined
        ? line.text.slice(range.start, range.end)
        : edits.slice(range.start, range.end).join("");
    return text.length === 0
      ? []
      : [
          {
            text,
            bold: range.bold,
            ...(range.italic ? { italic: true as const } : {}),
          },
        ];
  });
  return line.marks === undefined ? runs : withMarks(runs, line.marks);
};

const runOfMark = (mark: LineMark, run: PdfRun | undefined): PdfRun => {
  const style = {
    bold: run?.bold ?? false,
    // parser-output-unchanged: the absent-object case takes the same branch as before; only its spelling changed.
    ...(run?.italic !== undefined ? { italic: run.italic } : {}),
  };
  switch (mark.type) {
    case "superscript":
      return {
        text: mark.text,
        ...style,
        superscript: true,
        ...(mark.footnoteReference === undefined
          ? {}
          : { footnoteReference: mark.footnoteReference }),
      };
    case "on-line":
      return { text: mark.spaced ? ` ${mark.text}` : mark.text, ...style };
    default: {
      mark satisfies never;
      return panic(`Unhandled line mark: ${JSON.stringify(mark)}`);
    }
  }
};

/**
 * The runs with each mark set in after the printed character it follows.
 * Collapsing letter spacing removes only whitespace, so the count of printed
 * characters still finds the place.
 */
/** Non-space code points in `text`, the unit `withMarks` counts in. */
const printedCodePointsIn = (text: string): number => {
  let count = 0;
  for (const character of text) {
    if (!/\s/u.test(character)) {
      count += 1;
    }
  }
  return count;
};

const withMarks = (
  runs: readonly PdfRun[],
  marks: readonly LineMark[],
): PdfRun[] => {
  const pending = marks.toSorted((left, right) => left.after - right.after);
  const out: PdfRun[] = [];
  let printed = 0;
  const setDue = (run: PdfRun | undefined): void => {
    while (pending.length > 0 && (pending.at(0)?.after ?? 0) <= printed) {
      const mark = pending.shift();
      if (mark !== undefined) {
        out.push(runOfMark(mark, run));
      }
    }
  };
  for (const run of runs) {
    setDue(run);
    let start = 0;
    let end = 0;
    for (const character of run.text) {
      end += character.length;
      if (/\s/u.test(character)) {
        continue;
      }
      printed += 1;
      if ((pending.at(0)?.after ?? Number.POSITIVE_INFINITY) <= printed) {
        out.push({ ...run, text: run.text.slice(start, end) });
        setDue(run);
        start = end;
      }
    }
    if (start < run.text.length) {
      out.push({ ...run, text: run.text.slice(start) });
    }
  }
  setDue(runs.at(-1));
  return out;
};

/**
 * Which departures from a page's body margin open a paragraph.
 *
 * The Supreme Court indents a paragraph's first line. Other publishers set
 * numbered paragraphs with a hanging indent instead: the number sits left of
 * the margin the paragraph's other lines share, so a first line departs from
 * it in the other direction.
 */
export const PDF_PARAGRAPH_START = {
  INDENT: "indent",
  INDENT_OR_OUTDENT: "indent-or-outdent",
} as const;

export type PdfParagraphStart =
  (typeof PDF_PARAGRAPH_START)[keyof typeof PDF_PARAGRAPH_START];

const opensParagraph = (
  offset: number,
  paragraphStart: PdfParagraphStart,
): boolean => {
  switch (paragraphStart) {
    case PDF_PARAGRAPH_START.INDENT:
      return offset >= INDENT_THRESHOLD_PT;
    case PDF_PARAGRAPH_START.INDENT_OR_OUTDENT:
      return Math.abs(offset) >= INDENT_THRESHOLD_PT;
    default: {
      paragraphStart satisfies never;
      return panic(`Unhandled paragraph start: ${String(paragraphStart)}`);
    }
  }
};

/**
 * The x a document's full lines end at: the most common line end, since
 * justified running text outnumbers every short or centred line.
 */
const rightEdgeOf = (lines: readonly ExtractedLine[]): number | undefined => {
  const counts = new Map<number, number>();
  for (const { right, text } of lines) {
    if (right !== undefined && text.length > 0) {
      const rounded = Math.round(right);
      counts.set(rounded, (counts.get(rounded) ?? 0) + 1);
    }
  }
  let edge: number | undefined;
  let best = 0;
  for (const [position, count] of counts) {
    if (count > best || (count === best && position > (edge ?? 0))) {
      edge = position;
      best = count;
    }
  }
  return edge;
};

const NUMBERED_PARAGRAPH_MARKERS: PointMarkers = {
  ...POINT_MARKERS,
  paragraphNumber: AUTHORITY_PARAGRAPH_NUMBER_RE,
};

/** Read one page's lines, keeping blanks and the indent decision. */
const readPage = (
  lines: readonly ExtractedLine[],
  paragraphStart: PdfParagraphStart,
  documentBodyMargin?: number,
  blocks?: {
    readonly rightEdge: number;
    /** The previous page's last line, which a block may run on from. */
    readonly carried: ExtractedLine | undefined;
    /**
     * The document's usual distance from one line to the next, where the
     * publisher sets paragraphs apart by spacing rather than by blank lines.
     */
    readonly linePitch?: number | undefined;
    readonly markers?: PointMarkers | undefined;
  },
): PdfLine[] => {
  const margin =
    documentBodyMargin ??
    bodyMarginOf(lines.filter(({ text }) => text.length > 0).map(({ x }) => x));
  return lines.map((line, index) => {
    if (line.text.length === 0) {
      return { type: "blank" as const };
    }
    const indented = opensParagraph(line.x - margin, paragraphStart);
    const above = lines[index - 1];
    const spacedApart =
      blocks?.linePitch !== undefined &&
      above?.y !== undefined &&
      line.y !== undefined &&
      above.y - line.y > blocks.linePitch * PARAGRAPH_SPACING_RATIO;
    if (blocks === undefined) {
      return { type: "text" as const, runs: runsOfLine(line), indented };
    }
    const previous = index === 0 ? blocks.carried : above;
    const paragraph = {
      previous,
      line,
      next: lines[index + 1],
      rightEdge: blocks.rightEdge,
      markers: blocks.markers ?? POINT_MARKERS,
    };
    const explicitOpening = opensBlockParagraph({
      ...paragraph,
      indented: false,
    });
    const continuation =
      previous !== undefined &&
      continuesSentence(previous, line, blocks.rightEdge);
    return {
      type: "text" as const,
      runs: runsOfLine(line),
      indented:
        explicitOpening ||
        (!continuation &&
          (spacedApart || opensBlockParagraph({ ...paragraph, indented }))),
    };
  });
};

/**
 * How much further apart than its lines a paragraph is set from the next.
 * Observed: 20pt between paragraphs whose lines are 14pt apart.
 */
const PARAGRAPH_SPACING_RATIO = 1.25;

/**
 * The distance from one line of running text to the next that occurs most
 * often, read off lines that follow each other on a page. Undefined for a
 * document of no two consecutive lines.
 */
const linePitchOf = (
  pages: readonly (readonly ExtractedLine[])[],
): number | undefined => {
  const counts = new Map<number, number>();
  for (const lines of pages) {
    for (const [index, line] of lines.entries()) {
      const above = lines[index - 1];
      if (
        above?.y !== undefined &&
        line.y !== undefined &&
        above.text.length > 0 &&
        line.text.length > 0
      ) {
        const pitch = Math.round((above.y - line.y) * 2) / 2;
        if (pitch > 0) {
          counts.set(pitch, (counts.get(pitch) ?? 0) + 1);
        }
      }
    }
  }
  let pitch: number | undefined;
  let best = 0;
  for (const [candidate, count] of counts) {
    if (count > best) {
      pitch = candidate;
      best = count;
    }
  }
  return pitch;
};

/**
 * Join typeset lines back into the paragraphs they were broken from.
 *
 * A paragraph ends where the publisher ended it: at an empty line, or at the
 * next indented first line. Everything else continues the paragraph it is
 * printed under, page boundaries included — a paragraph that runs over a page
 * break is one paragraph, and the source states as much by not indenting the
 * line that continues it.
 */
export const assemblePdfParagraphs = (
  lines: readonly PdfLine[],
): PdfRun[][] => {
  const paragraphs: PdfRun[][] = [];
  let current: PdfRun[] | undefined;

  // Copied rather than shared: joining a broken word rewrites the run it
  // lands in, and the lines handed in are the caller's to keep.
  const copyRun = ({
    bold,
    italic,
    text,
    footnoteReference,
    superscript,
  }: PdfRun): PdfRun => ({
    bold,
    text,
    ...(italic === undefined ? {} : { italic }),
    ...(footnoteReference === undefined ? {} : { footnoteReference }),
    ...(superscript === undefined ? {} : { superscript }),
  });

  for (const line of lines) {
    if (line.type === "blank") {
      current = undefined;
      continue;
    }
    if (current === undefined || line.indented) {
      current = [];
      paragraphs.push(current);
      for (const run of line.runs) {
        current.push(copyRun(run));
      }
      continue;
    }

    const [head, ...tail] = line.runs;
    if (head === undefined) {
      continue;
    }
    const previous = current.at(-1);
    if (previous === undefined) {
      for (const run of line.runs) {
        current.push(copyRun(run));
      }
      continue;
    }

    const brokenWord = SOFT_HYPHEN_END.test(previous.text);
    if (brokenWord && RESUMES_A_BROKEN_WORD.test(head.text)) {
      previous.text = previous.text.slice(0, -1);
    }
    const separator = brokenWord ? "" : " ";
    if (
      previous.bold === head.bold &&
      previous.italic === head.italic &&
      previous.footnoteReference === undefined &&
      head.footnoteReference === undefined &&
      previous.superscript === undefined &&
      head.superscript === undefined
    ) {
      previous.text += separator + head.text;
    } else if (head.superscript === undefined) {
      current.push({ ...copyRun(head), text: separator + head.text });
    } else {
      // The line break's space stays on the baseline, out of the index.
      if (separator.length > 0) {
        current.push({
          text: separator,
          bold: head.bold,
          ...(head.italic === undefined ? {} : { italic: head.italic }),
        });
      }
      current.push(copyRun(head));
    }
    for (const run of tail) {
      current.push(copyRun(run));
    }
  }

  return paragraphs.filter((runs) =>
    runs.some(({ text }) => text.trim().length > 0),
  );
};

/**
 * The paragraphs as markup the Polish decision parser reads: a `<p>` each, with
 * the publisher's bold kept, since that is what the parser keys the operative
 * part off where the decision prints no section heading.
 */
export const pdfParagraphsToHtml = (paragraphs: readonly PdfRun[][]): string =>
  paragraphs
    .map(
      (runs) =>
        `<p>${runs
          .map(({ bold, italic, superscript, text, footnoteReference }) => {
            const raised =
              superscript === true
                ? `<sup>${escapeHtml(text)}</sup>`
                : escapeHtml(text);
            const emphasized = italic === true ? `<i>${raised}</i>` : raised;
            const styled = bold ? `<b>${emphasized}</b>` : emphasized;
            return footnoteReference === undefined
              ? styled
              : `<a href="#${encodeURIComponent(footnoteReference.noteId)}">${styled}</a>`;
          })
          .join("")}</p>`,
    )
    .join("");

/**
 * The runs as document inlines: emphasis kept, a superscript raised, and a
 * footnote reference a link to its note.
 */
export const pdfRunInlines = (runs: readonly PdfRun[]): Inline[] =>
  runs.map(({ bold, italic, superscript, text, footnoteReference }): Inline => {
    let inline: Inline = { type: "text", text };
    if (superscript === true) {
      inline = { type: "superscript", children: [inline] };
    }
    if (italic === true) {
      inline = { type: "italic", children: [inline] };
    }
    if (bold) {
      inline = { type: "bold", children: [inline] };
    }
    return footnoteReference === undefined
      ? inline
      : {
          type: "link",
          href: `#${encodeURIComponent(footnoteReference.noteId)}`,
          children: [inline],
        };
  });

/** One read footnote: its number, its target and its lines, in print order. */
export type PdfNote = PdfFootnoteReference & { readonly lines: PdfLine[] };

/** The note lines grouped by the note they belong to, in the order printed. */
export const pdfNotesOf = (notes: readonly PdfLine[]): PdfNote[] => {
  const grouped = new Map<string, PdfNote>();
  for (const line of notes) {
    if (line.type !== "text" || line.footnote === undefined) {
      continue;
    }
    const group = grouped.get(line.footnote.noteId) ?? {
      ...line.footnote,
      lines: [],
    };
    group.lines.push(line);
    grouped.set(line.footnote.noteId, group);
  }
  return [...grouped.values()];
};

type PdfTextLine = PdfTextPage["lines"][number];

const extractedLineOf = (
  line: PdfTextLine,
  marks?: readonly LineMark[],
): ExtractedLine => ({
  spans: line.spans,
  text: printedSpanText(line.text),
  x: line.bbox.x,
  right: line.bbox.x + line.bbox.width,
  y: line.bbox.y,
  printedX: printedCharactersOf(line).at(0)?.bbox.x,
  ...(marks === undefined || marks.length === 0 ? {} : { marks }),
});

type PdfTextChar = PdfTextLine["spans"][number]["chars"][number];

/**
 * How wide a gap between two glyphs has to be, as a share of the font's own
 * space, to read as a word space the text layer printed no glyph for.
 *
 * Some of this court's PDFs place a word space by position alone, with no
 * space glyph, and the extractor inserts one only past a fixed 0.3 em, wider
 * than the 0.278 em space of the Arial the court sets in. Measured on those
 * PDFs, the letters of one word sit at most 0.05 em apart and such a space
 * leaves 0.16 em or more; two fifths of the space (0.11 em) falls between.
 */
const POSITIONED_SPACE_RATIO = 0.4;

/**
 * A word space's width, in ems, for a document that prints no space glyph to
 * measure: the narrow end of common text faces (Times 0.25 em, Arial
 * 0.278 em).
 */
const TYPOGRAPHIC_SPACE_EM = 0.25;

const SPACE_GLYPH = " ";

/** The most common value, or `undefined` for none. */
export const pdfTypeMode = (values: readonly number[]): number | undefined => {
  const counts = new Map<number, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let mode: number | undefined;
  let best = 0;
  for (const [value, count] of counts) {
    if (count > best) {
      mode = value;
      best = count;
    }
  }
  return mode;
};

/**
 * A space's width per font, in ems, and the width for a font that prints no
 * space.
 */
type SpaceWidths = {
  readonly byFont: ReadonlyMap<string, number>;
  readonly fallback: number;
};

/**
 * Whether the glyph was read off the content stream. The extractor numbers
 * each glyph it reads in stream order and places a space it inserts itself
 * half a step after the glyph before it, so only a printed glyph carries a
 * whole number.
 */
const isPrinted = ({ sequenceIndex }: PdfTextChar): boolean =>
  sequenceIndex !== undefined && Number.isInteger(sequenceIndex);

/**
 * Each font's space width, read off the space glyphs the document prints:
 * the most common width per font, and across the document for a font that
 * prints none. A space the extractor inserted is left out, since it spans
 * whatever gap it filled rather than a space's width. A document that prints
 * no space at all is measured against a typographic word space.
 */
const spaceWidthsOf = (lines: readonly PdfTextLine[]): SpaceWidths => {
  const widths = new Map<string, number[]>();
  for (const { spans } of lines) {
    for (const { chars } of spans) {
      for (const char of chars) {
        const { bbox, fontName, fontSize } = char;
        if (char.char !== SPACE_GLYPH || !isPrinted(char) || fontSize <= 0) {
          continue;
        }
        const em = Math.round((bbox.width / fontSize) * 1000) / 1000;
        const ems = widths.get(fontName);
        if (ems === undefined) {
          widths.set(fontName, [em]);
        } else {
          ems.push(em);
        }
      }
    }
  }
  const fallback =
    pdfTypeMode([...widths.values()].flat()) ?? TYPOGRAPHIC_SPACE_EM;
  const byFont = new Map<string, number>();
  for (const [fontName, ems] of widths) {
    byFont.set(fontName, pdfTypeMode(ems) ?? fallback);
  }
  return { byFont, fallback };
};

const gapBetween = (left: PdfTextChar, right: PdfTextChar): number =>
  right.bbox.x - (left.bbox.x + left.bbox.width);

const printsInk = ({ char }: PdfTextChar): boolean => char.trim().length > 0;

/**
 * The letter spacing after each glyph of a line, in points.
 *
 * It is read per run: the glyphs of one span (one font and size) between two
 * spaces, which share whatever character spacing they were set with. A run
 * is letter-spaced by the narrowest gap between its glyphs: about zero
 * inside a word, and the tracking of a letter-spaced token (`2-9` set with
 * character spacing), where every glyph stands the same gap from the next.
 * That takes two gaps at least, so a run of two glyphs, whose one gap may be
 * a word space, reads as not letter-spaced. A gap to a glyph of another run
 * says nothing about either run's spacing.
 */
const letterSpacingOf = (line: PdfTextLine): number[] => {
  const spacing: number[] = [];
  for (const { chars } of line.spans) {
    let start = spacing.length;
    let gaps: number[] = [];
    let last: PdfTextChar | undefined;
    const close = () => {
      const tracking = gaps.length >= 2 ? Math.max(0, minOf(gaps)) : 0;
      spacing.fill(tracking, start);
      gaps = [];
      last = undefined;
    };
    for (const char of chars) {
      if (!printsInk(char)) {
        close();
        spacing.push(0);
        start = spacing.length;
        continue;
      }
      if (last !== undefined) {
        gaps.push(gapBetween(last, char));
      }
      last = char;
      spacing.push(0);
    }
    close();
  }
  return spacing;
};

/**
 * The line with a space set wherever two glyphs stand a word space apart and
 * the text layer printed none between them.
 *
 * A gap is measured past the letter spacing of the glyph before it (see
 * `letterSpacingOf`), so a letter-spaced token is never split letter by
 * letter, and is a word space past two fifths of that font's space. The
 * space joins the span of the glyph before it, as the extractor's own
 * inserted spaces do.
 */
const withPositionedSpaces = (
  line: PdfTextLine,
  spaceWidths: SpaceWidths,
): PdfTextLine => {
  const chars = line.spans.flatMap((span) => span.chars);
  const letterSpacing = letterSpacingOf(line);
  const spaceAfter = (index: number): PdfTextChar | undefined => {
    const previous = chars[index];
    const next = chars[index + 1];
    if (
      previous === undefined ||
      next === undefined ||
      !printsInk(previous) ||
      !printsInk(next)
    ) {
      return undefined;
    }
    const tracking =
      letterSpacing[index] ??
      panic(`No letter spacing was read for glyph ${index} of its line`);
    const gap = gapBetween(previous, next);
    const space =
      spaceWidths.byFont.get(previous.fontName) ?? spaceWidths.fallback;
    const fontSize = (previous.fontSize + next.fontSize) / 2;
    if (gap - tracking <= space * fontSize * POSITIONED_SPACE_RATIO) {
      return undefined;
    }
    return {
      char: SPACE_GLYPH,
      bbox: {
        x: previous.bbox.x + previous.bbox.width,
        y: previous.bbox.y,
        width: gap,
        height: previous.bbox.height,
      },
      fontSize,
      fontName: previous.fontName,
      baseline: (previous.baseline + next.baseline) / 2,
    };
  };

  let inserted = false;
  let index = 0;
  const spans = line.spans.map((span) => ({ ...span }));
  for (const [spanIndex, span] of spans.entries()) {
    const out: PdfTextChar[] = [];
    for (const char of span.chars) {
      const space = spaceAfter(index - 1);
      if (space !== undefined) {
        inserted = true;
        // At a span boundary the space ends the span before, so a bold
        // range never starts with it.
        const before = out.length === 0 ? spans[spanIndex - 1] : undefined;
        if (before === undefined) {
          out.push(space);
        } else {
          before.chars.push(space);
          before.text += SPACE_GLYPH;
        }
      }
      out.push(char);
      index += 1;
    }
    span.chars = out;
    span.text = out.map(({ char: glyph }) => glyph).join("");
  }
  return inserted
    ? { ...line, spans, text: spans.map(({ text }) => text).join("") }
    : line;
};

/** The printed (non-whitespace) characters of a line, in order. */
const printedCharactersOf = (line: PdfTextLine) =>
  line.spans
    .flatMap(({ chars }) => chars)
    .filter(({ char }) => char.trim().length > 0);

/**
 * The baseline a line's own type sits on: its body-type characters', or,
 * where it is all small type, its characters'. Read off the characters
 * rather than the boxes, since a box's bottom also moves with the type's
 * descent.
 */
const baselineOf = (line: PdfTextLine, bodySize: number): number => {
  const printed = printedCharactersOf(line);
  const body = printed.filter(
    ({ fontSize }) => fontSize > bodySize * SMALL_TYPE_RATIO,
  );
  let lowest = Infinity;
  for (const { baseline } of body.length > 0 ? body : printed) {
    lowest = Math.min(lowest, baseline);
  }
  return lowest;
};

/**
 * The page's lines with every line of small digits folded into the line it
 * is printed over.
 *
 * The text layer gives a raised small-type index its own line, read before
 * the line it belongs to: `art. 394¹ § 1¹` arrives as `1 1` above
 * `art. 394 § 1`. A line counts as one only when it is all digits in small
 * type, sits within a body line's height above the next line, and every
 * mark lies over that line; each mark then follows the characters printed
 * left of it. Anything else stays the line it was.
 *
 * A mark is a superscript on the same evidence as one the text layer kept
 * inside its line: its baseline raised by `SUPERSCRIPT_RAISE_RATIO` of the
 * body size at least, and no number's next group (`10 000`). Otherwise its
 * digits are the line's own text, set back where they are printed.
 */
const liftSuperscripts = (
  lines: readonly PdfTextLine[],
  bodySize: number,
  /** Also read superscripts the text layer kept inside their line. */
  inlineMarks = false,
): ExtractedLine[] => {
  const smallType = (line: PdfTextLine): boolean =>
    printedCharactersOf(line).every(
      ({ fontSize }) => fontSize <= bodySize * SMALL_TYPE_RATIO,
    );
  const marksOver = (
    raised: PdfTextLine,
    base: PdfTextLine | undefined,
  ): LineMark[] | undefined => {
    const characters = printedCharactersOf(raised);
    if (
      base === undefined ||
      characters.length === 0 ||
      !/^[\p{N}\s]+$/u.test(raised.text) ||
      !smallType(raised) ||
      smallType(base)
    ) {
      return undefined;
    }
    const raise = baselineOf(raised, bodySize) - baselineOf(base, bodySize);
    if (
      raise <= 0 ||
      raise >= bodySize ||
      // An index after the line's last word starts past its box; one body
      // size of room keeps `art. 398⁹` at a line's end over its line.
      characters.some(
        ({ bbox }) =>
          bbox.x < base.bbox.x ||
          bbox.x > base.bbox.x + base.bbox.width + bodySize,
      )
    ) {
      return undefined;
    }
    // Adjacent digits are one index (`10`); a gap starts the next mark.
    const groups: (typeof characters)[] = [];
    for (const character of characters) {
      const group = groups.at(-1);
      const previous = group?.at(-1);
      if (
        group !== undefined &&
        previous !== undefined &&
        character.bbox.x - (previous.bbox.x + previous.bbox.width) <
          previous.bbox.width / 2
      ) {
        group.push(character);
      } else {
        groups.push([character]);
      }
    }
    const printed = printedCharactersOf(base);
    const raisedEnough = raise >= bodySize * SUPERSCRIPT_RAISE_RATIO;
    return groups.map((group): LineMark => {
      const x = group.at(0)?.bbox.x ?? 0;
      const preceding = printed.filter(
        ({ bbox }) => bbox.x + bbox.width / 2 < x,
      );
      const after = preceding.reduce(
        (count, { char }) => count + printedCodePointsIn(char),
        0,
      );
      const text = group.map(({ char }) => char).join("");
      const previous = preceding.at(-1);
      const gap =
        previous === undefined || after === 0
          ? Number.POSITIVE_INFINITY
          : x - (previous.bbox.x + previous.bbox.width);
      // A number's next group follows it within a space's width.
      const nextGroup =
        previous !== undefined &&
        gap <= bodySize / 2 &&
        continuesNumber(previous.char, text);
      return raisedEnough && !nextGroup
        ? { type: "superscript", after, text }
        : {
            type: "on-line",
            after,
            text,
            spaced:
              Number.isFinite(gap) && gap >= (previous?.bbox.width ?? 0) / 2,
            ...(raisedEnough ? { raised: true as const } : {}),
          };
    });
  };

  const out: ExtractedLine[] = [];
  let pending: LineMark[] = [];
  for (const [index, line] of lines.entries()) {
    const marks = marksOver(line, lines[index + 1]);
    if (marks !== undefined) {
      pushEach(pending, marks);
      continue;
    }
    if (inlineMarks) {
      const inline = withoutInlineMarks(line, bodySize);
      // Removing digits can merge distinct anchors; preserve their original order first.
      const mapped = [...pending, ...inline.originalMarks]
        .toSorted((left, right) => left.after - right.after)
        .map((mark) => ({ ...mark, after: inline.mapOffset(mark.after) }));
      out.push(extractedLineOf(inline.line, mapped));
    } else {
      out.push(extractedLineOf(line, pending));
    }
    pending = [];
  }
  return out;
};

/**
 * How far above its line's baseline a superscript's baseline sits at least,
 * as a share of the body size, whether the text layer kept it on the line or
 * gave it a line of its own. The text layer keeps a span on its line only
 * within 2pt of the line's baseline, so a superscript raised the usual third
 * of the type gets a line of its own; of what stays, only a span raised most
 * of that way (from 1.8pt over 12pt type) reads as one, where a small digit
 * group set barely higher is still on the line. Measured between baselines,
 * since a box's bottom also moves with the type's descent: a 7pt span's box
 * sits 1pt above a 12pt line's on the same baseline.
 */
const SUPERSCRIPT_RAISE_RATIO = 0.15;

/**
 * Three digits right after a number are its next group (`10 000`), however
 * the typesetter set them, never an index or a reference.
 */
const continuesNumber = (before: string, digits: string): boolean =>
  /^\d{3}$/u.test(digits) && /^\d$/u.test(before.trimEnd().slice(-1));

/**
 * A line without the superscripts the text layer kept on it, and those
 * superscripts as marks: a span of digits alone, set in small type, its
 * baseline raised well above the line's body-type characters (`Tekst¹`),
 * that does not carry on a number before it. The text loses only the marks,
 * each found from where the span before it ended, so equal digits earlier in
 * the line stay.
 */
type WithoutInlineMarksResult = {
  line: PdfTextLine;
  originalMarks: SuperscriptMark[];
  mapOffset: (originalPrintedOffset: number) => number;
};

const withoutInlineMarks = (
  line: PdfTextLine,
  bodySize: number,
): WithoutInlineMarksResult => {
  const unchanged = {
    line,
    originalMarks: [],
    mapOffset: (after: number) => after,
  };
  const body = printedCharactersOf(line).filter(
    ({ fontSize }) => fontSize > bodySize * SMALL_TYPE_RATIO,
  );
  if (body.length === 0) {
    return unchanged;
  }
  let baseline = Infinity;
  for (const character of body) {
    baseline = Math.min(baseline, character.baseline);
  }
  const raisedSmall = ({
    chars,
    fontSize,
    text,
  }: PdfTextLine["spans"][number]) =>
    /^\d{1,3}$/u.test(text.trim()) &&
    fontSize <= bodySize * SMALL_TYPE_RATIO &&
    chars.every(
      (character) =>
        character.char.trim().length === 0 ||
        character.baseline - baseline >= bodySize * SUPERSCRIPT_RAISE_RATIO,
    );
  if (!line.spans.some(raisedSmall)) {
    return unchanged;
  }
  const originalMarks: SuperscriptMark[] = [];
  const kept: PdfTextLine["spans"] = [];
  let text = "";
  let cursor = 0;
  let printed = 0;
  // Each original non-space code-point boundary maps to its retained boundary.
  const offsets = [0];
  for (const span of line.spans) {
    const at = line.text.indexOf(span.text, cursor);
    if (at === -1) {
      return unchanged;
    }
    text += line.text.slice(cursor, at);
    const removed =
      raisedSmall(span) &&
      !continuesNumber(line.text.slice(0, at), span.text.trim());
    if (removed) {
      originalMarks.push({
        type: "superscript",
        after: offsets.length - 1,
        text: span.text.trim(),
      });
    } else {
      kept.push(span);
      text += span.text;
    }
    for (
      let remaining = printedCodePointsIn(span.text);
      remaining > 0;
      remaining -= 1
    ) {
      if (!removed) {
        printed += 1;
      }
      offsets.push(printed);
    }
    cursor = at + span.text.length;
  }
  text += line.text.slice(cursor);
  return originalMarks.length === 0
    ? unchanged
    : {
        line: { ...line, spans: kept, text },
        originalMarks,
        mapOffset: (after) =>
          offsets[after] ??
          panic("Raised reference offset has no original printed boundary"),
      };
};

/** Every line of every page, in reading order. */
export const extractPdfLines = async (
  pdfBytes: Uint8Array,
  paragraphStart: PdfParagraphStart = PDF_PARAGRAPH_START.INDENT,
  options: ExtractPdfLinesOptions = {},
): Promise<PdfLine[]> => {
  const textPages = await readPdfTextPages(pdfBytes);
  const { stripRepeatedFurniture, supremeCourt } = options;
  if (supremeCourt === undefined) {
    const pageLines =
      stripRepeatedFurniture === true
        ? withoutRepeatedFurniture(
            textPages,
            bodyFontSizeOf(textPages.flatMap(({ lines }) => lines)),
            { stripFirstPageLetterhead: false },
          )
        : textPages.map(({ lines }) => lines);
    return pageLines.flatMap((lines) =>
      readPage(
        lines.map((line) => extractedLineOf(line)),
        paragraphStart,
      ),
    );
  }

  const spaceWidths = spaceWidthsOf(textPages.flatMap(({ lines }) => lines));
  const spacedPages = textPages.map(({ height, lines }) => ({
    height,
    lines: lines.map((line) => withPositionedSpaces(line, spaceWidths)),
  }));
  const pages = spacedPages.map(({ height, lines }, pageIndex) => {
    const first = lines.findIndex(({ text }) => text.trim().length > 0);
    const header = lines[first];
    // A header is the page's first line, printed in its top margin: the same
    // number opening the body further down is text.
    return pageIndex > 0 &&
      header !== undefined &&
      height - header.bbox.y <= height * RUNNING_HEADER_ZONE_RATIO &&
      isRunningHeader(
        normalizeSpanText(header.text),
        supremeCourt.docket,
        pageIndex + 1,
      )
      ? lines.toSpliced(first, 1)
      : lines;
  });
  return readSetPages({
    textPages: spacedPages,
    pages,
    paragraphStart,
    reading: SUPREME_COURT_READING,
  }).body;
};

export type PdfBodyAndNotes = {
  body: PdfLine[];
  notes: PdfLine[];
};

/** How a publisher's set pages are read, past their furniture. */
type SetPageReading = {
  /** Read each page's footnotes out of its text, not where they are printed. */
  readonly separateNotes: boolean;
  /** Open a paragraph where a line sits further below the one above. */
  readonly paragraphSpacing: boolean;
  /**
   * Measure a line's indent from its first printed character, so an indent
   * typed as spaces is one.
   */
  readonly printedIndent: boolean;
  /** Read superscripts the text layer kept inside their line, too. */
  readonly inlineMarks: boolean;
  readonly markers: PointMarkers;
};

const SUPREME_COURT_READING: SetPageReading = {
  separateNotes: false,
  paragraphSpacing: false,
  printedIndent: false,
  inlineMarks: false,
  markers: POINT_MARKERS,
};

const LETTERHEAD_READING: SetPageReading = {
  separateNotes: true,
  paragraphSpacing: true,
  printedIndent: true,
  inlineMarks: true,
  markers: NUMBERED_PARAGRAPH_MARKERS,
};

/**
 * How far into the page from its top or bottom edge a letterhead, a footer or
 * a page number sits. The furthest observed, a three-line footer, reaches 11%
 * up the page; the body's first and last lines start further in.
 */
const EDGE_ZONE_RATIO = 0.15;

/** How far apart the same footer may sit on two pages and still be one. */
const SAME_PLACE_PT = 2;

/** `3`, `- 3 -`, `3/16`, `Strona 3 z 16`, `str. 3`: page 3's own number. */
const isPageNumber = (text: string, pageNumber: number): boolean => {
  const match =
    /^(?:(?:strona|str\.) ?)?[-–—]? ?(?<page>\d{1,4}) ?[-–—]?(?: ?(?:z|\/) ?\d{1,4})?$/iu.exec(
      text.replace(/\s+/gu, " ").trim(),
    );
  return match?.groups?.["page"] === String(pageNumber);
};

/**
 * A line's trailing page count after its words: `… soutěže 2/13`,
 * `… 2 z 13`. The words before it are what repeats from page to page.
 */
const PAGE_COUNT_SUFFIX = / (?<count>(?<page>\d{1,4}) ?(?:\/|z) ?\d{1,4})$/u;

/**
 * On how many of a document's pages a letterhead line has to sit at the same
 * place to be one: most of them. Never fewer than two, since one page states
 * no repetition.
 */
const LETTERHEAD_PAGE_SHARE = 0.6;

/**
 * How far right of the page's left edge, as a share of its width, a page
 * number's middle sits at least: centred, or set toward the outer margin. A
 * list point's or a table cell's number sits at the body's left margin.
 */
const PAGE_NUMBER_MIDDLE_RATIO = 0.35;

/**
 * How much larger than the body a page number may be set: a point over it
 * (12pt under 11pt) is seen, a heading is set larger.
 */
const PAGE_NUMBER_TYPE_RATIO = 1.15;

/** Whether every printed character of a line is set in small type. */
const setSmall = (line: PdfTextLine, bodySize: number): boolean => {
  const printed = printedCharactersOf(line);
  return (
    printed.length > 0 &&
    printed.every(({ fontSize }) => fontSize <= bodySize * SMALL_TYPE_RATIO)
  );
};

/**
 * How far a running header or footer in the body's own type sits from the
 * text, in the document's line pitches at least. Observed: ÚOHS prints its
 * docket header almost four pitches above the first line of text, where a
 * heading sits within two of the paragraph it opens and a table's repeated
 * head row within one of its first row.
 */
const BAND_GAP_PITCHES = 1.75;

/**
 * A line a letterhead prints to reach the office: an e-mail address, a web
 * address, or a telephone or fax number after its label.
 */
const CONTACT_LINE =
  /[\p{L}\d]@[\p{L}\d-]+\.\p{L}|\bwww\.|:\/\/|\b(?:tel|telefon|fax|faks)\b\.?:?\s*\+?\d/iu;

/**
 * A Code 39 barcode as its font prints it: the payload between the
 * asterisks that start and stop the code.
 */
const BARCODE_LINE = /^\*(?<payload>[\dA-Z\-. $/+%]+)\*$/iu;

const inEdgeZone = (line: PdfTextLine, height: number): boolean =>
  line.bbox.y < height * EDGE_ZONE_RATIO ||
  line.bbox.y > height * (1 - EDGE_ZONE_RATIO);

/** How far `line` sits from the nearest other line; Infinity when alone. */
const nearestLineGap = (
  line: PdfTextLine,
  lines: readonly PdfTextLine[],
): number => {
  let nearest = Infinity;
  for (const other of lines) {
    if (other !== line) {
      nearest = Math.min(nearest, Math.abs(other.bbox.y - line.bbox.y));
    }
  }
  return nearest;
};

/**
 * Where each page's bands stand: its printed lines outside its notes from the
 * foot up, its outermost lines where they stand apart from the text, the
 * first page's letterhead footer, and which lines are barcodes over their
 * payload. `withoutRepeatedFurniture` says what each one means.
 */
const pageBandsOf = (
  pages: readonly PdfTextPage[],
  bodySize: number,
  notesOn: (page: number) => ReadonlySet<number>,
) => {
  const textPitch =
    linePitchOf(
      pages.map(({ lines }) => lines.map((line) => extractedLineOf(line))),
    ) ?? bodySize;
  const setApart = (line: PdfTextLine, other: PdfTextLine | undefined) =>
    other === undefined ||
    Math.abs(line.bbox.y - other.bbox.y) >= textPitch * BAND_GAP_PITCHES;
  const printedByHeight = pages.map(({ lines }, page) =>
    lines
      .filter(
        (line) =>
          printedCharactersOf(line).length > 0 &&
          !notesOn(page).has(line.bbox.y),
      )
      .toSorted((left, right) => left.bbox.y - right.bbox.y),
  );
  const outermost = printedByHeight.map((printed): ReadonlySet<PdfTextLine> => {
    const lowest = printed.at(0);
    const highest = printed.at(-1);
    return new Set([
      ...(lowest !== undefined && setApart(lowest, printed.at(1))
        ? [lowest]
        : []),
      ...(highest !== undefined && setApart(highest, printed.at(-2))
        ? [highest]
        : []),
    ]);
  });
  const firstPageFooter = ((): ReadonlySet<PdfTextLine> => {
    const first = pages.at(0);
    if (first === undefined) {
      return new Set();
    }
    const printed =
      printedByHeight.at(0) ?? panic("The first page has its printed lines");
    // The page's own number may stand below the footer.
    const from = isPageNumber(normalizeSpanText(printed.at(0)?.text ?? ""), 1)
      ? 1
      : 0;
    // The footer's lines follow each other closely; a line set apart above
    // them is the text's, small type or not.
    const block: PdfTextLine[] = [];
    for (const line of printed.slice(from)) {
      const below = block.at(-1);
      if (
        !inEdgeZone(line, first.height) ||
        !setSmall(line, bodySize) ||
        (below !== undefined && setApart(line, below))
      ) {
        break;
      }
      block.push(line);
    }
    const top = block.at(-1);
    const above = printed.at(from + block.length);
    // A page of nothing but its footer has no text to set it apart from.
    return top !== undefined &&
      above !== undefined &&
      setApart(top, above) &&
      block.some((line) => CONTACT_LINE.test(normalizeSpanText(line.text)))
      ? new Set(block)
      : new Set();
  })();
  // A barcode line, where the line printed right below it is its payload.
  const isBarcode = (line: PdfTextLine, page: number): boolean => {
    const payload = BARCODE_LINE.exec(normalizeSpanText(line.text))?.groups?.[
      "payload"
    ];
    if (payload === undefined) {
      return false;
    }
    const printed =
      printedByHeight.at(page) ?? panic("Every page has its printed lines");
    const at = printed.indexOf(line);
    const below = at > 0 ? printed.at(at - 1) : undefined;
    return (
      below !== undefined &&
      normalizeSpanText(below.text).toUpperCase() === payload.toUpperCase()
    );
  };
  return { outermost, firstPageFooter, isBarcode };
};

/**
 * Each page's lines without what the publisher prints around the text: its
 * running header or footer, its letterhead, a barcode, and the page's own
 * number.
 *
 * A running line has to show it is one. It sits in a page's top or bottom
 * edge zone and repeats at the same height, with the same text, on most
 * pages. Set in small type, that is enough: a footer printed under the text.
 * Set in the body's own type, it also has to be the page's outermost printed
 * line, set apart from the text by `BAND_GAP_PITCHES` line pitches at least,
 * which is where a running header stands; a heading or a sentence that comes
 * back at the same place on several pages, or a table's head row repeated
 * on each page, sits inside the text and stays. Digits remain part of the
 * comparison; only a trailing page number on a contact line is left out. A
 * footer whose two lines the text layer read as one on some page
 * (`gdansk@uokik.gov.pl www.uokik.gov.pl 2 ul. Podwale`) is still the
 * footer: every piece of it is a repeated line.
 *
 * The first page's letterhead footer prints once, so it shows no repetition.
 * It is the block of small type at the foot of the first page, set apart from
 * the text above it by `BAND_GAP_PITCHES` line pitches at least, that holds a
 * contact line (`CONTACT_LINE`): the office's address, telephone, e-mail and
 * web address, with the name of whoever handled the case.
 *
 * A barcode prints its payload between asterisks in a barcode font, with the
 * payload itself printed in text right below it; the barcode line is
 * dropped and the payload kept.
 *
 * A page number is the page's own number alone or in its usual wording
 * (`3`, `- 3 -`, `3/16`, `Strona 3 z 16`), printed as the page's first or
 * last line once the letterhead is gone, centred or toward the margin, in
 * type no larger than the body's. It sits at least the body's line spacing
 * away from every other line, or, closer but still clear of the type, at the
 * height another page prints its own number. A footnote's number has the
 * note's text below or beside it, a list point's or a table cell's sits at
 * the body's left margin, and a centred cell sits within the line spacing of
 * its row, so none reads as one. A line is never judged by where it sits
 * against the footer, because a page number printed down the margin sits
 * beside the text, not below it.
 *
 * Footnotes are read first, and no line of one is ever taken for furniture.
 */
const withoutRepeatedFurniture = (
  pages: readonly PdfTextPage[],
  bodySize: number,
  {
    stripFirstPageLetterhead = true,
  }: { stripFirstPageLetterhead?: boolean } = {},
): PdfTextLine[][] => {
  let read: NotesRead = { label: 0 };
  const notePositions = pages.map(({ lines }, pageIndex) => {
    const page = pageNotesOf({
      lines: liftSuperscripts(lines, bodySize, true),
      bodySize,
      before: read,
      pageNumber: pageIndex + 1,
    });
    read = page.read;
    return new Set(
      page.noteLines.map(
        (line) => line.y ?? panic("A PDF note line must have a position"),
      ),
    );
  });
  // An explicitly labelled page count or a contact footer may append this
  // page's number. Other digits distinguish amounts and the address itself.
  const keyOf = (line: PdfTextLine, page: number): string => {
    const text = normalizeSpanText(line.text).replace(/\s+/gu, " ").trim();
    const labeledPage = /\b(?:page|strona) (?<number>\d{1,6})$/iu.exec(text)
      ?.groups?.["number"];
    if (labeledPage === String(page + 1)) {
      return text.slice(0, -labeledPage.length).trim();
    }
    // A footer that counts its pages (`Úřad pro ochranu hospodářské soutěže
    // 2/13`, `… 2 z 13`) prints this page's number against the total.
    const counted = PAGE_COUNT_SUFFIX.exec(text);
    const words = counted === null ? "" : text.slice(0, counted.index).trim();
    if (
      counted?.groups?.["page"] === String(page + 1) &&
      /\p{L}/u.test(words)
    ) {
      return words;
    }
    const contact =
      text.includes("@") || text.includes("www.") || text.includes("://");
    const suffix = ` ${String(page + 1)}`;
    return contact && text.endsWith(suffix)
      ? text.slice(0, -suffix.length)
      : text;
  };

  const notesOn = (page: number): ReadonlySet<number> =>
    notePositions.at(page) ?? panic("Every page has classified note regions");
  const { outermost, firstPageFooter, isBarcode } = pageBandsOf(
    pages,
    bodySize,
    notesOn,
  );
  const runningCandidate = (
    line: PdfTextLine,
    height: number,
    page: number,
  ): boolean =>
    inEdgeZone(line, height) &&
    /\p{L}/u.test(line.text) &&
    (setSmall(line, bodySize) || (outermost.at(page)?.has(line) ?? false));
  const placed = new Map<string, { page: number; y: number }[]>();
  for (const [page, { height, lines }] of pages.entries()) {
    const protectedNotes = notesOn(page);
    for (const line of lines) {
      if (
        !protectedNotes.has(line.bbox.y) &&
        runningCandidate(line, height, page)
      ) {
        const key = keyOf(line, page);
        const places = placed.get(key);
        if (places === undefined) {
          placed.set(key, [{ page, y: line.bbox.y }]);
        } else {
          places.push({ page, y: line.bbox.y });
        }
      }
    }
  }
  const repeatedOn = Math.max(
    2,
    Math.ceil(pages.length * LETTERHEAD_PAGE_SHARE),
  );
  const repeatedAt = (key: string, at: number): boolean =>
    new Set(
      (
        placed.get(key) ??
        panic("A candidate footer must have recorded positions")
      )
        .filter(({ y }) => Math.abs(y - at) <= SAME_PLACE_PT)
        .map(({ page }) => page),
    ).size >= repeatedOn;
  // Longest first, so a piece is taken whole before a shorter one inside it.
  const repeatedKeys = [...placed]
    .filter(([key, places]) => places.some(({ y }) => repeatedAt(key, y)))
    .map(([key]) => key)
    .toSorted((left, right) => right.length - left.length);
  const isMergedFooter = (key: string, page: number): boolean => {
    let rest = key;
    let pieces = 0;
    for (const repeated of repeatedKeys) {
      pieces += rest.split(repeated).length - 1;
      rest = rest.replaceAll(repeated, " ");
    }
    return (
      pieces >= 2 &&
      (rest.trim().length === 0 || isPageNumber(rest.trim(), page + 1))
    );
  };

  const keptPages = pages.map(({ height, lines }, page) =>
    lines.filter((line) => {
      if (notesOn(page).has(line.bbox.y)) {
        return true;
      }
      if (
        (stripFirstPageLetterhead && page === 0 && firstPageFooter.has(line)) ||
        isBarcode(line, page)
      ) {
        return false;
      }
      if (!runningCandidate(line, height, page)) {
        return true;
      }
      const key = keyOf(line, page);
      return !(repeatedAt(key, line.bbox.y) || isMergedFooter(key, page));
    }),
  );
  const linePitch =
    linePitchOf(
      keptPages.map((lines) => lines.map((line) => extractedLineOf(line))),
    ) ?? bodySize;

  // Each page's own number as printed, with how far it sits from the
  // nearest other line, before deciding how far is far enough.
  const numbers = pages.map(({ height, width }, page) => {
    const printedLines = (
      keptPages.at(page) ?? panic("Every page must have retained lines")
    ).filter((line) => printedCharactersOf(line).length > 0);
    const byHeight = printedLines.toSorted(
      (left, right) => left.bbox.y - right.bbox.y,
    );
    return [byHeight.at(0), byHeight.at(-1)].flatMap((line) => {
      if (line === undefined) {
        return [];
      }
      const printed = printedCharactersOf(line);
      const left = printed.at(0)?.bbox.x ?? 0;
      const lastCharacter = printed.at(-1);
      const right =
        lastCharacter === undefined
          ? left
          : lastCharacter.bbox.x + lastCharacter.bbox.width;
      return inEdgeZone(line, height) &&
        (left + right) / 2 >= width * PAGE_NUMBER_MIDDLE_RATIO &&
        printed.every(
          ({ fontSize }) => fontSize <= bodySize * PAGE_NUMBER_TYPE_RATIO,
        ) &&
        isPageNumber(normalizeSpanText(line.text), page + 1)
        ? [
            {
              line,
              gap: nearestLineGap(line, printedLines),
            },
          ]
        : [];
    });
  });
  // Set apart from the text by a body line: a raised reference or index sits
  // within a line's height of the line it belongs to, and a table's cell
  // within the body's line spacing of the row above. A number printed closer
  // than the line spacing, though still clear of the type, is the page's
  // number only where another page prints its own at the same height.
  const clear = numbers.map((candidates) =>
    candidates.filter(({ gap }) => gap >= bodySize),
  );
  const numberedAtSamePlace = (page: number, line: PdfTextLine): boolean =>
    clear.some(
      (candidates, other) =>
        other !== page &&
        candidates.some(
          (candidate) =>
            Math.abs(candidate.line.bbox.y - line.bbox.y) <= SAME_PLACE_PT,
        ),
    );
  return keptPages.map((lines, page) => {
    const pageNumbers = new Set(
      (clear.at(page) ?? panic("Every page must have classified lines"))
        .filter(
          ({ gap, line }) =>
            gap >= linePitch || numberedAtSamePlace(page, line),
        )
        .map(({ line }) => line),
    );
    return lines.filter((line) => !pageNumbers.has(line));
  });
};

/**
 * How much smaller than the body a footnote is set. Notes are set a point or
 * two below the body (10pt under 11pt), where a superscript is set far
 * smaller still.
 */
const NOTE_TYPE_RATIO = 0.95;

const printedSpansOf = (line: ExtractedLine): readonly PdfSpan[] =>
  line.spans.filter(({ text }) => text.trim().length > 0);

type NoteOpening = {
  readonly label: string;
  readonly runs: PdfRun[];
  /** The size the number is set in, where the text layer kept it a span. */
  readonly labelSize?: number | undefined;
};

/**
 * The number a footnote opens with, and the note's runs without it: a line
 * of the number alone in small type, the number raised over the note's
 * first word, or the number set in small type before it on the same line.
 */
const noteOpeningOf = (
  line: ExtractedLine,
  bodySize: number,
): NoteOpening | undefined => {
  const [first] = printedSpansOf(line);
  const leading = line.marks?.at(0);
  if (leading?.type === "superscript" && leading.after === 0) {
    return /^\d{1,3}$/u.test(leading.text)
      ? {
          label: leading.text,
          runs: runsOfLine({ ...line, marks: line.marks?.slice(1) }),
        }
      : undefined;
  }
  if (
    first === undefined ||
    first.fontSize > bodySize * SMALL_TYPE_RATIO ||
    !/^\d{1,3}$/u.test(first.text.trim())
  ) {
    return undefined;
  }
  const label = first.text.trim();
  const runs = runsOfLine(line);
  const [head, ...tail] = runs;
  if (head === undefined) {
    return undefined;
  }
  const rest = head.text.trimStart().slice(label.length).trimStart();
  return {
    label,
    runs: rest.length === 0 ? tail : [{ ...head, text: rest }, ...tail],
    labelSize: first.fontSize,
  };
};

type PageNotes = {
  /** The page's lines down to its first footnote. */
  readonly body: readonly ExtractedLine[];
  /** Each note's opening and the lines it runs on to. */
  readonly notes: readonly (NoteOpening & {
    readonly lines: readonly ExtractedLine[];
  })[];
  readonly noteLines: readonly ExtractedLine[];
  readonly read: NotesRead;
};

/** A detached footer lies beyond the spacing established within a note. */
const NOTE_REGION_GAP_FACTOR = 1.5;

const medianNotePitch = (pitches: readonly number[]): number | undefined => {
  const sorted = pitches.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const high = sorted.at(middle);
  if (high === undefined || sorted.length % 2 !== 0) {
    return high;
  }
  return (
    ((sorted.at(middle - 1) ?? panic("An even pitch set has a lower middle")) +
      high) /
    2
  );
};

/**
 * A unit an exponent follows (`m²`, `km³`), so its raised digit is no note's
 * reference.
 */
const EXPONENT_UNIT = /(?:^|[^\p{L}])(?:mm|cm|dm|m|km|ha)$/u;

export const isPlainPdfNoteReference = (before: string) =>
  !/\d$/u.test(before) && !EXPONENT_UNIT.test(before);

/**
 * The superscripts of a line, each with whether it reads as a footnote's
 * reference on its own. One after a word or a mark does; one after a unit
 * (`m²`) or a digit can as well be an exponent (`10⁶`) or an article's index
 * (`art. 479⁴⁵`) as a reference (`art. 25¹¹`). Three digits raised right
 * after a number read as its next group (`10 000`) unless a note proves them
 * its reference (`2015¹⁰⁰`), so they count the way an index does.
 */
const noteReferencesOf = (
  line: ExtractedLine,
): { text: string; mark: LineMark; plain: boolean }[] =>
  line.marks === undefined
    ? []
    : line.marks.flatMap((mark) => {
        if (mark.type === "on-line" && mark.raised !== true) {
          return [];
        }
        const { after, text } = mark;
        let printed = 0;
        let end = 0;
        for (const character of line.text) {
          if (printed >= after) {
            break;
          }
          if (/\S/u.test(character)) {
            printed += 1;
          }
          end += character.length;
        }
        const before = line.text.slice(0, end);
        return [
          {
            text,
            mark,
            plain:
              mark.type === "superscript" && isPlainPdfNoteReference(before),
          },
        ];
      });

/**
 * A page's footnotes, read off the foot of its text: from the first line
 * that opens a note with a number some superscript above it on the page
 * refers to, where that line and every line below it are set smaller than
 * the body. A note's number has to exceed every note's before it, since a
 * decision numbers its notes through. Requiring the reference, its number
 * and the foot of the page together is what keeps a table set in small type,
 * its rows numbered, in the body, also where an exponent above it (`m²`)
 * prints a row's number.
 *
 * A reference that could as well be an exponent or an index (`m²`, `10⁶`,
 * `art. 25¹¹`) counts only for the very next note's number, and only where
 * something besides the number shows a note: another note opened above it on
 * the page, or its number set in the size the notes before it were. Neither
 * kind of reference makes a row of a numbered table a note: a line whose
 * number continues a column of numbered lines above it at the foot, none of
 * them a note, is the next row, however its number matches.
 *
 * A page whose foot opens no such note keeps every line, and so do lines set
 * small above the first note (an evidence citation, or a note carried over
 * from the page before): left in the body they interrupt a paragraph, where
 * a guess would file text under the wrong note.
 */
type PageNotesOptions = {
  lines: readonly ExtractedLine[];
  bodySize: number;
  before: NotesRead;
  pageNumber: number;
};

const pageNotesOf = ({
  lines,
  bodySize,
  before,
  pageNumber,
}: PageNotesOptions): PageNotes => {
  let start = lines.length;
  while (
    start > 0 &&
    (printedSpansOf(lines[start - 1] ?? { spans: [], text: "", x: 0 }).every(
      ({ fontSize }) => fontSize < bodySize * NOTE_TYPE_RATIO,
    ) ||
      isPageNumber(lines[start - 1]?.text ?? "", pageNumber))
  ) {
    start -= 1;
  }
  const references = lines.slice(0, start).flatMap(noteReferencesOf);
  let last = before.label;
  let openedOnPage = false;
  const referencedOpening = (line: ExtractedLine) => {
    const opening = noteOpeningOf(line, bodySize);
    if (opening === undefined) {
      return undefined;
    }
    const label = parseIntegerToken(opening.label, {
      sign: "unsigned",
      max: 999,
    }).unwrap(
      "A footnote label is an unsigned integer of at most three digits",
    );
    const referred = references.filter(({ text }) => text === opening.label);
    if (label <= last || referred.length === 0) {
      return undefined;
    }
    const setAsNotes =
      openedOnPage ||
      (before.labelSize !== undefined &&
        opening.labelSize !== undefined &&
        Math.abs(opening.labelSize - before.labelSize) <= SAME_NOTE_TYPE_PT);
    const qualified = referred.filter(
      ({ plain }) => plain || (label === last + 1 && setAsNotes),
    );
    return qualified.length === 0
      ? undefined
      : { ...opening, references: qualified };
  };
  // Lines above the first note open none, so any numbered one in the same
  // column is a row the candidate continues.
  const continuesNumberedColumn = (line: ExtractedLine, index: number) =>
    lines
      .slice(start, index)
      .some(
        (above) =>
          Math.abs(above.x - line.x) <= SAME_PLACE_PT &&
          noteOpeningOf(above, bodySize) !== undefined,
      );
  const first = lines.findIndex(
    (line, index) =>
      index >= start &&
      referencedOpening(line) !== undefined &&
      !continuesNumberedColumn(line, index),
  );
  if (first === -1) {
    return { body: lines, notes: [], noteLines: [], read: before };
  }
  const notes: (NoteOpening & { lines: ExtractedLine[] })[] = [];
  const noteLines: ExtractedLine[] = [];
  const detached: ExtractedLine[] = [];
  const pageBodyHeight = bodyFontSizeOf(lines.slice(0, start));
  let previous: { type: "label" | "text"; line: ExtractedLine } | undefined;
  let pitches: number[] = [];
  let labelSize = before.labelSize;
  const referenceTargets = new Map<LineMark, PdfFootnoteReference>();
  for (const line of lines.slice(first)) {
    const opening = referencedOpening(line);
    if (opening !== undefined) {
      last = parseIntegerToken(opening.label, {
        sign: "unsigned",
        max: 999,
      }).unwrap(
        "A footnote label is an unsigned integer of at most three digits",
      );
      openedOnPage = true;
      labelSize = opening.labelSize ?? labelSize;
      previous = {
        type: opening.runs.some(({ text }) => text.trim().length > 0)
          ? "text"
          : "label",
        line,
      };
      pitches = [];
      noteLines.push(line);
      for (const { mark } of opening.references) {
        referenceTargets.set(mark, footnoteReferenceOf(opening.label));
      }
      notes.push({ ...opening, lines: [] });
    } else if (line.text.length > 0) {
      const gap =
        previous === undefined
          ? undefined
          : (previous.line.y ?? panic("A note region must have a position")) -
            (line.y ?? panic("A note line must have a position"));
      if (
        gap === undefined ||
        gap >
          NOTE_REGION_GAP_FACTOR * (medianNotePitch(pitches) ?? pageBodyHeight)
      ) {
        detached.push(line);
        previous = undefined;
        continue;
      }
      if (gap > 0 && previous?.type === "text") {
        pitches.push(gap);
      }
      previous = { type: "text", line };
      noteLines.push(line);
      (
        notes.at(-1) ?? panic("An attached line must have an open note")
      ).lines.push(line);
    }
  }
  const body = lines.slice(0, first).map((line) =>
    line.marks === undefined
      ? line
      : {
          ...line,
          marks: line.marks.map((mark) => {
            const target = referenceTargets.get(mark);
            if (target === undefined) {
              return mark;
            }
            // A number's raised next group its note refers to is the
            // note's reference, set raised after the number.
            return {
              type: "superscript" as const,
              after: mark.after,
              text: mark.text,
              footnoteReference: target,
            };
          }),
        },
  );
  return {
    body: [...body, ...detached],
    notes,
    noteLines,
    read: { label: last, labelSize },
  };
};

/** What the notes read before a page state about the next one. */
type NotesRead = {
  /** The number of the last note read. */
  readonly label: number;
  /** The size the last note whose number is a span of its own set it in. */
  readonly labelSize?: number | undefined;
};

/**
 * How far apart two notes' numbers may be set and still be in the notes'
 * size: a decision sets some notes half a point apart (6pt and 6.5pt).
 */
const SAME_NOTE_TYPE_PT = 0.5;

/**
 * Lines of set pages, their furniture already dropped, read as the body and,
 * where asked for, the footnotes printed at each page's foot.
 *
 * - superscripts are set back into the line they are printed over;
 * - empty lines at a page's edges, and empty lines set in small type, end no
 *   paragraph: the first set off a header or footer, the second are spacing
 *   marks left inside running text;
 * - an indented block keeps its lines in one paragraph: a line continues the
 *   one above it when that line ran out of room for this line's first word
 *   and this line sits no deeper than it;
 * - where the reading asks, a line set further below the one above than the
 *   document's lines usually are opens a paragraph, and each footnote becomes
 *   a paragraph of its own, labelled with its number and kept out of the
 *   body, so a note printed at a page's foot never interrupts a paragraph
 *   that runs on to the next page.
 */
type ReadSetPagesOptions = {
  textPages: readonly Pick<PdfTextPage, "lines">[];
  pages: readonly (readonly PdfTextLine[])[];
  paragraphStart: PdfParagraphStart;
  reading: SetPageReading;
};

const readSetPages = ({
  textPages,
  pages,
  paragraphStart,
  reading,
}: ReadSetPagesOptions): PdfBodyAndNotes => {
  const bodySize = bodyFontSizeOf(textPages.flatMap(({ lines }) => lines));
  const notes: PdfLine[] = [];
  let read: NotesRead = { label: 0 };

  const bodyPages = pages.map((pageLines, pageIndex) => {
    const lifted = liftSuperscripts(
      pageLines,
      bodySize,
      reading.inlineMarks,
    ).map((line) =>
      reading.printedIndent && line.printedX !== undefined
        ? { ...line, x: line.printedX }
        : line,
    );
    let lines: readonly ExtractedLine[] = lifted;
    if (reading.separateNotes) {
      const page = pageNotesOf({
        lines: lifted,
        bodySize,
        before: read,
        pageNumber: pageIndex + 1,
      });
      lines = page.body;
      read = page.read;
      for (const note of page.notes) {
        const footnote = footnoteReferenceOf(note.label);
        notes.push({ type: "text", runs: note.runs, indented: true, footnote });
        for (const line of note.lines) {
          notes.push({
            type: "text",
            runs: runsOfLine(line),
            indented: false,
            footnote,
          });
        }
      }
    }
    const start = lines.findIndex(({ text }) => text.length > 0);
    const end = lines.findLastIndex(({ text }) => text.length > 0);
    return start === -1
      ? []
      : lines
          .slice(start, end + 1)
          .filter(
            ({ spans, text }) =>
              text.length > 0 ||
              !spans.every(
                ({ fontSize }) => fontSize <= bodySize * SMALL_TYPE_RATIO,
              ),
          );
  });
  const rightEdge = rightEdgeOf(bodyPages.flat());
  const linePitch = reading.paragraphSpacing
    ? linePitchOf(bodyPages)
    : undefined;
  const body = bodyPages.flatMap((lines, pageIndex) =>
    readPage(
      lines,
      paragraphStart,
      undefined,
      rightEdge === undefined
        ? undefined
        : {
            rightEdge,
            carried:
              pageIndex === 0 ? undefined : bodyPages[pageIndex - 1]?.at(-1),
            linePitch,
            markers: reading.markers,
          },
    ),
  );
  return { body, notes };
};

/**
 * The body and the footnotes of a decision an authority sets on letterhead:
 * a footer or letterhead repeated on every page, and the page's own number,
 * are dropped (`withoutRepeatedFurniture`); the rest is read as
 * `readSetPages` describes. Each note's first line is marked indented, so
 * `assemblePdfParagraphs` reads every note as a paragraph of its own.
 */
const bodyAndNotesOf = (
  textPages: PdfTextPage[],
  paragraphStart: PdfParagraphStart,
): PdfBodyAndNotes =>
  readSetPages({
    textPages,
    pages: withoutRepeatedFurniture(
      textPages,
      bodyFontSizeOf(textPages.flatMap(({ lines }) => lines)),
    ),
    paragraphStart,
    reading: LETTERHEAD_READING,
  });

export const extractPdfBodyAndNotes = async (
  pdfBytes: Uint8Array,
  paragraphStart: PdfParagraphStart,
) => bodyAndNotesOf(await readPdfTextPages(pdfBytes), paragraphStart);

// parser-output-unchanged: All readers use the original body and footnote logic. Only ISIR opts into the existing portfolio exclusion.
export const extractStandalonePdfBodyAndNotes = async (
  pdfBytes: Uint8Array,
  paragraphStart: PdfParagraphStart,
) => {
  const pages = await readStandalonePdfTextPages(pdfBytes);
  return pages === null ? null : bodyAndNotesOf(pages, paragraphStart);
};

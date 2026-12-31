// parser-output-unchanged: Recorded PDF readers retain the same text and ranges after distinguishing positioned word gaps.
import { panic, Result, TaggedError } from "better-result";
// parser-output-unchanged: a failed engine load states a typed error; every file that is read gives the same text.
// parser-output-unchanged: span bounds read in a loop (from Infinity and -Infinity) instead of spread Math.min/max arguments; same values.
/** Shared court text layer. Preserve the font, position and baseline of
 * each printed character for the paragraph and footnote readers. */
import { setImmediate } from "node:timers/promises";

import { reportCourtPdf } from "@stll/case-law-parsers/court-pdf-report";
import type { CourtPdfPageReport } from "@stll/case-law-parsers/court-pdf-report";
import type { Inline } from "@stll/legal-ast/document-ast";
import { initSync, PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import { LETTER_ON_PAGE, lettersOnPage } from "@stll/pdf-engine/letters-shown";
import { sha256Hex } from "@stll/sha256/bun";
import { collapsePrintedSpacing } from "@stll/text-normalize";

type Box = { x: number; y: number; width: number; height: number };
type PdfTextChar = {
  char: string;
  bbox: Box;
  fontSize: number;
  fontName: string;
  baseline: number;
  sequenceIndex?: number;
};
type PdfTextSpan = PdfSpan & { bbox: Box; chars: PdfTextChar[] };
export type PdfTextLine = {
  text: string;
  bbox: Box;
  baseline: number;
  spans: PdfTextSpan[];
};
export type PdfTextPage = {
  width: number;
  height: number;
  text: string;
  lines: PdfTextLine[];
};

/**
 * Letters set this far apart, as a share of the font size, are letter-spaced
 * (tracked); text set solid keeps its letters within a few hundredths.
 */
const TRACKED_GAP_EM = 0.1;
/** How much wider than the tracking a gap must be to part two words. */
const WORD_GAP_EM = 0.05;

const isBlank = (char: PdfTextChar) => char.char.trim() === "";
const LETTER = /^\p{L}\p{M}*$/u;

/** The ink gap from one glyph to the next, in reading order. */
const gapBetween = (left: PdfTextChar, right: PdfTextChar) =>
  right.bbox.x - (left.bbox.x + left.bbox.width);

/**
 * The blank glyphs a line's geometry does not support, by identity.
 *
 * Some producers set letter-spaced type with a space glyph after some letters
 * (the ones drawn from a second font, such as accented ones), at a position
 * inside or right after that letter, while the page shows every letter the
 * same distance apart. Ordered by position, those spaces stand where the page
 * prints no word gap, and two of them read as a wide gap that parts a word
 * (`Odů  vodně  ní`). A blank between two letters is therefore read from the
 * page: when the ink gap it sits in is no wider than the tracking of the
 * letters on both sides of it, it separates no words, and it takes the
 * separator those letters have (none, or the one space inserted for a wide
 * tracking). A real word gap is a space wider than the tracking, so words
 * stay apart.
 */
const untrackedBlanks = (chars: readonly PdfTextChar[]) => {
  const dropped = new Set<PdfTextChar>();
  // Each letter with the blanks that follow it up to the next letter.
  const ink = chars.flatMap((char, index) =>
    isBlank(char) ? [] : [{ char, index }],
  );
  const blanksAfter = (at: number) => {
    const here = ink[at];
    const next = ink[at + 1];
    return here === undefined || next === undefined
      ? []
      : chars.slice(here.index + 1, next.index);
  };
  for (let at = 1; at + 2 < ink.length; at += 1) {
    const [before, left, right, after] = ink.slice(at - 1, at + 3);
    const blanks = blanksAfter(at);
    if (
      before === undefined ||
      left === undefined ||
      right === undefined ||
      after === undefined ||
      blanks.length === 0
    ) {
      continue;
    }
    const em = (left.char.fontSize + right.char.fontSize) / 2;
    const leftTracking = gapBetween(before.char, left.char);
    const rightTracking = gapBetween(right.char, after.char);
    const blanksBefore = blanksAfter(at - 1).length;
    const blanksBeyond = blanksAfter(at + 1).length;
    // Letter-spaced type tracks every letter alike: the letters on both sides
    // are tracked the same, with the same separator (none, or a single
    // space), and the gap in question is no wider than that tracking.
    const tracked =
      em > 0 &&
      [before, left, right, after].every(
        ({ char }) => LETTER.test(char.char) && char.bbox.width > 0,
      ) &&
      blanksBefore === blanksBeyond &&
      blanksBefore <= 1 &&
      Math.min(leftTracking, rightTracking) >= TRACKED_GAP_EM * em &&
      Math.abs(leftTracking - rightTracking) <= WORD_GAP_EM * em;
    const gap = gapBetween(left.char, right.char);
    const kept = blanksBefore;
    // The evidence that these blanks are no gap: one is drawn over the
    // letter before it rather than after it.
    const inkEnd = left.char.bbox.x + left.char.bbox.width;
    const isMisplaced = ({ bbox }: PdfTextChar) =>
      bbox.x < inkEnd - WORD_GAP_EM * em;
    if (
      tracked &&
      blanks.some(isMisplaced) &&
      gap <= Math.min(leftTracking, rightTracking) + WORD_GAP_EM * em
    ) {
      // The separator kept is one drawn in the gap, not over the letter.
      const byPlace = [
        ...blanks.filter((blank) => !isMisplaced(blank)),
        ...blanks.filter(isMisplaced),
      ];
      for (const blank of byPlace.slice(kept)) {
        dropped.add(blank);
      }
    }
  }
  return dropped;
};

const withoutChars = (
  span: PdfTextSpan,
  dropped: ReadonlySet<PdfTextChar>,
): PdfTextSpan | undefined => {
  const chars = span.chars.filter((char) => !dropped.has(char));
  if (chars.length === span.chars.length) {
    return span;
  }
  const first = chars[0];
  if (first === undefined) {
    return undefined;
  }
  let x = Infinity;
  let right = -Infinity;
  for (const char of chars) {
    x = Math.min(x, char.bbox.x);
    right = Math.max(right, char.bbox.x + char.bbox.width);
  }
  return {
    ...span,
    text: chars.map((char) => char.char).join(""),
    bbox: { ...span.bbox, x, width: right - x },
    chars,
  };
};

/** One text-layer line with its letter-spaced runs read by glyph position. */
export const readTrackedLine = (line: PdfTextLine): PdfTextLine => {
  const dropped = untrackedBlanks(line.spans.flatMap((span) => span.chars));
  if (dropped.size === 0) {
    return line;
  }
  const spans = line.spans.flatMap((span) => withoutChars(span, dropped) ?? []);
  return { ...line, spans, text: spans.map((span) => span.text).join("") };
};

const extend = (target: Box, box: Box) => {
  const right = Math.max(target.x + target.width, box.x + box.width);
  const top = Math.max(target.y + target.height, box.y + box.height);
  target.x = Math.min(target.x, box.x);
  target.y = Math.min(target.y, box.y);
  target.width = right - target.x;
  target.height = top - target.y;
};

const printedLine = (row: PdfTextChar[]): PdfTextLine => {
  // Overprinted runs can share a baseline and even a start point. Order
  // whole runs so their letters never interleave.
  row.sort((a, b) => (a.sequenceIndex ?? 0) - (b.sequenceIndex ?? 0));
  const runs: PdfTextChar[][] = [];
  for (const glyph of row) {
    const run = runs.at(-1);
    const previous = run?.at(-1);
    if (run && previous && glyph.bbox.x >= previous.bbox.x) {
      run.push(glyph);
    } else {
      runs.push([glyph]);
    }
  }
  const ordered = runs
    .toSorted((a, b) => (a[0]?.bbox.x ?? 0) - (b[0]?.bbox.x ?? 0))
    .flat();
  const first = ordered[0] ?? panic("A printed row has at least one glyph");
  const line: PdfTextLine = {
    text: "",
    baseline: first.baseline,
    bbox: { ...first.bbox },
    spans: [],
  };
  for (const glyph of ordered) {
    const { bbox, fontName, fontSize } = glyph;
    let span = line.spans.at(-1);
    const previous = span?.chars.at(-1);
    if (span && previous && !isBlank(previous) && !isBlank(glyph)) {
      const gap = gapBetween(previous, glyph);
      if (gap > 0.3 * previous.fontSize) {
        const { x, width } = previous.bbox;
        const count =
          gap > previous.fontSize &&
          LETTER.test(previous.char) &&
          LETTER.test(glyph.char)
            ? 2
            : 1;
        for (let i = 0; i < count; i++) {
          span.chars.push({
            char: " ",
            fontName: previous.fontName,
            fontSize: previous.fontSize,
            baseline: previous.baseline,
            bbox: {
              ...previous.bbox,
              x: x + width + (i * gap) / count,
              width: gap / count,
            },
          });
          span.text += " ";
          line.text += " ";
        }
      }
    }
    if (!span || span.fontName !== fontName || span.fontSize !== fontSize) {
      span = { text: "", bbox: { ...bbox }, fontName, fontSize, chars: [] };
      line.spans.push(span);
    }
    span.chars.push(glyph);
    span.text += glyph.char;
    line.text += glyph.char;
    extend(span.bbox, bbox);
    extend(line.bbox, bbox);
  }
  return readTrackedLine(line);
};

type ReadPageResult = {
  page: PdfTextPage;
  report: CourtPdfPageReport;
  work: number;
};

type ReadPageOptions = { pdf: PdfDocument; index: number; mostWork: number };

/** One page, or null where it needs more than the work left. */
const readPage = ({
  pdf,
  index,
  mostWork,
}: ReadPageOptions): ReadPageResult | null => {
  using page = pdf.styledPage(index);
  const { fonts, glyphs } = page;
  const shown = lettersOnPage({ pdf, index, page, mostWork });
  if (shown.status === "overWork") {
    return null;
  }
  if (shown.status === "tooComplex") {
    // Not drawn, so none of its letters is settled and the file is refused.
    const unsure = Math.max(1, page.text.length);
    return {
      page: {
        width: pdf.width(index),
        height: pdf.height(index),
        lines: [],
        text: "",
      },
      report: { page: index + 1, absent: 0, unsure },
      work: 0,
    };
  }
  const { letters, absent, unsure, work } = shown;
  const chars: PdfTextChar[] = [];
  let at = 0;
  for (const char of page.text) {
    const [style = -1, fontSize = 0, x = 0, y = 0, width = 0, height = 0] =
      glyphs.subarray(at, at + 6);
    at += 6;
    if (letters[at / 6 - 1] !== LETTER_ON_PAGE.SHOWN) {
      continue;
    }
    // Darkline's horizontal quad runs from -220 to 880 font units.
    // Stabilize the inclusive two-point cutoff across f32 quad rounding.
    const baseline = Math.round((y + height / 5) * 1000) / 1000;
    chars.push({
      char,
      bbox: { x, y, width, height },
      baseline,
      fontName: fonts[style] ?? "",
      fontSize,
      sequenceIndex: chars.length,
    });
  }
  // The footnote reader treats a baseline raised by more than two points
  // as its own line. Keep label/value pairs on the same baseline together.
  chars.sort((a, b) => b.baseline - a.baseline);
  const rows: PdfTextChar[][] = [];
  for (const glyph of chars) {
    const row = rows.at(-1);
    const first = row?.[0];
    if (row && first && first.baseline - glyph.baseline <= 2) {
      row.push(glyph);
    } else {
      rows.push([glyph]);
    }
  }
  const lines = rows.map(printedLine);
  return {
    page: {
      width: pdf.width(index),
      height: pdf.height(index),
      lines,
      text: lines.map((line) => line.text).join("\n"),
    },
    report: { page: index + 1, absent, unsure },
    work,
  };
};

export class UnreadableCourtPdfError extends TaggedError(
  "UnreadableCourtPdfError",
)<{
  message: string;
  cause: unknown;
}> {}

/** The PDF engine did not load: no file was read, so none is at fault. */
export class CourtPdfEngineError extends TaggedError("CourtPdfEngineError")<{
  message: string;
  cause: unknown;
}> {}

/** The refusal inside what a court PDF reader threw, or what it threw. */
const courtPdfFailure = (thrown: unknown): unknown =>
  thrown instanceof Error && thrown.cause instanceof UnreadableCourtPdfError
    ? thrown.cause
    : thrown;

/**
 * Why a file that opened needs a person, or undefined for any other failure: a
 * file that is no PDF holds no text that a reading could cut short.
 */
export const unsettledCourtPdf = (failure: unknown): string | undefined =>
  failure instanceof UnreadableCourtPdfError &&
  (failure.cause === "unsettled_text" || failure.cause === "over_work_limit")
    ? failure.message
    : undefined;

/**
 * One court PDF's outcome: what `read` makes of it, or the refusal that sets
 * this file aside. Anything else thrown would fail every file alike and goes on.
 */
export const courtPdfOutcome = async <T>(
  read: () => Promise<T>,
): Promise<Result<T, UnreadableCourtPdfError>> => {
  const attempted = await Result.tryPromise({
    try: read,
    catch: (cause) => cause,
  });
  if (Result.isOk(attempted)) {
    return Result.ok(attempted.value);
  }
  const failure = courtPdfFailure(attempted.error);
  if (failure instanceof UnreadableCourtPdfError) {
    return Result.err(failure);
  }
  return panic("Reading a court PDF failed", attempted.error);
};

/** A cause chain is read this deep at most: a malformed one may loop. */
const CAUSE_DEPTH = 6;

const engineFailureIn = (thrown: unknown): CourtPdfEngineError | undefined => {
  let current = thrown;
  for (let depth = 0; depth < CAUSE_DEPTH; depth++) {
    if (current instanceof CourtPdfEngineError) {
      return current;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
};

/**
 * One court file's outcome, whatever its format: what `read` makes of it, or
 * why it gave no text, which the source records as that file's own. An engine
 * that did not load goes on: it says nothing about the file, and a decision
 * recorded without a text would say that it does.
 */
export const courtFileOutcome = async <T>(
  read: () => Promise<T>,
): Promise<Result<T, unknown>> => {
  const attempted = await Result.tryPromise({
    try: read,
    catch: (cause) => cause,
  });
  if (Result.isOk(attempted)) {
    return Result.ok(attempted.value);
  }
  const engineFailure = engineFailureIn(attempted.error);
  return engineFailure === undefined
    ? Result.err(courtPdfFailure(attempted.error))
    : panic("The court PDF engine did not load", engineFailure);
};

/** Loads the engine once; a load that failed is tried again at the next file. */
export const courtPdfEngineLoader = (
  readEngine: () => Promise<ArrayBuffer>,
) => {
  let loaded = false;
  return async (): Promise<void> => {
    if (loaded) {
      return;
    }
    const load = await Result.tryPromise({
      try: async () => initSync({ module: await readEngine() }),
      catch: (cause) =>
        new CourtPdfEngineError({
          message: "The court PDF engine did not load",
          cause,
        }),
    });
    load.unwrap("The court PDF engine did not load.");
    loaded = true;
  };
};

/** The one engine every court PDF is opened with; a test makes its load fail. */
export const courtPdfEngine = {
  load: courtPdfEngineLoader(
    async () => await Bun.file(enginePath).arrayBuffer(),
  ),
};

const openCourtPdf = async (pdfBytes: Uint8Array) => {
  await courtPdfEngine.load();
  return Result.try({
    try: () => new PdfDocument(pdfBytes),
    catch: (cause) =>
      cause === "invalid_pdf" || cause === "truncated" || cause === "encrypted"
        ? new UnreadableCourtPdfError({
            message: "Cannot open court PDF",
            cause,
          })
        : cause,
  }).unwrap("The court PDF could not be opened.");
};

/**
 * The most work one file may take, in pixels drawn and judged: about three
 * hundred printed pages. Counted in pixels and never in time, so a file has the
 * same outcome on every machine; it keeps one file well inside a replay tick.
 */
const FILE_WORK = 1_500_000_000;
/** What a page takes at least, so that a file of empty pages ends too. */
const LEAST_PAGE_WORK = 1_000_000;

/**
 * The pages' text, or `UnreadableCourtPdfError` when a page's drawing does not
 * settle what its text is: such a file waits for a person instead of being
 * stored a few words short. A file that takes more work than one may is set
 * aside the same way, at the page where it runs out.
 */
const textPagesOf = async (pdf: PdfDocument, pdfBytes: Uint8Array) => {
  const read: ReadPageResult[] = [];
  let left = FILE_WORK;
  for (let index = 0; index < pdf.pageCount && left > 0; index += 1) {
    // Drawing a page holds the thread. Timers, lease renewals and shutdown
    // signals get their turn before each one.
    await setImmediate();
    const page = readPage({ pdf, index, mostWork: left });
    if (page === null) {
      break;
    }
    read.push(page);
    left -= Math.max(LEAST_PAGE_WORK, page.work);
  }
  const pages = read.flatMap(({ report }) =>
    report.absent + report.unsure > 0 ? [report] : [],
  );
  if (pages.length > 0) {
    reportCourtPdf({ file: sha256Hex(pdfBytes), pages });
  }
  const unsettled = pages.filter(({ unsure }) => unsure > 0);
  if (read.length < pdf.pageCount) {
    return Result.err(
      new UnreadableCourtPdfError({
        message: `The file is too large to read whole: ${read.length} of ${pdf.pageCount} pages read`,
        cause: "over_work_limit",
      }),
    ).unwrap("The court PDF needs a person to look at it.");
  }
  const text: Result<PdfTextPage[], UnreadableCourtPdfError> =
    unsettled.length > 0
      ? Result.err(
          new UnreadableCourtPdfError({
            message: `The drawing does not settle the text of page ${unsettled
              .map(({ page, unsure }) => `${page} (${unsure} letters)`)
              .join(", ")}`,
            cause: "unsettled_text",
          }),
        )
      : Result.ok(read.map(({ page }) => page));
  return text.unwrap("The court PDF needs a person to look at it.");
};

export const readPdfTextPages = async (pdfBytes: Uint8Array) => {
  using pdf = await openCourtPdf(pdfBytes);
  return await textPagesOf(pdf, pdfBytes);
};

export const readStandalonePdfTextPages = async (pdfBytes: Uint8Array) => {
  using pdf = await openCourtPdf(pdfBytes);
  return pdf.hasEmbeddedFiles ? null : await textPagesOf(pdf, pdfBytes);
};

// ── Types ────────────────────────────────────────────────

export type PdfSpan = {
  text: string;
  bbox: { x: number; width: number };
  fontSize: number;
  fontName: string;
};

type BoldRange = {
  start: number;
  end: number;
  bold: boolean;
};

type FontStyleRange = BoldRange & {
  italic: boolean;
};

// ── Text normalization ───────────────────────────────────

/**
 * Symbol and Wingdings Private-Use Area bullet codepoints emitted by PDF
 * fonts that map legacy symbol encodings into U+F000..U+F0FF.
 */
const PUA_BULLET_MAP: Record<string, string> = {
  "\uF02D": "–",
  "\uF076": "❖",
  "\uF0A7": "▪",
  "\uF0A8": "▫",
  "\uF0B7": "•",
  "\uF0FC": "✓",
};
const PUA_BULLET_RE = /[\uF02D\uF076\uF0A7\uF0A8\uF0B7\uF0FC]/gu;

/** A no-break space occupies one position, like a tracking space. Keep
 * the offsets used to match font spans until we have read the whole line. */
export const printedSpanText = (text: string): string =>
  text
    .replaceAll("\u00a0", " ")
    .replace(PUA_BULLET_RE, (ch) => PUA_BULLET_MAP[ch] ?? ch)
    .trim();

export const normalizeSpanText = (text: string): string =>
  collapsePrintedSpacing(printedSpanText(text));

// ── Bold detection ───────────────────────────────────────

export const isBoldFont = (fontName: string): boolean =>
  /bold/iu.test(fontName);

/**
 * Map font emphasis from individual spans onto a line's text.
 *
 * The reader assembles `line.text` from spans with proper
 * word joining. We walk spans in order and track character
 * offsets by finding each span's text within the remaining
 * line text. This avoids reconstructing text from spans
 * (which breaks words split across multiple spans, e.g.,
 * "N" + "apadnuté" → "Napadnuté").
 *
 * Returns an array of ranges, each with start/end offsets
 * and font-style flags. Consecutive ranges of the same style are merged.
 */
export const buildFontStyleRanges = (
  spans: readonly PdfSpan[],
  lineText: string,
): FontStyleRange[] => {
  const ranges: FontStyleRange[] = [];
  let offset = 0;

  for (const span of spans) {
    const text = span.text.replace(/\u00A0/gu, " ");
    if (!text.trim()) {
      continue;
    }

    const bold = isBoldFont(span.fontName);
    const italic = /italic|oblique/iu.test(span.fontName);

    // parser-output-unchanged: token scan matches identical span ranges without per-span RegExp compilation
    // Find this span's tokens in the remaining line text with any whitespace
    // separating adjacent tokens, without compiling a RegExp per span.
    const tokens = text.trim().split(/\s+/u);
    const firstToken = tokens.at(0);
    if (firstToken === undefined) {
      continue;
    }
    let start = -1;
    let end = -1;
    let searchFrom = offset;
    while (searchFrom <= lineText.length) {
      const candidateStart = lineText.indexOf(firstToken, searchFrom);
      if (candidateStart === -1) {
        break;
      }
      let cursor = candidateStart + firstToken.length;
      let matched = true;
      for (let i = 1; i < tokens.length; i += 1) {
        const token = tokens[i] ?? "";
        const wsStart = cursor;
        while (cursor < lineText.length && /\s/u.test(lineText[cursor] ?? "")) {
          cursor += 1;
        }
        if (cursor === wsStart || !lineText.startsWith(token, cursor)) {
          matched = false;
          break;
        }
        cursor += token.length;
      }
      if (matched) {
        start = candidateStart;
        end = cursor;
        break;
      }
      searchFrom = candidateStart + 1;
    }
    if (start === -1) {
      continue;
    }
    if (ranges.length === 0 && start > 0) {
      ranges.push({ start: 0, end: start, bold: false, italic: false });
    }

    // Merge only when both styles agree.
    const last = ranges.at(-1);
    if (last?.bold === bold && last.italic === italic) {
      last.end = end;
    } else {
      // Fill gaps with the preceding span's style.
      if (last && last.end < start) {
        last.end = start;
      }
      ranges.push({ start, end, bold, italic });
    }

    offset = end;
  }

  // Extend last range to end of line
  if (ranges.length > 0) {
    const lastRange = ranges.at(-1);
    if (lastRange) {
      lastRange.end = lineText.length;
    }
  } else if (lineText.trim()) {
    ranges.push({
      start: 0,
      end: lineText.length,
      bold: false,
      italic: false,
    });
  }

  return ranges;
};

/** Bold-only readers keep one range across an italic-only style change. */
export const buildBoldRanges = (
  spans: PdfSpan[],
  lineText: string,
): BoldRange[] => {
  const ranges: BoldRange[] = [];
  for (const { start, end, bold } of buildFontStyleRanges(spans, lineText)) {
    const previous = ranges.at(-1);
    if (previous?.bold === bold) {
      previous.end = end;
    } else {
      ranges.push({ start, end, bold });
    }
  }
  return ranges;
};

// ── Inline builders ──────────────────────────────────────

/** A text segment with optional bold and anonymization. */
export type PdfSegment = {
  text: string;
  bold?: true;
  anonymized?: true;
};

/**
 * Build inline AST nodes from segments.
 *
 * Each segment carries its own bold flag (from per-span
 * detection). Consecutive non-bold text segments merge
 * into one inline to reduce fragment count.
 */
export const segmentsToInlines = (
  segments: readonly PdfSegment[],
): Inline[] => {
  const inlines: Inline[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) {
      continue;
    }
    const prefix = i > 0 ? " " : "";

    if (seg.anonymized) {
      if (prefix && inlines.length > 0) {
        const last = inlines.at(-1);
        if (last?.type === "text" && !last.anonymized) {
          last.text += prefix;
        } else {
          inlines.push({ type: "text", text: prefix });
        }
      }
      inlines.push({
        type: "text",
        text: seg.text,
        anonymized: true,
      });
    } else if (seg.bold) {
      inlines.push({
        type: "bold",
        children: [{ type: "text", text: prefix + seg.text }],
      });
    } else {
      const last = inlines.at(-1);
      if (last?.type === "text" && !last.anonymized) {
        last.text += prefix + seg.text;
      } else {
        inlines.push({
          type: "text",
          text: prefix + seg.text,
        });
      }
    }
  }
  return inlines;
};

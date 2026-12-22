import { maxOf, minOf, pushEach } from "@stll/collections";
/**
 * A PDF page's text lines in reading order.
 *
 * LibPDF's `PDFPage.extractText()` groups glyphs into lines by baseline
 * across the whole page width, so on a page set in columns every line joins
 * the words of each column at that height. This pass cuts LibPDF's lines at
 * column gutters and reads each column on its own. A gutter is an empty band
 * just left of where a column's lines start, which a run of consecutive lines
 * leaves empty while text sits on both sides of it. Everything outside such a
 * run (a title across the columns, running headers and footers, a table, a
 * page set in one column) keeps LibPDF's lines, so a page without columns
 * reads exactly as LibPDF reads it. Text set at an angle (a watermark, a
 * note up the margin) takes no part in finding columns; on a page in
 * columns it follows the rest of the page.
 *
 * Every measure is in ems of the page's typical font size, so a layout reads
 * the same at any scale.
 */

/** Persist this with UTF-16 ranges. Unversioned rows can also name the
 * historical baseline order. Search text is never an anchor coordinate. */
export const PDF_OFFSET_VERSION = "libpdf-reading-utf16-v1";
/** Darkline searchPage lines, separated by one newline, in UTF-16 units. */
export const DARKLINE_OFFSET_VERSION = "darkline-utf16-v2";
export type PdfOffsetVersion =
  typeof PDF_OFFSET_VERSION | typeof DARKLINE_OFFSET_VERSION;

/** A glyph's box in PDF user space: origin bottom left, in points. */
export type PdfTextBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** One character as LibPDF extracts it: its box, baseline and size, in user
 *  space. */
export type ExtractedPdfChar = {
  char: string;
  bbox: PdfTextBox;
  baseline: number;
  fontSize: number;
  /** Its place in the order the page draws its glyphs, where LibPDF knows
   *  it. */
  sequenceIndex?: number;
};

/**
 * The shape of LibPDF's `PDFPage.extractText()` this module reads: lines top
 * to bottom, each in reading order (by position, or as drawn for a line set
 * right to left). Written out structurally so the contract does not depend on
 * the PDF library.
 */
export type ExtractedPdfPageText = {
  lines: readonly {
    spans: readonly {
      chars: readonly ExtractedPdfChar[];
    }[];
  }[];
};

export type PdfPageLine = readonly ExtractedPdfChar[];

/** How a page's lines were ordered. */
export const PDF_PAGE_LINE_ORDER = {
  /** LibPDF's own lines: the page has no columns. */
  extracted: "extracted",
  /** Columns cut out of LibPDF's lines and read one after another. */
  columns: "columns",
} as const;
type PdfPageLineOrder =
  (typeof PDF_PAGE_LINE_ORDER)[keyof typeof PDF_PAGE_LINE_ORDER];

export type PdfPageLines = {
  order: PdfPageLineOrder;
  lines: readonly PdfPageLine[];
};

/** A gap wider than a stretched word space, where a line may cross a gutter:
 *  the line is cut there into segments. */
const SEGMENT_GAP_EM = 0.5;
/** Left edges this close start the same column; a column's line may start
 *  this far left of it (hanging punctuation, italic overhang). */
const COLUMN_EDGE_EM = 0.3;
/** The band left of a column's start that its gutter keeps empty. */
const GUTTER_EM = 0.9;
/** Fewer lines on either side are a label or a signature, not a column. */
const MIN_COLUMN_LINES = 3;
/** Narrower text is a table cell, a margin number or a list label. */
const MIN_COLUMN_WIDTH_EM = 12;
/** A prose column's lines are one stretch of words each; a table row's
 *  cells on one side of a gutter are several. */
const CONTINUOUS_LINE_SHARE = 0.7;
/** Baselines this close are one row: a table's cells, or columns set on a
 *  common grid. */
const SAME_BASELINE_EM = 0.1;
/**
 * When most lines of the side with fewer lines share a baseline with the
 * other side, the sides are row-aligned, as a table's cells are. Aligned
 * sides are columns only when both read as prose: most lines fill the
 * column. Columns whose baselines drift apart never form table rows.
 */
const ALIGNED_ROW_SHARE = 0.5;
const FILLED_LINE_RATIO = 0.75;
const FILLED_LINE_SHARE = 0.6;
/**
 * Columns stand side by side: nearly every line of the side spanning less
 * height has a line of the other side within this distance of its baseline,
 * about one line apart at most even when the columns' baselines drift. The
 * other side may run on below or above it (a column ending early). Blocks
 * stacked one above the other (short lines, then indented ones) leave every
 * line but those where they meet without a neighbour.
 */
const BESIDE_EM = 1.5;
const BESIDE_LINE_SHARE = 0.9;
/** A vertical gap this tall ends a run of columns (a header above them, a
 *  figure across the page). */
const BLOCK_GAP_EM = 2.5;
/** Gutters tried per region: beside its most shared line edges. */
const MAX_GUTTER_CANDIDATES = 8;
/** Columns split inside columns at most this deep. */
const MAX_SPLIT_DEPTH = 4;

/**
 * Whether a glyph's box stands upright on its baseline: rising at least
 * this far above it. `baseline` is a y coordinate, so text turned 180° or
 * clockwise sits at or below it.
 */
const UPRIGHT_MIN_RISE_EM = 0.3;
export const isUprightGlyph = ({
  bbox,
  baseline,
  fontSize,
}: ExtractedPdfChar): boolean =>
  bbox.y + bbox.height - baseline >= UPRIGHT_MIN_RISE_EM * fontSize;

/** Combining marks and spacing accents sit over other glyphs (as LibPDF
 *  treats them). */
const OVERLAY_CHARS = /^[\p{Mn}\p{Mc}\p{Me}\p{Sk}]+$/u;
/** Most glyphs are one ASCII unit, read without a regular expression. */
const ASCII_LIMIT = 0x80;
const ASCII_GRAVE = 0x60;
const ASCII_CIRCUMFLEX = 0x5e;
const ASCII_SPACE = 0x20;
const ASCII_TAB = 0x09;
const ASCII_CARRIAGE_RETURN = 0x0d;

const GLYPH_KIND = {
  ink: "ink",
  space: "space",
  /** Drawn over another glyph: neither ink of its own nor a gap. */
  overlay: "overlay",
} as const;
type GlyphKind = (typeof GLYPH_KIND)[keyof typeof GLYPH_KIND];

const kindOf = ({ char }: ExtractedPdfChar): GlyphKind => {
  const code = char.codePointAt(0);
  if (char.length === 1 && code !== undefined && code < ASCII_LIMIT) {
    if (
      code === ASCII_SPACE ||
      (code >= ASCII_TAB && code <= ASCII_CARRIAGE_RETURN)
    ) {
      return GLYPH_KIND.space;
    }
    return code === ASCII_GRAVE || code === ASCII_CIRCUMFLEX
      ? GLYPH_KIND.overlay
      : GLYPH_KIND.ink;
  }
  if (char.trim() === "") {
    return GLYPH_KIND.space;
  }
  return OVERLAY_CHARS.test(char) ? GLYPH_KIND.overlay : GLYPH_KIND.ink;
};

type SegmentInk = {
  left: number;
  right: number;
  /** Ink-weighted, so the mean over segments is the mean over glyphs. */
  baselineSum: number;
  fontSizeSum: number;
  largestFontSize: number;
  inkCount: number;
  /** Consecutive ink glyphs that step left, or right: the line's direction. */
  leftward: number;
  rightward: number;
};

/** A stretch of one line without a gap a gutter could fill. */
type Segment = {
  /** Position among its line's segments. */
  index: number;
  /** Its characters, `[start, end)` of the line; the whitespace between two
   *  segments belongs to neither. */
  start: number;
  end: number;
  /** Null for a line of whitespace alone. */
  ink: SegmentInk | null;
};

type Row = { chars: PdfPageLine; segments: readonly Segment[] };

/** Some of a row's segments, in line order: a row, or its share of one
 *  column. */
type Part = { row: Row; segments: readonly Segment[] };

const gapBetween = (first: PdfTextBox, second: PdfTextBox) =>
  Math.max(first.x, second.x) -
  Math.min(first.x + first.width, second.x + second.width);

const addInk = (
  ink: SegmentInk | null,
  glyph: ExtractedPdfChar,
  previous: ExtractedPdfChar | null,
): SegmentInk => {
  const right = glyph.bbox.x + glyph.bbox.width;
  if (ink === null) {
    return {
      left: glyph.bbox.x,
      right,
      baselineSum: glyph.baseline,
      fontSizeSum: glyph.fontSize,
      largestFontSize: glyph.fontSize,
      inkCount: 1,
      leftward: 0,
      rightward: 0,
    };
  }
  const step = previous === null ? 0 : glyph.bbox.x - previous.bbox.x;
  ink.left = Math.min(ink.left, glyph.bbox.x);
  ink.right = Math.max(ink.right, right);
  ink.baselineSum += glyph.baseline;
  ink.fontSizeSum += glyph.fontSize;
  ink.largestFontSize = Math.max(ink.largestFontSize, glyph.fontSize);
  ink.inkCount += 1;
  ink.leftward += step < 0 ? 1 : 0;
  ink.rightward += step > 0 ? 1 : 0;
  return ink;
};

/** A line cut wherever two ink glyphs stand further apart than a word
 *  space can stretch. */
const segmentRow = (chars: PdfPageLine): Row => {
  const segments: Segment[] = [];
  let start = 0;
  let ink: SegmentInk | null = null;
  let lastInk: ExtractedPdfChar | null = null;
  let spaceFrom: number | null = null;
  for (const [at, glyph] of chars.entries()) {
    const kind = kindOf(glyph);
    if (kind !== GLYPH_KIND.ink) {
      spaceFrom = kind === GLYPH_KIND.space ? (spaceFrom ?? at) : null;
      continue;
    }
    if (
      lastInk !== null &&
      gapBetween(lastInk.bbox, glyph.bbox) >
        SEGMENT_GAP_EM * ((lastInk.fontSize + glyph.fontSize) / 2)
    ) {
      segments.push({
        index: segments.length,
        start,
        end: spaceFrom ?? at,
        ink,
      });
      start = at;
      ink = null;
      lastInk = null;
    }
    ink = addInk(ink, glyph, lastInk);
    lastInk = glyph;
    spaceFrom = null;
  }
  segments.push({ index: segments.length, start, end: chars.length, ink });
  return { chars, segments };
};

const median = (values: readonly number[]): number | null => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.at(Math.floor(sorted.length / 2)) ?? null;
};

const GUTTER_SIDE = {
  left: "left",
  right: "right",
  /** Reaches into the gutter, or across it. */
  crossing: "crossing",
} as const;
type GutterSide = (typeof GUTTER_SIDE)[keyof typeof GUTTER_SIDE];

/**
 * A candidate gutter: a band `[from, to]` that text on its left ends before
 * and text on its right starts after. It lies between `COLUMN_EDGE_EM` and
 * `GUTTER_EM` beyond an edge that many lines share: left of where a column's
 * lines start, or right of where flush right lines (text set right to left)
 * end.
 */
type Gutter = { from: number; to: number; em: number };

const sideOf = (
  ink: Pick<SegmentInk, "left" | "right">,
  { from, to }: Gutter,
): GutterSide => {
  if (ink.right <= from) {
    return GUTTER_SIDE.left;
  }
  if (ink.left >= to) {
    return GUTTER_SIDE.right;
  }
  return GUTTER_SIDE.crossing;
};

const inkOf = (segments: readonly Segment[]) =>
  segments.flatMap(({ ink }) => (ink === null ? [] : [ink]));

const baselineOf = (inks: readonly SegmentInk[]): number | null => {
  let sum = 0;
  let count = 0;
  for (const ink of inks) {
    sum += ink.baselineSum;
    count += ink.inkCount;
  }
  return count === 0 ? null : sum / count;
};

/** Edges grouped where each lies within `COLUMN_EDGE_EM` of the next,
 *  ascending: each group's span and size. */
const sharedEdges = (edges: readonly number[], em: number) => {
  const clusters: { low: number; high: number; count: number }[] = [];
  for (const edge of edges.toSorted((a, b) => a - b)) {
    const current = clusters.at(-1);
    if (current === undefined || edge - current.high > COLUMN_EDGE_EM * em) {
      clusters.push({ low: edge, high: edge, count: 1 });
    } else {
      current.high = edge;
      current.count += 1;
    }
  }
  return clusters;
};

/**
 * The gutters worth trying in a region, beside its most shared edges: left
 * of a shared left edge (but the leftmost, which has nothing left of it) and
 * right of a shared right edge (but the rightmost).
 */
const candidateGutters = (parts: readonly Part[], em: number): Gutter[] => {
  const inks = parts.flatMap(({ segments }) => inkOf(segments));
  const starts = sharedEdges(
    inks.map(({ left }) => left),
    em,
  )
    .slice(1)
    .map(({ low, count }) => ({
      count,
      gutter: { from: low - GUTTER_EM * em, to: low - COLUMN_EDGE_EM * em, em },
    }));
  const ends = sharedEdges(
    inks.map(({ right }) => right),
    em,
  )
    .slice(0, -1)
    .map(({ high, count }) => ({
      count,
      gutter: {
        from: high + COLUMN_EDGE_EM * em,
        to: high + GUTTER_EM * em,
        em,
      },
    }));
  return [...starts, ...ends]
    .filter(({ count }) => count >= MIN_COLUMN_LINES)
    .toSorted((a, b) => b.count - a.count || a.gutter.from - b.gutter.from)
    .slice(0, MAX_GUTTER_CANDIDATES)
    .map(({ gutter }) => gutter);
};

/** Consecutive parts `[from, to)` that a gutter's band runs through. */
type Run = { from: number; to: number; gutter: Gutter; lines: number };

type SideLines = {
  lines: number;
  left: number;
  right: number;
  /** Lines that are one segment on this side. */
  continuous: number;
};

const emptySide = (): SideLines => ({
  lines: 0,
  left: Number.POSITIVE_INFINITY,
  right: Number.NEGATIVE_INFINITY,
  continuous: 0,
});

const addLine = (side: SideLines, inks: readonly SegmentInk[]) => {
  if (inks.length === 0) {
    return;
  }
  side.lines += 1;
  side.continuous += inks.length === 1 ? 1 : 0;
  for (const ink of inks) {
    side.left = Math.min(side.left, ink.left);
    side.right = Math.max(side.right, ink.right);
  }
};

const lineWidth = (inks: readonly SegmentInk[]) => {
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  for (const ink of inks) {
    left = Math.min(left, ink.left);
    right = Math.max(right, ink.right);
  }
  return right - left;
};

const splitInks = (part: Part, gutter: Gutter) => {
  const left: SegmentInk[] = [];
  const right: SegmentInk[] = [];
  for (const ink of inkOf(part.segments)) {
    (sideOf(ink, gutter) === GUTTER_SIDE.left ? left : right).push(ink);
  }
  return { left, right };
};

/** The share of `baselines` with one of `others` within `reach`: sorted
 *  together, a baseline's nearest other is the last before it or the first
 *  after it. */
const shareBeside = (
  baselines: readonly number[],
  others: readonly number[],
  reach: number,
): number => {
  type Mark = { at: number; other: number | null };
  const own: Mark[] = baselines.map((at) => ({ at, other: null }));
  const marks = [...own, ...others.map((at) => ({ at, other: at }))].toSorted(
    (a, b) => a.at - b.at,
  );
  const beside = new Set<Mark>();
  for (const ordered of [marks, marks.toReversed()]) {
    let nearest: number | null = null;
    for (const mark of ordered) {
      if (mark.other !== null) {
        nearest = mark.other;
      } else if (nearest !== null && Math.abs(mark.at - nearest) <= reach) {
        beside.add(mark);
      }
    }
  }
  return beside.size / own.length;
};

const spanOf = (baselines: readonly number[]) =>
  maxOf(baselines) - minOf(baselines);

/** Whether two sides' lines, by baseline, stand beside each other: judged
 *  from the side spanning less height, or from both when they span as much.
 *  Both sides hold lines. */
const standBeside = (
  left: readonly number[],
  right: readonly number[],
  em: number,
): boolean => {
  const reach = BESIDE_EM * em;
  const leftSpan = spanOf(left);
  const rightSpan = spanOf(right);
  return (
    (leftSpan > rightSpan ||
      shareBeside(left, right, reach) >= BESIDE_LINE_SHARE) &&
    (rightSpan > leftSpan ||
      shareBeside(right, left, reach) >= BESIDE_LINE_SHARE)
  );
};

/**
 * Whether the text on the two sides of a gutter, over a run of lines, is two
 * columns: both hold enough lines, both are wide, both are prose (one
 * stretch of words per line), and they stand side by side. Sides whose lines
 * share baselines (as a table row's cells do) must also fill their width
 * line after line; a table's cells, however long, leave most of their
 * column's width empty.
 */
const isColumnRun = (parts: readonly Part[], gutter: Gutter): boolean => {
  const split = parts.map((part) => splitInks(part, gutter));
  const left = emptySide();
  const right = emptySide();
  const leftBaselines: number[] = [];
  const rightBaselines: number[] = [];
  let alignedRows = 0;
  for (const inks of split) {
    addLine(left, inks.left);
    addLine(right, inks.right);
    const leftBaseline = baselineOf(inks.left);
    const rightBaseline = baselineOf(inks.right);
    if (leftBaseline !== null) {
      leftBaselines.push(leftBaseline);
    }
    if (rightBaseline !== null) {
      rightBaselines.push(rightBaseline);
    }
    if (
      leftBaseline !== null &&
      rightBaseline !== null &&
      Math.abs(leftBaseline - rightBaseline) <= SAME_BASELINE_EM * gutter.em
    ) {
      alignedRows += 1;
    }
  }
  const isProse = (side: SideLines) =>
    side.lines >= MIN_COLUMN_LINES &&
    side.right - side.left >= MIN_COLUMN_WIDTH_EM * gutter.em &&
    side.continuous >= CONTINUOUS_LINE_SHARE * side.lines;
  if (
    !isProse(left) ||
    !isProse(right) ||
    !standBeside(leftBaselines, rightBaselines, gutter.em)
  ) {
    return false;
  }
  if (alignedRows < ALIGNED_ROW_SHARE * Math.min(left.lines, right.lines)) {
    return true;
  }
  const fills = (lines: readonly (readonly SegmentInk[])[], side: SideLines) =>
    lines.filter(
      (inks) => lineWidth(inks) >= FILLED_LINE_RATIO * (side.right - side.left),
    ).length >=
    FILLED_LINE_SHARE * side.lines;
  return (
    fills(
      split.map((inks) => inks.left),
      left,
    ) &&
    fills(
      split.map((inks) => inks.right),
      right,
    )
  );
};

/** The runs of consecutive parts that leave a gutter's band empty, cut
 *  where a part crosses it or a vertical gap ends the block. */
const runsAlong = (parts: readonly Part[], gutter: Gutter): Run[] => {
  const runs: Run[] = [];
  let from = 0;
  let lines = 0;
  let previousBaseline: number | null = null;
  const close = (to: number) => {
    if (to > from) {
      runs.push({ from, to, gutter, lines });
    }
  };
  for (const [at, part] of parts.entries()) {
    const inks = inkOf(part.segments);
    const baseline = baselineOf(inks);
    const crosses = inks.some(
      (ink) => sideOf(ink, gutter) === GUTTER_SIDE.crossing,
    );
    const gapAbove =
      baseline !== null &&
      previousBaseline !== null &&
      Math.abs(previousBaseline - baseline) > BLOCK_GAP_EM * gutter.em;
    if (crosses || gapAbove) {
      close(at);
      from = crosses ? at + 1 : at;
      lines = 0;
    }
    if (!crosses && inks.length > 0) {
      lines += 1;
    }
    previousBaseline = baseline ?? previousBaseline;
  }
  close(parts.length);
  return runs;
};

/** The column runs of a region, longest first, none overlapping another. */
const columnRuns = (parts: readonly Part[], em: number): Run[] => {
  const candidates = candidateGutters(parts, em)
    .flatMap((gutter) => runsAlong(parts, gutter))
    .filter((run) => isColumnRun(parts.slice(run.from, run.to), run.gutter))
    .toSorted(
      (a, b) =>
        b.lines - a.lines || a.from - b.from || a.gutter.from - b.gutter.from,
    );
  // Each gutter's runs are disjoint, so the candidates span at most
  // `MAX_GUTTER_CANDIDATES` times the region's parts, and checking each run's
  // parts against the ones already claimed is linear in the region.
  const claimed = new Uint8Array(parts.length);
  const chosen: Run[] = [];
  for (const run of candidates) {
    if (claimed.subarray(run.from, run.to).every((taken) => taken === 0)) {
      claimed.fill(1, run.from, run.to);
      chosen.push(run);
    }
  }
  return chosen.toSorted((a, b) => a.from - b.from);
};

/** Each part's share of the two columns; a line of whitespace alone goes
 *  with the column read first. */
const splitRun = (
  parts: readonly Part[],
  gutter: Gutter,
  rightToLeft: boolean,
) => {
  const left: Part[] = [];
  const right: Part[] = [];
  const inklessSide = rightToLeft ? GUTTER_SIDE.right : GUTTER_SIDE.left;
  for (const { row, segments } of parts) {
    const onLeft: Segment[] = [];
    const onRight: Segment[] = [];
    for (const segment of segments) {
      const side =
        segment.ink === null ? inklessSide : sideOf(segment.ink, gutter);
      (side === GUTTER_SIDE.left ? onLeft : onRight).push(segment);
    }
    if (onLeft.length > 0) {
      left.push({ row, segments: onLeft });
    }
    if (onRight.length > 0) {
      right.push({ row, segments: onRight });
    }
  }
  return { left, right };
};

/** Lines set right to left (as LibPDF orders them) read their columns from
 *  the right. */
const readsRightToLeft = (parts: readonly Part[]) => {
  let leftward = 0;
  let rightward = 0;
  for (const ink of parts.flatMap(({ segments }) => inkOf(segments))) {
    leftward += ink.leftward;
    rightward += ink.rightward;
  }
  return leftward > rightward;
};

/** A region's parts in reading order: blocks top to bottom, the columns of
 *  each run one after another. */
const orderRegion = (
  parts: readonly Part[],
  em: number,
  depth: number,
): readonly Part[] => {
  if (depth >= MAX_SPLIT_DEPTH || parts.length === 0) {
    return parts;
  }
  const runs = columnRuns(parts, em);
  if (runs.length === 0) {
    return parts;
  }
  const ordered: Part[] = [];
  let cursor = 0;
  for (const { from, to, gutter } of runs) {
    pushEach(ordered, orderRegion(parts.slice(cursor, from), em, depth + 1));
    const run = parts.slice(from, to);
    const rightToLeft = readsRightToLeft(run);
    const { left, right } = splitRun(run, gutter, rightToLeft);
    for (const column of rightToLeft ? [right, left] : [left, right]) {
      pushEach(ordered, orderRegion(column, em, depth + 1));
    }
    cursor = to;
  }
  pushEach(ordered, orderRegion(parts.slice(cursor), em, depth + 1));
  return ordered;
};

/** A part's characters: the whitespace between two of its segments is kept
 *  when they are neighbours on the line, and dropped where another column's
 *  segment stood between them. */
const partChars = ({ row, segments }: Part): ExtractedPdfChar[] => {
  const chars: ExtractedPdfChar[] = [];
  for (const [at, segment] of segments.entries()) {
    const next = segments.at(at + 1);
    const end = next?.index === segment.index + 1 ? next.start : segment.end;
    pushEach(chars, row.chars.slice(segment.start, end));
  }
  return chars;
};

/**
 * Whether a glyph's geometry is sound: finite, a box of no negative size, a
 * positive size. A page with any other glyph is malformed and keeps
 * LibPDF's lines.
 */
const isSound = ({ bbox, baseline, fontSize }: ExtractedPdfChar): boolean =>
  Number.isFinite(bbox.x) &&
  Number.isFinite(bbox.y) &&
  Number.isFinite(baseline) &&
  // Finite and not negative; NaN fails every comparison.
  bbox.width >= 0 &&
  bbox.width < Number.POSITIVE_INFINITY &&
  bbox.height >= 0 &&
  bbox.height < Number.POSITIVE_INFINITY &&
  fontSize > 0 &&
  fontSize < Number.POSITIVE_INFINITY;

/**
 * A step from one ink glyph to the next in drawing order, between box
 * centres, is a turned step when both are one size, it is at most
 * `STRING_STEP_EM` long, and it climbs or falls by more than
 * `TURNED_MIN_SLOPE` of its run and more than `TURNED_MIN_RISE_EM` (so a
 * glyph drawn twice, slightly offset, as a bold imitation, stays level).
 */
const STRING_STEP_EM = 1.5;
const SAME_SIZE_RATIO = 0.01;
/** tan 20°. */
const TURNED_MIN_SLOPE = 0.36;
const TURNED_MIN_RISE_EM = 0.1;
/**
 * Text set at an angle advances the same way glyph after glyph: it takes
 * this many turned steps in a row (one glyph more), each pointing within
 * `TURNED_STEP_TURN` of the one before (cos 15°) and as long within
 * `TURNED_STEP_LENGTH_EM` (glyphs and the spaces between words differ in
 * width). A line break, a raised superscript or a short line is one step,
 * followed by a level one.
 */
const TURNED_RUN_STEPS = 3;
const TURNED_STEP_TURN = 0.966;
const TURNED_STEP_LENGTH_EM = 0.75;

type Step = { dx: number; dy: number; length: number };

/**
 * The ink glyphs set at an angle: not upright on their baseline (turned
 * 180° or clockwise), or, in drawing order, a run of `TURNED_RUN_STEPS`
 * turned steps that agree in direction and length (a diagonal watermark, a
 * line up the margin), with the whitespace drawn between two of them. A step
 * onto another LibPDF line that holds a second ink glyph of the size it
 * lands on (a new line of level text) is never turned. A string shorter
 * than the run, or a lone glyph set at an angle counterclockwise, reads as
 * upright.
 */
const turnedGlyphs = (
  lines: readonly PdfPageLine[],
): ReadonlySet<ExtractedPdfChar> => {
  const turned = new Set<ExtractedPdfChar>();
  const drawn: { glyph: ExtractedPdfChar; sequence: number }[] = [];
  for (const glyph of lines.flat()) {
    if (kindOf(glyph) === GLYPH_KIND.ink && !isUprightGlyph(glyph)) {
      turned.add(glyph);
    }
    if (glyph.sequenceIndex !== undefined) {
      drawn.push({ glyph, sequence: glyph.sequenceIndex });
    }
  }
  const inDrawingOrder = drawn
    .toSorted((a, b) => a.sequence - b.sequence)
    .map(({ glyph }) => glyph);
  const ink = inDrawingOrder.filter(
    (glyph) => kindOf(glyph) === GLYPH_KIND.ink,
  );
  const sameSize = (a: ExtractedPdfChar, b: ExtractedPdfChar) =>
    Math.abs(a.fontSize - b.fontSize) <= SAME_SIZE_RATIO * b.fontSize;
  const lineOf = new Map<ExtractedPdfChar, number>();
  /** Ink glyphs whose LibPDF line holds another ink glyph of their size. */
  const inLevelLine = new Set<ExtractedPdfChar>();
  for (const [lineIndex, line] of lines.entries()) {
    const bySize = line
      .filter((glyph) => kindOf(glyph) === GLYPH_KIND.ink)
      .toSorted((a, b) => a.fontSize - b.fontSize);
    for (const [at, glyph] of bySize.entries()) {
      lineOf.set(glyph, lineIndex);
      const smaller = at > 0 ? bySize.at(at - 1) : undefined;
      const larger = bySize.at(at + 1);
      if (
        (smaller !== undefined && sameSize(smaller, glyph)) ||
        (larger !== undefined && sameSize(glyph, larger))
      ) {
        inLevelLine.add(glyph);
      }
    }
  }
  const centreOf = ({ bbox }: ExtractedPdfChar) => ({
    x: bbox.x + bbox.width / 2,
    y: bbox.y + bbox.height / 2,
  });
  /** The turned step from `from` to `to`, or null for any other step. */
  const turnedStep = (
    from: ExtractedPdfChar,
    to: ExtractedPdfChar,
  ): Step | null => {
    if (
      !sameSize(from, to) ||
      (inLevelLine.has(to) && lineOf.get(to) !== lineOf.get(from))
    ) {
      return null;
    }
    const start = centreOf(from);
    const end = centreOf(to);
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = Math.hypot(dx, dy);
    return length <= STRING_STEP_EM * to.fontSize &&
      Math.abs(dy) > TURNED_MIN_RISE_EM * to.fontSize &&
      Math.abs(dy) > TURNED_MIN_SLOPE * Math.abs(dx)
      ? { dx, dy, length }
      : null;
  };
  const agree = (first: Step, second: Step, size: number) =>
    (first.dx * second.dx + first.dy * second.dy) /
      (first.length * second.length) >=
      TURNED_STEP_TURN &&
    Math.abs(first.length - second.length) <= TURNED_STEP_LENGTH_EM * size;
  /** Glyphs ending the current run of agreeing turned steps. */
  let run: ExtractedPdfChar[] = [];
  let lastStep: Step | null = null;
  let previous: ExtractedPdfChar | null = null;
  for (const glyph of ink) {
    const step = previous === null ? null : turnedStep(previous, glyph);
    if (previous === null || step === null) {
      run = [glyph];
      lastStep = null;
    } else {
      if (lastStep === null || !agree(lastStep, step, glyph.fontSize)) {
        run = [previous];
      }
      run.push(glyph);
      lastStep = step;
      if (run.length > TURNED_RUN_STEPS) {
        for (const member of run) {
          turned.add(member);
        }
      }
    }
    previous = glyph;
  }
  let lastInk: ExtractedPdfChar | null = null;
  let between: ExtractedPdfChar[] = [];
  for (const glyph of inDrawingOrder) {
    if (kindOf(glyph) !== GLYPH_KIND.ink) {
      between.push(glyph);
      continue;
    }
    if (lastInk !== null && turned.has(lastInk) && turned.has(glyph)) {
      for (const inside of between) {
        turned.add(inside);
      }
    }
    lastInk = glyph;
    between = [];
  }
  return turned;
};

const typicalSize = (rows: readonly Row[]) =>
  median(
    rows.flatMap(({ segments }) =>
      inkOf(segments).map(
        ({ fontSizeSum, inkCount }) => fontSizeSum / inkCount,
      ),
    ),
  );

/**
 * Glyphs this many times the page's typical size (a watermark) may cross a
 * gutter without hiding it from `mayHoldColumns`, which runs before text
 * set at an angle is told apart.
 */
const OUTSIZED_EM = 2;

/** Which side of a gutter a segment's ink lies on, outsized glyphs aside;
 *  null for a segment of outsized glyphs or no ink at all. */
const levelSideOf = (
  row: Row,
  segment: Segment,
  gutter: Gutter,
): GutterSide | null => {
  const { ink } = segment;
  if (ink === null) {
    return null;
  }
  if (ink.largestFontSize <= OUTSIZED_EM * gutter.em) {
    return sideOf(ink, gutter);
  }
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  for (const glyph of row.chars.slice(segment.start, segment.end)) {
    if (
      kindOf(glyph) === GLYPH_KIND.ink &&
      glyph.fontSize <= OUTSIZED_EM * gutter.em
    ) {
      left = Math.min(left, glyph.bbox.x);
      right = Math.max(right, glyph.bbox.x + glyph.bbox.width);
    }
  }
  return left <= right ? sideOf({ left, right }, gutter) : null;
};

/**
 * Whether a page may be in columns: beside some candidate gutter, a run of
 * lines that leave it empty (outsized glyphs aside) holds at least
 * `MIN_COLUMN_LINES` lines of ink on each side. Every page in columns
 * passes, so a page that fails reads as LibPDF reads it without the costlier
 * search for text set at an angle.
 */
const mayHoldColumns = (rows: readonly Row[], em: number) => {
  const parts = rows.map((row) => ({ row, segments: row.segments }));
  return candidateGutters(parts, em).some((gutter) => {
    let left = 0;
    let right = 0;
    let previousBaseline: number | null = null;
    for (const row of rows) {
      const baseline = baselineOf(inkOf(row.segments));
      const sides = row.segments.map((segment) =>
        levelSideOf(row, segment, gutter),
      );
      const crosses = sides.includes(GUTTER_SIDE.crossing);
      const gapAbove =
        baseline !== null &&
        previousBaseline !== null &&
        Math.abs(previousBaseline - baseline) > BLOCK_GAP_EM * em;
      if (crosses || gapAbove) {
        if (left >= MIN_COLUMN_LINES && right >= MIN_COLUMN_LINES) {
          return true;
        }
        left = 0;
        right = 0;
      }
      if (!crosses) {
        left += sides.includes(GUTTER_SIDE.left) ? 1 : 0;
        right += sides.includes(GUTTER_SIDE.right) ? 1 : 0;
      }
      previousBaseline = baseline ?? previousBaseline;
    }
    return left >= MIN_COLUMN_LINES && right >= MIN_COLUMN_LINES;
  });
};

/**
 * The page's lines in reading order. A page without columns, or with a
 * glyph of unsound geometry (`isSound`), keeps LibPDF's lines. Glyphs set at
 * an angle (`turnedGlyphs`) are left out while columns are found; on a page
 * in columns they follow its other text, line by line in LibPDF's order: a
 * line of them alone as it is, a line's share of them among other text as
 * a line of its own. Only a page that `mayHoldColumns` is searched for them.
 */
export const readPdfPageLines = (
  pageText: ExtractedPdfPageText,
): PdfPageLines => {
  const extracted = pageText.lines.map((line) =>
    line.spans.flatMap((span) => span.chars),
  );
  const asExtracted = {
    order: PDF_PAGE_LINE_ORDER.extracted,
    lines: extracted,
  };
  if (!extracted.every((line) => line.every(isSound))) {
    return asExtracted;
  }
  const extractedRows = extracted.map(segmentRow);
  const pageEm = typicalSize(extractedRows);
  if (pageEm === null || !mayHoldColumns(extractedRows, pageEm)) {
    return asExtracted;
  }
  const turned = turnedGlyphs(extracted);
  const rows: Row[] = [];
  const angled: PdfPageLine[] = [];
  for (const row of extractedRows) {
    const line = row.chars;
    const kept = line.filter((glyph) => !turned.has(glyph));
    if (kept.length === line.length) {
      rows.push(row);
    } else if (kept.some((glyph) => kindOf(glyph) === GLYPH_KIND.ink)) {
      rows.push(segmentRow(kept));
      angled.push(line.filter((glyph) => turned.has(glyph)));
    } else {
      angled.push(line);
    }
  }
  const em = typicalSize(rows);
  const parts = rows.map((row) => ({ row, segments: row.segments }));
  const ordered = em === null ? parts : orderRegion(parts, em, 0);
  return ordered === parts
    ? asExtracted
    : {
        order: PDF_PAGE_LINE_ORDER.columns,
        lines: [...ordered.map(partChars), ...angled],
      };
};

/** A line's text: its characters as extracted. */
export const pdfPageLineText = (line: PdfPageLine): string =>
  line.map(({ char }) => char).join("");

/** A page's text: its lines joined by "\n", as LibPDF joins its own. */
export const pdfPageLinesText = (lines: readonly PdfPageLine[]): string =>
  lines.map(pdfPageLineText).join("\n");

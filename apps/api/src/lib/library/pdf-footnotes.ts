import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  isPlainPdfNoteReference,
  type PdfRun,
  pdfRunInlines,
  SMALL_TYPE_RATIO,
} from "@stll/case-law-parsers/pdf-bands";
import type { ParagraphBlock } from "@stll/legal-ast/document-ast";
import { normalizeUnicode } from "@stll/text-normalize";

import type { PdfLineBox } from "@/api/lib/files/pdf-page-text";

import type {
  LinePair,
  MatchedBookPage,
  PageBlock,
  PreparedBookPage,
} from "./pdf-page-layout";

const MARK = String.raw`(?:[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,3}|\[[1-9]\d{0,2}\])`;
const NUMBER = String.raw`[1-9]\d{0,2}`;
const SINGLE_MARK = new RegExp(String.raw`^(?:${MARK}|${NUMBER})$`, "u");
const OPENING = new RegExp(String.raw`^(${MARK}|${NUMBER})\s+(?=\S)`, "u");
// A plain digit following a sentence can be a flattened superscript.
// Require a full word before the punctuation, excluding decimals and short citations.
const CALL = new RegExp(
  String.raw`(?<=[\p{L}\p{Pe}\p{Pf}.,;:!?])${MARK}(?![\p{L}\p{N}])|(?<=(?:\p{L}{4}|[\p{Pe}\p{Pf}]|\d)[.!?])${NUMBER}(?=\s|$)|(?<!\S)(?<detached>${NUMBER}|${MARK})(?!\S)`,
  "gu",
);
const NOTE_ZONE = 0.35;

// A detached superscript shares the vertical band of the larger print.
// Box bottoms include descenders, so require a visible rise as well.
const isRaised = (mark: PdfLineBox, base: PdfLineBox) =>
  mark.height > 0 &&
  mark.height <= base.height * SMALL_TYPE_RATIO &&
  mark.y - base.y >= base.height * 0.2 &&
  mark.y < base.y + base.height;

type DetachedNoteLabelOptions = LinePair & { pointHeight: number };

export const isDetachedNoteLabel = ({
  box,
  base,
  line,
  text,
  pointHeight,
}: DetachedNoteLabelOptions) =>
  base.y <= pointHeight * NOTE_ZONE &&
  isRaised(box, base) &&
  base.x >= box.x + box.width &&
  base.x - box.x - box.width <= base.height &&
  SINGLE_MARK.test(line) &&
  /\p{L}/u.test(text);

// A bounded suffix covers the unit and its preceding code point without
// rescanning the entire paragraph at every potential call.
function* callsOf(text: string) {
  for (const match of text.matchAll(CALL)) {
    if (
      isPlainPdfNoteReference(
        text.slice(Math.max(0, match.index - 6), match.index),
      )
    ) {
      const mark = match[0];
      const detached = match.groups?.["detached"] !== undefined;
      yield {
        mark,
        index: match.index,
        detached,
        key: detached ? `detached:${mark}` : mark,
      };
    }
  }
}

// A raised number over a full line has no recoverable character offset
// without the original glyphs. Link it where extracted, only when it is
// the sole mark on its line and sits over adjacent prose.
const raisedCallBase = (page: MatchedBookPage, index: number) => {
  const box = page.lineBoxes?.[index];
  if (!box || !SINGLE_MARK.test(page.lines[index] ?? "")) {
    return undefined;
  }
  for (const neighbor of [index + 1, index - 1]) {
    const base = page.lineBoxes?.[neighbor];
    const text = page.lines[neighbor];
    if (
      base &&
      text &&
      /\p{L}/u.test(text) &&
      isRaised(box, base) &&
      box.x >= base.x + base.height &&
      box.x <= base.x + base.width + base.height &&
      (box.x < base.x + base.width || isPlainPdfNoteReference(text.trimEnd()))
    ) {
      return base;
    }
  }
  return undefined;
};

type Note = {
  label: string;
  lineIndex: number;
  calls: Map<number, string>;
};

export type NoteStarts = ReadonlyMap<number, Note>;

const noteCandidates = (
  lines: readonly string[],
  lineBoxes: readonly PdfLineBox[],
  pointHeight: number,
) => {
  const candidates = new Map<string, Note | null>();
  for (const [lineIndex, line] of lines.entries()) {
    const box = lineBoxes[lineIndex];
    if (
      !box ||
      box.height <= 0 ||
      box.y < 0 ||
      box.y > pointHeight * NOTE_ZONE
    ) {
      continue;
    }
    const label = OPENING.exec(line)?.at(1);
    if (!label) {
      continue;
    }
    const key = normalizeUnicode(label, "NFKC");
    // A repeated number can be a list or another note. Never guess its target.
    candidates.set(
      key,
      candidates.has(key) ? null : { label, lineIndex, calls: new Map() },
    );
  }
  return candidates;
};

type FlatCall = {
  note: Note;
  lineIndex: number;
  mark: string;
  index: number;
  numeric: boolean;
};

const precedes = (first: FlatCall, second: FlatCall) =>
  first.note.lineIndex < second.note.lineIndex &&
  (first.lineIndex < second.lineIndex ||
    (first.lineIndex === second.lineIndex && first.index < second.index));

// Require two consecutive calls in both reading orders. A decimal-shaped
// token needs two independent neighbours in the same ordered triple.
function* confirmedCalls(calls: ReadonlyMap<number, FlatCall | null>) {
  for (const [number, first] of calls) {
    const second = calls.get(number + 1);
    if (!first || !second || !precedes(first, second)) {
      continue;
    }
    if (!first.numeric && !second.numeric) {
      yield first;
      yield second;
    }
    const third = calls.get(number + 2);
    if (
      third &&
      precedes(second, third) &&
      [first, second, third].filter((call) => call.numeric).length === 1
    ) {
      yield first;
      yield second;
      yield third;
    }
  }
}

// Line boxes survive extraction, individual glyph positions do not. Pair
// calls before joining lines so consecutive notes are never joined together.
export const pdfNoteStarts = (page: MatchedBookPage): NoteStarts => {
  const { lines, lineBoxes, pointHeight } = page;
  const starts = new Map<number, Note>();
  if (!lineBoxes || pointHeight === undefined || pointHeight <= 0) {
    return starts;
  }
  const candidates = noteCandidates(lines, lineBoxes, pointHeight);
  if (!candidates.size) {
    return starts;
  }

  const flattened = new Map<number, FlatCall | null>();
  for (const [lineIndex, line] of lines.entries()) {
    const box = lineBoxes[lineIndex];
    if (!box) {
      continue;
    }
    const detachedBase = raisedCallBase(page, lineIndex);
    for (const { mark, index, detached, key } of callsOf(line)) {
      const note = candidates.get(normalizeUnicode(mark, "NFKC"));
      if (!note || lineIndex >= note.lineIndex) {
        continue;
      }
      const foot = lineBoxes[note.lineIndex];
      const base = detached ? detachedBase : box;
      if (
        !foot ||
        !base ||
        foot.y + foot.height >= base.y ||
        foot.height > base.height * SMALL_TYPE_RATIO
      ) {
        continue;
      }

      if (!detached && /^\d/u.test(mark)) {
        const number = parseIntegerToken(mark).unwrap(
          "The call grammar accepts only three decimal digits or fewer",
        );
        flattened.set(
          number,
          flattened.has(number)
            ? null
            : {
                note,
                lineIndex,
                mark,
                index,
                numeric: /\d\.$/u.test(
                  line.slice(Math.max(0, index - 2), index),
                ),
              },
        );
      } else {
        note.calls.set(lineIndex, key);
        starts.set(note.lineIndex, note);
      }
    }
  }

  for (const { note, lineIndex, mark } of confirmedCalls(flattened)) {
    note.calls.set(lineIndex, mark);
    starts.set(note.lineIndex, note);
  }
  return starts;
};

type Target = { label: string; body: ParagraphBlock };

const linkPage = (
  items: readonly PageBlock[],
  { noteStarts }: PreparedBookPage,
) => {
  if (!noteStarts.size) {
    return 0;
  }
  // Index only calls whose targets survived in this shard. Wrapping can
  // change character offsets, so locate their literal marks again below.
  const calls = new Map<number, Map<string, Target>>();
  for (const { block, startLineIndex } of items) {
    const note = noteStarts.get(startLineIndex);
    if (
      note &&
      block.type === "paragraph" &&
      block.plainText.startsWith(note.label)
    ) {
      for (const [line, mark] of note.calls) {
        const targets = calls.get(line) ?? new Map<string, Target>();
        targets.set(mark, { label: note.label, body: block });
        calls.set(line, targets);
      }
    }
  }

  let linked = 0;
  for (const [position, { block, startLineIndex }] of items.entries()) {
    const end = items.at(position + 1)?.startLineIndex;
    if (
      end === undefined ||
      block.type !== "paragraph" ||
      noteStarts.has(startLineIndex)
    ) {
      continue;
    }
    const targets = new Map<string, Target>();
    for (let line = startLineIndex; line < end; line++) {
      const matches = calls.get(line);
      if (matches) {
        for (const [mark, target] of matches) {
          targets.set(mark, target);
        }
      }
    }
    if (!targets.size) {
      continue;
    }
    const text = block.plainText;
    const runs: PdfRun[] = [];
    let cursor = 0;
    // A detached call and an ordinary numeral can collapse into the same
    // paragraph. Only link a standalone token if its position is unique.
    const seen = new Set<string>();
    for (const { key, detached } of callsOf(text)) {
      if (detached && targets.has(key)) {
        if (seen.has(key)) {
          targets.delete(key);
        }
        seen.add(key);
      }
    }
    for (const { mark, index, key } of callsOf(text)) {
      const target = targets.get(key);
      if (!target) {
        continue;
      }
      const { label, body } = target;
      const noteId = body.anchorId;
      if (!body.note) {
        body.note = { type: "footnote", label, noteId };
        // The shared reader detects a printed label. Leave it on the text
        // axis so search and annotations keep their original offsets.
        linked += 1;
      }
      if (cursor < index) {
        runs.push({ text: text.slice(cursor, index), bold: false });
      }
      runs.push({
        text: mark,
        bold: false,
        footnoteReference: { label, noteId },
      });
      cursor = index + mark.length;
    }
    if (runs.length) {
      if (cursor < text.length) {
        runs.push({ text: text.slice(cursor), bold: false });
      }
      block.inlines = pdfRunInlines(runs);
    }
  }
  return linked;
};

// Called once per shard so every link resolves locally even when a page splits.
export const linkPdfFootnotes = (
  items: readonly PageBlock[],
  pagesByNumber: ReadonlyMap<number, PreparedBookPage>,
) => {
  let count = 0;
  for (const [pageNumber, group] of Map.groupBy(
    items,
    (item) => item.pageNumber,
  )) {
    const page =
      pagesByNumber.get(pageNumber) ??
      panic("Every PDF block has a source page");
    count += linkPage(group, page);
  }
  return count;
};

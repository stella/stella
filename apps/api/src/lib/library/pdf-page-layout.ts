import { panic } from "better-result";

import {
  isLegalDivisionHeadingText,
  isLegalProvisionHeadingText,
} from "@stll/docx-legal-ast";
import type { InlineBlock } from "@stll/legal-ast/document-ast";
import { HANGING_ITEM_MARKER_RE } from "@stll/legal-ast/printed-paragraph-labels";

import type { PdfLineBox, PdfPageText } from "@/api/lib/files/pdf-page-text";

import {
  isDetachedNoteLabel,
  type NoteStarts,
  pdfNoteStarts,
} from "./pdf-footnotes";

export const PDF_LEADER_PATTERN = /(?:[.·…\uFFFD]\s*){3,}/u;

export type PageBlock = {
  block: InlineBlock;
  startLineIndex: number;
  pageNumber: number;
};

export type BookPage = PdfPageText & { pointHeight?: number };
export type MatchedBookPage = BookPage & { lines: readonly string[] };
export type PreparedBookPage = MatchedBookPage & { noteStarts: NoteStarts };

export type LinePair = {
  box: PdfLineBox;
  base: PdfLineBox;
  line: string;
  text: string;
};
const isStructuralPair = ({ box, base, line, text }: LinePair) => {
  if (
    box.height <= 0 ||
    Math.abs(base.height - box.height) > box.height * 0.05
  ) {
    return false;
  }
  const gap = base.x - box.x - box.width;
  const pitch = box.y - base.y;
  const sameLine =
    Math.abs(pitch) < box.height * 0.15 && gap >= 0 && gap <= box.height * 2;
  if (
    sameLine &&
    !/\s/u.test(line) &&
    HANGING_ITEM_MARKER_RE.test(`${line} `)
  ) {
    return true;
  }
  const title = `${line} ${text}`;
  if (
    !isLegalDivisionHeadingText(title) &&
    !isLegalProvisionHeadingText(title)
  ) {
    return false;
  }
  if (sameLine) {
    return !/^\d+$/u.test(text);
  }
  return (
    line.endsWith(",") &&
    /^\p{Ll}/u.test(text) &&
    pitch >= box.height * 0.8 &&
    pitch <= box.height * 1.6 &&
    Math.abs(box.x + box.width / 2 - base.x - base.width / 2) < box.height
  );
};

// Pair runs before deriving line indices. The source text remains unchanged.
export const prepareBookPage = (page: BookPage): PreparedBookPage => {
  const raw = page.text.split(/\r?\n/u);
  if (!page.lineBoxes || page.lineBoxes.length !== raw.length) {
    return { ...page, lines: raw, lineBoxes: null, noteStarts: new Map() };
  }
  const lines: string[] = [];
  const boxes: PdfLineBox[] = [];
  for (let index = 0; index < raw.length; index++) {
    const line = raw[index]?.trim() ?? panic("Missing PDF line");
    const box = page.lineBoxes[index] ?? panic("Missing matched PDF box");
    const base = page.lineBoxes[index + 1];
    const text = raw[index + 1]?.trim();
    if (
      base &&
      text &&
      line &&
      (isStructuralPair({ box, base, line, text }) ||
        (page.pointHeight !== undefined &&
          page.pointHeight > 0 &&
          isDetachedNoteLabel({
            box,
            base,
            line,
            text,
            pointHeight: page.pointHeight,
          })))
    ) {
      lines.push(`${line} ${text}`);
      const x = Math.min(box.x, base.x);
      boxes.push({
        ...base,
        x,
        width: Math.max(box.x + box.width, base.x + base.width) - x,
      });
      index++;
    } else {
      lines.push(line);
      boxes.push(box);
    }
  }
  const layout = { ...page, lines, lineBoxes: boxes };
  return { ...layout, noteStarts: pdfNoteStarts(layout) };
};

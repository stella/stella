import type { Block } from "@stll/legal-ast/document-ast";

import type { TextBudget, TextUnit } from "./outcome";
import {
  columnEditionId,
  type CourtListenerTextFormat,
  type CourtListenerTextOpinion,
  lowerColumnFormats,
  type OpinionTextSelection,
  readColumn,
} from "./select";

type Row = {
  opinion: CourtListenerTextOpinion;
  selection: Extract<OpinionTextSelection, { status: "parsed" }>;
  units: readonly TextUnit[];
};
const clean = (text: string) => text.toLowerCase().replace(/[^\p{L}]/gu, "");
const letters = (blocks: readonly Block[]) =>
  clean(blocks.map((b) => b.plainText).join(""));
const textOf = (units: readonly TextUnit[]) =>
  letters(units.flatMap((u) => u.blocks));
const printed = (s: Row["selection"]) =>
  s.text.printed === undefined ? textOf(s.text.units) : clean(s.text.printed);
const width = 16;
// Keep direct slicing for BMP text, and count supplementary letters once.
const spans = (text: string) => {
  if (!/[\u{10000}-\u{10ffff}]/u.test(text)) {
    return text;
  }
  const chars = Array.from(text);
  return {
    length: chars.length,
    slice: (start: number, end?: number) => chars.slice(start, end).join(""),
  };
};
const indexText = (index: Set<string>, text: ReturnType<typeof spans>) => {
  for (let i = width; i <= text.length; i++) {
    index.add(text.slice(i - width, i));
  }
};
const sameDecision = (
  a: ReturnType<typeof spans>,
  b: ReturnType<typeof spans>,
) => {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 64) {
    return short.length > 0 && long.slice(0).includes(short.slice(0));
  }
  const index = new Set<string>();
  indexText(index, long);
  let shared = 0;
  for (let i = width; i <= short.length; i++) {
    if (index.has(short.slice(i - width, i))) {
      shared++;
    }
  }
  return shared * 2 >= short.length - width + 1;
};
// Count uncovered letters once, even when matching windows overlap.
const added = (index: Set<string>, text: ReturnType<typeof spans>) => {
  let start = 0;
  let total = 0;
  let longest = 0;
  for (let i = width; i <= text.length; i++) {
    if (!index.has(text.slice(i - width, i))) {
      continue;
    }
    const gap = i - width - start;
    longest = Math.max(longest, gap);
    total += Math.max(0, gap);
    start = i;
  }
  const tail = text.length - start;
  return Math.max(longest, tail) >= 64 ? total + tail : 0;
};

export const columnEditions = (
  rows: readonly Row[],
  blocks: readonly Block[],
  budget: TextBudget,
) => {
  const editions: Row[] = [];
  const index = new Set<string>();
  const formats = ({ opinion: { row }, selection }: Row) =>
    lowerColumnFormats(row, selection.format);
  if (!rows.some((r) => formats(r).length)) {
    return editions;
  }
  const fields = Map.groupBy(blocks, ({ id }) => id.split("-").at(1));
  for (const field of fields.values()) {
    indexText(index, spans(letters(field)));
  }
  for (const { units } of rows) {
    indexText(index, spans(textOf(units)));
  }
  for (const entry of rows) {
    const { opinion, selection } = entry;
    const { row } = opinion;
    let candidates = formats(entry);
    for (let n = 0; n < 2 && candidates.length; n++) {
      let best: Row | undefined;
      let most = 0;
      const contenders: CourtListenerTextFormat[] = [];
      for (const format of candidates) {
        const parsed = readColumn({
          type: opinion.type,
          row: { ...row, id: columnEditionId(row.id, format) },
          format,
          budget,
        });
        if (parsed.status === "over-limit") {
          return "over-limit";
        }
        if (parsed.status !== "parsed") {
          continue;
        }
        const score = added(index, spans(printed(parsed)));
        if (score > 0) {
          contenders.push(format);
        }
        if (score > most) {
          most = score;
          best = { opinion, units: parsed.text.units, selection: parsed };
        }
      }
      if (!best) {
        break;
      }
      if (
        !sameDecision(spans(printed(selection)), spans(printed(best.selection)))
      ) {
        return "columns hold different decisions";
      }
      editions.push(best);
      indexText(index, spans(textOf(best.units)));
      const chosen = best.selection.format;
      candidates = contenders.filter((format) => format !== chosen);
    }
  }
  return editions;
};

import type { Block } from "@stll/legal-ast/document-ast";

import { createTextBudget, type TextBudget, type TextUnit } from "./outcome";
import {
  COURTLISTENER_TEXT_FORMATS,
  type CourtListenerTextOpinion,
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
  const index = new Set<string>();
  indexText(index, long);
  let shared = 0;
  for (let i = width; i <= short.length; i++) {
    shared += Number(index.has(short.slice(i - width, i)));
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
  let tail = "";
  const show = (text: string) => {
    const joined = spans(tail + text);
    indexText(index, joined);
    tail = joined.slice(1 - width);
  };
  const formats = ({ opinion: { row }, selection }: Row) =>
    COURTLISTENER_TEXT_FORMATS.filter(
      (f) => f !== selection.format && row[f].trim() !== "",
    );
  if (!rows.some((r) => formats(r).length)) {
    return editions;
  }
  show(letters(blocks));
  for (const { units } of rows) {
    show(textOf(units));
  }
  for (const entry of rows) {
    const { opinion, selection } = entry;
    const { row } = opinion;
    const options = formats(entry).flatMap((format) => {
      // A qualified key keeps editions distinct even in readers keyed by row alone.
      const spent = createTextBudget();
      if (budget.recordRanges) {
        spent.recordRanges = true;
      }
      const parsed = readColumn({
        type: opinion.type,
        row: { ...row, id: `${row.id}:${format}` },
        format,
        budget: spent,
      });
      if (parsed.status !== "parsed") {
        return [];
      }
      const { units } = parsed.text;
      const edition = { opinion, units, selection: parsed };
      return [{ edition, spent, text: printed(edition.selection) }];
    });
    for (let n = 0; n < 2; n++) {
      let best;
      let most = 0;
      for (const option of options) {
        const score = added(index, spans(option.text));
        if (score > most) {
          most = score;
          best = option;
        }
      }
      if (!best) {
        break;
      }
      if (!sameDecision(spans(printed(selection)), spans(best.text))) {
        return "columns hold different decisions";
      }
      editions.push(best.edition);
      budget.blocks += best.spent.blocks;
      budget.domNodes += best.spent.domNodes;
      options.splice(options.indexOf(best), 1);
      show(textOf(best.edition.units));
    }
  }
  return editions;
};

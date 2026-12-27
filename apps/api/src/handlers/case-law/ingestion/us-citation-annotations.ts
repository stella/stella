// parser-output-unchanged: [case-law-citations] US reporter printings change document annotations only. These jurisdictions write no citation graph rows.
// parser-output-unchanged: [case-law-citations] list traversal preserves citation order and numeric bounds.
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
// parser-output-unchanged: [case-law-citations] Single-edition documents retain the same citation scopes, scan order and annotations.
// parser-output-unchanged: [case-law-reviews] Review extraction reads the same primary sections.
/**
 * Writes reporter occurrences into a document's inlines as citation
 * wrappers, changing structure and never characters.
 *
 * A reference may cross a formatting boundary (`<em>Id., </em>at 865`), so a
 * wrapper sits at the deepest container holding the whole span, and the
 * containers it cuts through are split into copies that keep their formatting.
 * Page anchors and other zero-width nodes on a span's edge stay outside it.
 * Wrappers already in the text are coalesced rather than nested: one crossing
 * a span dissolves into it, and its link survives only when every dissolved
 * wrapper agreed on one. A wrapper crossing no span keeps its place but loses
 * any target or pin, which only this pass writes.
 *
 * Each run is two ordered sweeps over its tree with widths computed once, so
 * the work is linear in its nodes and spans; each visit is charged to the
 * extraction's work budget.
 *
 * `plainTextOf`, block IDs and anchors are unchanged, and annotating an
 * annotated document with the same occurrences is the identity.
 */

import { panic, Result } from "better-result";

import {
  chargeWork,
  workBudgetExhausted,
} from "@stll/case-law-parsers/us-citation-scanner";
import type {
  CitationWorkBudget,
  UsCitationWorkBudgetError,
} from "@stll/case-law-parsers/us-citation-scanner";
import { pushEach } from "@stll/collections";
import { hasInlineChildren, plainTextOf } from "@stll/legal-ast/document-ast";
import type {
  Block,
  CitationDocument,
  DocumentAst,
  Inline,
  TableCell,
} from "@stll/legal-ast/document-ast";
import type { InlineCitation } from "@stll/legal-ast/inline";

import type { UsCitationOccurrence } from "@/api/handlers/case-law/ingestion/us-citation-occurrences";

type Span = {
  start: number;
  end: number;
  occurrence: UsCitationOccurrence;
  /** Links of the wrappers this span dissolved; `null` for an unlinked one. */
  hrefs: Set<string | null>;
};

type Sweep = {
  spans: readonly Span[];
  text: string;
  budget: CitationWorkBudget;
  widths: WeakMap<Inline, number>;
  /** The first span that may still overlap the node being visited. */
  next: number;
};

const widthOf = (sweep: Sweep, inline: Inline): number | null => {
  const cached = sweep.widths.get(inline);
  if (cached !== undefined) {
    return cached;
  }
  if (!chargeWork(sweep.budget, 1)) {
    return null;
  }
  let width = 0;
  if (inline.type === "text") {
    width = inline.text.length;
  } else if (inline.type === "line-break") {
    width = 1;
  } else if (hasInlineChildren(inline)) {
    for (const child of inline.children) {
      const childWidth = widthOf(sweep, child);
      if (childWidth === null) {
        return null;
      }
      width += childWidth;
    }
  }
  sweep.widths.set(inline, width);
  return width;
};

const withoutAnnotation = ({
  pin: _pin,
  target: _target,
  ...wrapper
}: InlineCitation): InlineCitation => wrapper;

/**
 * First sweep: dissolves every citation wrapper a span overlaps, recording
 * its link, and strips the annotation from every other wrapper. Spans are
 * visited in order, so the sweep never looks back at one it has passed.
 */
const dissolveWrappers = (
  sweep: Sweep,
  inlines: readonly Inline[],
  offset: number,
): Inline[] | null => {
  const out: Inline[] = [];
  let at = offset;
  for (const inline of inlines) {
    if (!chargeWork(sweep.budget, 1)) {
      return null;
    }
    const width = widthOf(sweep, inline);
    if (width === null) {
      return null;
    }
    const end = at + width;
    if (!hasInlineChildren(inline)) {
      out.push(inline);
      at = end;
      continue;
    }
    while ((sweep.spans[sweep.next]?.end ?? Number.POSITIVE_INFINITY) <= at) {
      sweep.next += 1;
    }
    // Every span still ahead ends after `at`, so each one starting before
    // `end` overlaps this wrapper.
    let crossed = false;
    if (inline.type === "citation" && end > at) {
      for (
        let index = sweep.next;
        (sweep.spans[index]?.start ?? end) < end;
        index += 1
      ) {
        crossed = true;
        sweep.spans[index]?.hrefs.add(inline.href ?? null);
      }
    }
    const children = dissolveWrappers(sweep, inline.children, at);
    if (children === null) {
      return null;
    }
    if (inline.type === "citation" && crossed) {
      pushEach(out, children);
    } else if (inline.type === "citation") {
      out.push({ ...withoutAnnotation(inline), children });
    } else {
      out.push({ ...inline, children });
    }
    at = end;
  }
  return out;
};

/**
 * Cuts a node at `point`, strictly inside it, copying each container on the
 * path. A zero-width node at the point goes to `zeroSide`.
 */
type Cut = { point: number; zeroSide: "left" | "right" };

const splitAt = (
  sweep: Sweep,
  inline: Inline,
  offset: number,
  cut: Cut,
): [Inline, Inline] | null => {
  const { point, zeroSide } = cut;
  if (inline.type === "text") {
    return [
      { ...inline, text: inline.text.slice(0, point - offset) },
      { ...inline, text: inline.text.slice(point - offset) },
    ];
  }
  if (!hasInlineChildren(inline)) {
    return panic("A node without width cannot hold a span edge");
  }
  const left: Inline[] = [];
  const right: Inline[] = [];
  let at = offset;
  for (const child of inline.children) {
    if (!chargeWork(sweep.budget, 1)) {
      return null;
    }
    const width = widthOf(sweep, child);
    if (width === null) {
      return null;
    }
    const end = at + width;
    if (end === at) {
      (at < point || (at === point && zeroSide === "left") ? left : right).push(
        child,
      );
    } else if (end <= point) {
      left.push(child);
    } else if (at >= point) {
      right.push(child);
    } else {
      const split = splitAt(sweep, child, at, cut);
      if (split === null) {
        return null;
      }
      const [head, tail] = split;
      left.push(head);
      right.push(tail);
    }
    at = end;
  }
  return [
    { ...inline, children: left },
    { ...inline, children: right },
  ];
};

const wrapperOf = (
  { text }: Sweep,
  span: Span,
  children: Inline[],
): InlineCitation => {
  const [href, ...others] = span.hrefs;
  const { occurrence } = span;
  return {
    type: "citation",
    cite: text.slice(span.start, span.end),
    ...(href !== undefined && href !== null && others.length === 0
      ? { href }
      : {}),
    children,
    target: occurrence.target,
    ...(occurrence.pin === undefined ? {} : { pin: occurrence.pin }),
  };
};

type ContainedSpans = {
  spans: readonly Span[];
  from: number;
  to: number;
  end: number;
};

const lastContainedSpan = ({
  spans,
  from,
  to,
  end,
}: ContainedSpans): number => {
  let last = from;
  while (last < to && (spans[last]?.end ?? end + 1) <= end) {
    last += 1;
  }
  return last;
};

/**
 * Second sweep over one level: spans `[from, to)` lie inside this level. A
 * span inside one container is wrapped within it; one crossing nodes of
 * this level is wrapped here, cutting the nodes on its edges.
 */
const wrapLevel = (
  sweep: Sweep,
  inlines: readonly Inline[],
  offset: number,
  [from, to]: readonly [number, number],
): Inline[] | null => {
  if (from === to) {
    return [...inlines];
  }
  const out: Inline[] = [];
  let index = 0;
  let carried: Inline | undefined;
  const take = (): Inline | undefined => {
    const node = carried ?? inlines[index];
    if (carried === undefined) {
      index += 1;
    }
    carried = undefined;
    return node;
  };
  let at = offset;
  let current = from;
  for (let node = take(); node !== undefined; node = take()) {
    if (!chargeWork(sweep.budget, 1)) {
      return null;
    }
    const span = current < to ? sweep.spans[current] : undefined;
    const width = widthOf(sweep, node);
    if (width === null) {
      return null;
    }
    const end = at + width;
    if (span === undefined || end === at || span.start >= end) {
      out.push(node);
      at = end;
      continue;
    }
    if (hasInlineChildren(node) && span.end <= end) {
      const last = lastContainedSpan({
        spans: sweep.spans,
        from: current,
        to,
        end,
      });
      const crossing = last < to ? sweep.spans[last] : undefined;
      if (crossing !== undefined && crossing.start < end) {
        const split = splitAt(sweep, node, at, {
          point: crossing.start,
          zeroSide: "left",
        });
        if (split === null) {
          return null;
        }
        const [head, tail] = split;
        if (hasInlineChildren(head)) {
          const children = wrapLevel(sweep, head.children, at, [current, last]);
          if (children === null) {
            return null;
          }
          out.push({ ...head, children });
        } else {
          out.push(head);
        }
        carried = tail;
        at = crossing.start;
      } else {
        const children = wrapLevel(sweep, node.children, at, [current, last]);
        if (children === null) {
          return null;
        }
        out.push({ ...node, children });
        at = end;
      }
      current = last;
      continue;
    }
    if (span.start > at) {
      const split = splitAt(sweep, node, at, {
        point: span.start,
        zeroSide: "left",
      });
      if (split === null) {
        return null;
      }
      const [head, tail] = split;
      out.push(head);
      carried = tail;
      at = span.start;
      continue;
    }
    const inside: Inline[] = [];
    for (let piece: Inline | undefined = node; ; piece = take()) {
      if (piece === undefined) {
        return panic("A span runs past the run that holds it");
      }
      if (!chargeWork(sweep.budget, 1)) {
        return null;
      }
      const pieceWidth = widthOf(sweep, piece);
      if (pieceWidth === null) {
        return null;
      }
      const pieceEnd = at + pieceWidth;
      if (pieceEnd > span.end) {
        const split = splitAt(sweep, piece, at, {
          point: span.end,
          zeroSide: "right",
        });
        if (split === null) {
          return null;
        }
        const [head, tail] = split;
        inside.push(head);
        carried = tail;
        at = span.end;
        break;
      }
      inside.push(piece);
      at = pieceEnd;
      // Zero-width nodes on the closing edge stay outside.
      if (at >= span.end) {
        break;
      }
    }
    out.push(wrapperOf(sweep, span, inside));
    current += 1;
  }
  return out;
};

const annotateRun = (
  budget: CitationWorkBudget,
  inlines: readonly Inline[],
  occurrences: readonly UsCitationOccurrence[],
): Inline[] | null => {
  const sweep: Sweep = {
    spans: occurrences.map((occurrence) => ({
      start: occurrence.start,
      end: occurrence.end,
      occurrence,
      hrefs: new Set<string | null>(),
    })),
    text: plainTextOf(inlines),
    budget,
    widths: new WeakMap(),
    next: 0,
  };
  const dissolved = dissolveWrappers(sweep, inlines, 0);
  if (dissolved === null) {
    return null;
  }
  return wrapLevel(sweep, dissolved, 0, [0, sweep.spans.length]);
};

const runKey = (blockId: string, cell: UsCitationOccurrence["cell"]): string =>
  cell === undefined
    ? blockId
    : `${blockId}\u0000${String(cell.row)}:${String(cell.column)}`;

/** What a run nothing was found in holds. */
const NO_OCCURRENCES: readonly UsCitationOccurrence[] = [];

/** A run holds occurrences only where one was found; the rest hold none. */
const occurrencesIn = (
  byRun: ReadonlyMap<string, UsCitationOccurrence[]>,
  key: string,
): readonly UsCitationOccurrence[] => byRun.get(key) ?? NO_OCCURRENCES;

const annotateBlock = (
  budget: CitationWorkBudget,
  block: Block,
  byRun: ReadonlyMap<string, UsCitationOccurrence[]>,
): Block | null => {
  switch (block.type) {
    case "heading":
    case "paragraph": {
      const inlines = annotateRun(
        budget,
        block.inlines,
        occurrencesIn(byRun, runKey(block.id, undefined)),
      );
      if (inlines === null) {
        return null;
      }
      return {
        ...block,
        inlines,
      };
    }
    case "table": {
      const rows: TableCell[][] = [];
      for (const [row, cells] of block.rows.entries()) {
        const annotatedCells: TableCell[] = [];
        for (const [column, cell] of cells.entries()) {
          const inlines = annotateRun(
            budget,
            cell.inlines,
            occurrencesIn(byRun, runKey(block.id, { row, column })),
          );
          if (inlines === null) {
            return null;
          }
          annotatedCells.push({ ...cell, inlines });
        }
        rows.push(annotatedCells);
      }
      return { ...block, rows };
    }
    case "image":
      return block;
    default: {
      block satisfies never;
      return panic("Unhandled block type");
    }
  }
};

/** Occurrences must be in source order, as the occurrence pass emits them. */
export const annotateUsCitations = (
  ast: CitationDocument<DocumentAst>,
  occurrences: readonly UsCitationOccurrence[],
  budgets:
    | CitationWorkBudget
    | { primary: CitationWorkBudget; editions: CitationWorkBudget },
): Result<DocumentAst, UsCitationWorkBudgetError> => {
  const byRun = new Map<string, UsCitationOccurrence[]>();
  for (const occurrence of occurrences) {
    const key = runKey(occurrence.blockId, occurrence.cell);
    const run = byRun.get(key);
    if (run === undefined) {
      byRun.set(key, [occurrence]);
    } else {
      run.push(occurrence);
    }
  }
  const { primary } = ast.parts();
  const state: { exhausted?: CitationWorkBudget } = {};
  const document = ast.mapBlocks((blocks) => {
    let budget: CitationWorkBudget;
    if ("primary" in budgets) {
      budget = blocks === primary ? budgets.primary : budgets.editions;
    } else {
      budget = budgets;
    }
    const output: Block[] = [];
    for (const block of blocks) {
      const annotated = state.exhausted
        ? null
        : annotateBlock(budget, block, byRun);
      if (annotated === null) {
        state.exhausted = budget;
        break;
      }
      output.push(annotated);
    }
    return output;
  });
  return state.exhausted
    ? Result.err(workBudgetExhausted(state.exhausted))
    : Result.ok(document);
};

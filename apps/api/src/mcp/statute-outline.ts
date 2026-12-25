import type { Block } from "@stll/legal-ast/document-ast";
import { annexDesignator } from "@stll/legal-ast/statute-anchor-scheme";
import type { StatuteAnchorScheme } from "@stll/legal-ast/statute-anchor-scheme";

import { servedBlockText } from "@/api/lib/legal-search/statute-text-gaps";

type StatuteOutlineHeading = {
  anchorId: string;
  level: number;
  text: string;
};

/** Headings a bounded outline left out, by kind. */
type StatuteOutlineOmitted = {
  /** Headings that enclose other headings: parts, titles, chapters. */
  divisions: number;
  /** Headings that enclose none: sections, articles, annexes. */
  provisions: number;
};

export type StatuteOutline = {
  outline: StatuteOutlineHeading[];
  /** Null when every heading is in `outline`. */
  outlineOmitted: StatuteOutlineOmitted | null;
};

type HeadingKind = "division" | "annex" | "provision";

/**
 * The heading blocks a consolidation carries, in document order, bounded by
 * `max`.
 *
 * A code runs to more sections than the bound, so a cut in document order
 * would hand back the first few hundred sections and none of the later
 * parts. The structure is kept instead: every division heading (one that
 * encloses another heading, whatever the publisher calls it) is kept before
 * any section, shallowest first, so the outline maps the whole act and names
 * where each part starts. Annexes come last in an act and are cited by
 * number, so they are kept next, up to half the bound and only in what the
 * divisions leave. Sections fill what is
 * left, in document order. The answer is still in document order and counts
 * what it left out of each kind.
 */
export const buildStatuteOutline = (
  blocks: readonly Block[],
  scheme: StatuteAnchorScheme,
  max: number,
): StatuteOutline => {
  const headings = blocks.flatMap((block) =>
    block.type === "heading"
      ? [
          {
            anchorId: block.anchorId,
            level: block.level,
            text: servedBlockText(block),
          },
        ]
      : [],
  );
  if (headings.length <= max) {
    return { outline: headings, outlineOmitted: null };
  }
  // A heading's descendants follow it directly in heading order, so a
  // heading encloses another exactly when the next heading sits deeper.
  const kinds = headings.map((heading, index): HeadingKind => {
    if (annexDesignator(scheme, heading.anchorId) !== null) {
      return "annex";
    }
    const next = headings[index + 1];
    return next !== undefined && next.level > heading.level
      ? "division"
      : "provision";
  });
  const indicesOf = (kind: HeadingKind): number[] =>
    kinds.flatMap((candidate, index) => (candidate === kind ? [index] : []));
  const levelOf = (index: number): number =>
    headings[index]?.level ?? Number.POSITIVE_INFINITY;

  const divisions = indicesOf("division")
    .toSorted((left, right) => levelOf(left) - levelOf(right) || left - right)
    .slice(0, max);
  const annexes = indicesOf("annex").slice(
    0,
    Math.min(Math.floor(max / 2), max - divisions.length),
  );
  const provisions = indicesOf("provision").slice(
    0,
    max - annexes.length - divisions.length,
  );
  const kept = new Set([...divisions, ...annexes, ...provisions]);
  const omittedOf = (included: (kind: HeadingKind) => boolean): number =>
    kinds.filter((kind, index) => included(kind) && !kept.has(index)).length;
  return {
    outline: headings.filter((_, index) => kept.has(index)),
    outlineOmitted: {
      divisions: omittedOf((kind) => kind === "division"),
      provisions: omittedOf((kind) => kind !== "division"),
    },
  };
};

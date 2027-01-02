import { panic } from "better-result";

// parser-output-unchanged: The marks of a part or an act speak for provision reads only; decision parsers call none of this module.
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
/**
 * Which blocks one provision owns, and which of them a citation shows.
 *
 * The rule lives here rather than beside a reader because two runtimes apply
 * it to the same document: the API narrows a stored AST down to a preview
 * payload, and the statute reader narrows the document it already holds.
 */
import { pushEach } from "@stll/collections";

import { settledAnchor } from "./applied-anchor.js";
import {
  resolveDocumentAnchor,
  resolveDocumentHeadingAnchor,
} from "./document-ast.js";
import type { AppliedAnchor, Block, HeadingBlock } from "./document-ast.js";
import { OBJECT_SIGN } from "./inline.js";
import type { TextGap } from "./inline.js";
import {
  anchorContinuesSubsection,
  anchorWithin,
  provisionAncestorAnchors,
  unfiledAnchor,
  wordingOwnerAnchor,
} from "./statute-anchor-scheme.js";
import type {
  StatuteAnchorNesting,
  StatuteAnchorScheme,
  StatuteBlocks,
} from "./statute-anchor-scheme.js";
import { blockGaps, concernsWholeAct, isWideGap } from "./text-gap.js";
import type { GapElsewhere } from "./text-gap.js";

const blocksOwnedByHeading = (
  blocks: readonly Block[],
  heading: HeadingBlock,
): Block[] | null => {
  const start = blocks.indexOf(heading);
  if (start === -1) {
    return null;
  }

  const owned: Block[] = [heading];
  for (const block of blocks.slice(start + 1)) {
    if (block.type === "heading" && block.level <= heading.level) {
      break;
    }
    owned.push(block);
  }
  return owned;
};

/** The heading a mark speaks under: its own, or the one it stands alone below. */
const headingMarked = (
  blocks: readonly Block[],
  marked: Block,
): HeadingBlock | null => {
  if (marked.type === "heading") {
    return marked;
  }
  if (marked.type !== "paragraph" || marked.plainText.trim() !== OBJECT_SIGN) {
    return null;
  }
  const above = blocks
    .slice(0, blocks.indexOf(marked))
    .findLast((block) => block.type === "heading");
  return above?.type === "heading" ? above : null;
};

type MarkedBlock = { block: Block; gaps: readonly TextGap[] };

type ActMarks = {
  /** Every block that marks missing words. */
  all: readonly MarkedBlock[];
  /** Those whose marks speak for more than their own place, with these alone. */
  wide: readonly MarkedBlock[];
};

const actMarksByBlocks = new WeakMap<readonly Block[], ActMarks>();

/**
 * Nearly every act has no mark, and a page reads many provisions of one act,
 * so an act is walked for its marks once.
 */
const actMarks = (blocks: readonly Block[]): ActMarks => {
  const known = actMarksByBlocks.get(blocks);
  if (known !== undefined) {
    return known;
  }
  const all = blocks.flatMap((block): MarkedBlock[] => {
    const gaps = blockGaps(block);
    return gaps.length === 0 ? [] : [{ block, gaps }];
  });
  const wide = all.flatMap(({ block, gaps }): MarkedBlock[] => {
    const wideGaps = gaps.filter(isWideGap);
    return wideGaps.length === 0 ? [] : [{ block, gaps: wideGaps }];
  });
  const marks = { all, wide };
  actMarksByBlocks.set(blocks, marks);
  return marks;
};

const placed = ({ block, gaps }: MarkedBlock): GapElsewhere[] =>
  gaps.map((gap) => ({ ...gap, anchorId: block.anchorId }));

/** The marks that speak for more than their own place, of an act shown whole. */
export const wideGapsOf = (blocks: readonly Block[]): GapElsewhere[] =>
  actMarks(blocks).wide.flatMap(placed);

/**
 * The marks outside `served` that speak for it all the same: of the whole
 * act, or of a part `served` lies in. A reader of one paragraph has to know
 * both. A part's mark in a heading, or alone in its block below one, speaks
 * for all the heading opens; beside other words it speaks for its block and
 * what is filed under it.
 */
export const gapsAround = (
  { blocks, scheme }: StatuteBlocks<Block>,
  served: readonly Block[],
): GapElsewhere[] => {
  const marks = actMarks(blocks).wide;
  if (marks.length === 0) {
    return [];
  }
  const stated = new Set(served);
  const liesIn = (marked: Block): boolean => {
    const heading = headingMarked(blocks, marked);
    return heading === null
      ? served.some(({ anchorId }) =>
          anchorWithin(scheme, { ancestor: marked.anchorId, anchor: anchorId }),
        )
      : (blocksOwnedByHeading(blocks, heading) ?? []).some((block) =>
          stated.has(block),
        );
  };
  return marks
    .filter(({ block }) => !stated.has(block))
    .flatMap(({ block, gaps }) =>
      placed({
        block,
        gaps: gaps.filter((gap) => concernsWholeAct(gap) || liesIn(block)),
      }),
    );
};

/**
 * What an act that does not print a provision says about it. `absent`: the
 * act does not have it. `unknown`: most of the act or a part is missing, and
 * the provision may be in what is missing. The gaps are every one the act
 * marks: a reader that states either answer states them too.
 */
export type ProvisionAbsence = {
  type: "absent" | "unknown";
  gaps: readonly GapElsewhere[];
};

/**
 * The one place that decides whether a provision an act does not print is
 * absent from it. Nothing else may say "absent", "repealed", "not yet" or
 * "added" of a provision. A mark at a heading says that words are missing
 * below it, not which: no number the act does not print can then be called
 * absent.
 */
export const provisionAbsence = (
  { blocks, scheme }: StatuteBlocks<Block>,
  anchorId: string,
): ProvisionAbsence => {
  const { all, wide } = actMarks(blocks);
  const open = wide.some(
    ({ block, gaps }) =>
      gaps.some(concernsWholeAct) ||
      headingMarked(blocks, block) !== null ||
      anchorWithin(scheme, { ancestor: block.anchorId, anchor: anchorId }),
  );
  return { type: open ? "unknown" : "absent", gaps: all.flatMap(placed) };
};

/**
 * The blocks a cited subdivision owns: itself, the subdivisions nested under
 * it and, for a subsection, the unnumbered wording that carries it on.
 *
 * Statute subdivisions are not headings, so their nesting lives in the anchor
 * path rather than in a level: `par_3-odst_2` owns `par_3-odst_2-pism_a`,
 * which in turn owns `par_3-odst_2-pism_d-bod_1`, as `paragraf-3.odsek-2`
 * owns `paragraf-3.odsek-2.pismeno-a`. Descendants follow their parent
 * contiguously, so the range ends at the first block that is neither — a
 * cited paragraph therefore runs from its number up to the next paragraph,
 * with its closing line, and a cited letter stops before that line.
 *
 * Unfiled wording (a bare `frag_…`) that sits between two blocks the cited
 * unit owns is the cited unit's own text, so the range runs through it rather
 * than ending there and dropping every block after it.
 */
export const blocksNestedUnder = <T extends Pick<Block, "anchorId">>(
  { blocks, scheme }: StatuteBlocks<T>,
  cited: T,
): T[] => {
  const start = blocks.indexOf(cited);
  if (start === -1) {
    return [cited];
  }

  const owns = (block: T) =>
    anchorWithin(scheme, {
      ancestor: cited.anchorId,
      anchor: block.anchorId,
    }) ||
    anchorContinuesSubsection(scheme, {
      anchor: block.anchorId,
      subsection: cited.anchorId,
    });

  const owned: T[] = [cited];
  let index = start + 1;
  while (index < blocks.length) {
    const block = blocks[index] ?? panic("Block index out of range");
    if (owns(block)) {
      owned.push(block);
      index += 1;
      continue;
    }
    if (!unfiledAnchor(scheme, block.anchorId)) {
      break;
    }
    // A run of unfiled wording belongs to the cited unit only when the unit
    // carries on after it.
    let end = index;
    while (
      end < blocks.length &&
      unfiledAnchor(scheme, (blocks[end] ?? panic("Block index")).anchorId)
    ) {
      end += 1;
    }
    const next = blocks[end];
    if (next === undefined || !owns(next)) {
      break;
    }
    pushEach(owned, blocks.slice(index, end));
    index = end;
  }
  return owned;
};

/** The complete block range owned by one provision heading. */
export const provisionBlocks = (
  statute: StatuteBlocks<Block>,
  anchorId: AppliedAnchor,
): Block[] | null => {
  const heading = resolveDocumentHeadingAnchor(statute, anchorId);
  return heading === null
    ? null
    : blocksOwnedByHeading(statute.blocks, heading);
};

type ProvisionPreviewTarget = {
  provisionAnchorId: AppliedAnchor;
  citedAnchorId: AppliedAnchor | undefined;
};

/**
 * The narrowest truthful wording for a citation preview: the cited unit and
 * everything it owns. A cited paragraph shows its letters, their points and
 * its unnumbered wording, a cited letter shows its points, a cited point
 * shows itself, and a cited
 * nested heading keeps its owned text. A provision-level citation shows the
 * provision body.
 */
export const provisionPreviewBlocks = (
  statute: StatuteBlocks<Block>,
  { provisionAnchorId, citedAnchorId }: ProvisionPreviewTarget,
): Block[] | null => {
  const provision = provisionBlocks(statute, provisionAnchorId);
  if (provision === null) {
    return null;
  }

  const owned = { blocks: provision, scheme: statute.scheme };
  const cited = resolveDocumentAnchor(
    owned,
    citedAnchorId ?? provisionAnchorId,
  );
  if (cited === null || cited.anchorId === provision.at(0)?.anchorId) {
    return provision.slice(1);
  }
  if (cited.type !== "heading") {
    return blocksNestedUnder(owned, cited);
  }
  return blocksOwnedByHeading(provision, cited);
};

/**
 * The heading a cited subdivision belongs to: `par_90-odst_5` is filed, cited
 * and versioned under `par_90`, `s1983/a/1` under `s1983`. The separator is
 * the citing country's scheme's, because a section number may itself carry
 * another one (`s2000e-2/a`). A flat scheme files every anchor under itself.
 * The subdivision stays the highlight target.
 */
export const provisionHeadingAnchor = (
  anchor: string,
  nesting: StatuteAnchorNesting,
): string => {
  switch (nesting.type) {
    case "nested":
      return anchor.split(nesting.separator)[0] ?? anchor;
    case "flat":
      return anchor;
    default:
      nesting satisfies never;
      return panic("Unhandled statute anchor nesting");
  }
};

/**
 * The heading in a statute an anchor is nested under: the longest heading
 * anchor the anchor continues in the publisher's scheme. Read off the
 * document, for a reader that holds the statute but not the citation that
 * named the anchor. Null when the anchor continues no heading.
 */
export const enclosingHeadingAnchor = (
  { blocks, scheme }: StatuteBlocks<Block>,
  anchor: AppliedAnchor,
): AppliedAnchor | null => {
  let enclosing: string | null = null;
  for (const block of blocks) {
    if (
      block.type === "heading" &&
      anchorWithin(scheme, { ancestor: block.anchorId, anchor }) &&
      (enclosing === null || block.anchorId.length > enclosing.length)
    ) {
      enclosing = block.anchorId;
    }
  }
  return enclosing === null ? null : settledAnchor(enclosing);
};

/**
 * The headings a provision sits under, outermost first, without the
 * provision's own heading: the part, title and division a reader needs to
 * place a section quoted out of its statute.
 */
export const provisionHeadingChain = (
  statute: StatuteBlocks<Block>,
  anchorId: AppliedAnchor,
): HeadingBlock[] | null => {
  const heading = resolveDocumentHeadingAnchor(statute, anchorId);
  if (heading === null) {
    return null;
  }

  const { blocks } = statute;
  const start = blocks.indexOf(heading);
  if (start === -1) {
    return null;
  }

  const chain: HeadingBlock[] = [];
  let depth = heading.level;
  for (let index = start - 1; index >= 0 && depth > 1; index -= 1) {
    const block = blocks[index];
    if (block?.type !== "heading" || block.level >= depth) {
      continue;
    }
    chain.push(block);
    depth = block.level;
  }

  return chain.toReversed();
};

type UnfiledGoverningOptions = {
  provision: readonly Block[];
  scheme: StatuteAnchorScheme;
  inRange: ReadonlySet<Block>;
  rangeEnd: number;
  ancestors: ReadonlySet<string>;
};

/**
 * Bare `frag_…` wording, which states no owner, read by where it stands: a
 * run right after an ancestor's own block leads that ancestor in; a run
 * right after the cited unit's range, or after the last block an ancestor
 * owns, closes it.
 */
const unfiledGoverningWording = ({
  provision,
  scheme,
  inRange,
  rangeEnd,
  ancestors,
}: UnfiledGoverningOptions): Map<Block, GoverningWordingPosition> => {
  const governing = new Map<Block, GoverningWordingPosition>();
  const blockAt = (at: number) =>
    provision[at] ?? panic("Block index out of range");
  const unfiledOutsideRange = (block: Block) =>
    !inRange.has(block) && unfiledAnchor(scheme, block.anchorId);
  const withinAncestor = (block: Block, ancestor: string) =>
    block.anchorId === ancestor ||
    anchorWithin(scheme, { ancestor, anchor: block.anchorId });

  let index = 1;
  while (index < provision.length) {
    if (!unfiledOutsideRange(blockAt(index))) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < provision.length && unfiledOutsideRange(blockAt(end))) {
      end += 1;
    }
    const before = blockAt(index - 1);
    const after = provision[end];
    const leadsIn =
      before === provision[0] ||
      (ancestors.has(before.anchorId) && before.type !== "heading");
    const closesCited = index - 1 === rangeEnd;
    const closesAncestor = [...ancestors].some(
      (ancestor) =>
        withinAncestor(before, ancestor) &&
        (after === undefined || !withinAncestor(after, ancestor)),
    );
    if (leadsIn || closesCited || closesAncestor) {
      for (const block of provision.slice(index, end)) {
        governing.set(block, leadsIn && !closesCited ? "lead-in" : "closing");
      }
    }
    index = end;
  }
  return governing;
};

/** Where governing wording sits against the unit it governs. */
export const GOVERNING_WORDING_POSITIONS = ["lead-in", "closing"] as const;

export type GoverningWordingPosition =
  (typeof GOVERNING_WORDING_POSITIONS)[number];

export type GoverningWording<T> = {
  block: T;
  position: GoverningWordingPosition;
};

type GoverningWordingTarget = {
  provisionAnchorId: AppliedAnchor;
  citedAnchorId: AppliedAnchor;
};

/**
 * The wording outside a cited subdivision that governs it: the lead-in of
 * every unit it is nested in (`(1) Přestupku se dopustí ten, kdo`, `Pro účely
 * tohoto zákona se rozumí`) and the closing text after their lists (`Pro
 * posouzení … není podstatná délka výkonu`). A read of one letter that
 * returned only the letter would state a rule its parent qualifies, so every
 * read of a subdivision carries this beside its own text, and no wording a
 * parent files around the cited unit is left out silently.
 *
 * Wording is matched to the units it governs by the path the publisher files
 * it under: an ancestor's own block, and unnumbered wording filed under an
 * ancestor (`par_5-frag_6062863`). Rows parsed before that filing existed
 * carry bare `frag_…` anchors, which state no owner; a run of them is read by
 * where it stands instead: right after an ancestor's own block it is that
 * ancestor's lead-in, right after the cited unit's range or after the last
 * block an ancestor owns it is closing text. Empty for a whole provision,
 * which already holds all of its wording.
 */
export const governingWording = (
  statute: StatuteBlocks<Block>,
  { provisionAnchorId, citedAnchorId }: GoverningWordingTarget,
): GoverningWording<Block>[] => {
  const provision = provisionBlocks(statute, provisionAnchorId);
  if (provision === null) {
    return [];
  }
  const owned = { blocks: provision, scheme: statute.scheme };
  const cited = resolveDocumentAnchor(owned, citedAnchorId);
  if (cited === null || cited.anchorId === provision.at(0)?.anchorId) {
    return [];
  }
  const range =
    cited.type === "heading"
      ? (blocksOwnedByHeading(provision, cited) ?? [cited])
      : blocksNestedUnder(owned, cited);
  const inRange = new Set<Block>(range);
  const citedAt = provision.indexOf(cited);
  const rangeEnd = citedAt + range.length - 1;
  const ancestors = new Set(
    provisionAncestorAnchors(statute.scheme, {
      anchor: cited.anchorId,
      provision: provisionAnchorId,
    }),
  );
  const { scheme } = statute;

  const governing = new Map<Block, GoverningWordingPosition>();
  const positionOf = (index: number): GoverningWordingPosition =>
    index < citedAt ? "lead-in" : "closing";

  for (const [index, block] of provision.entries()) {
    if (inRange.has(block) || block.type === "heading") {
      continue;
    }
    if (ancestors.has(block.anchorId)) {
      governing.set(block, "lead-in");
      continue;
    }
    const owner = wordingOwnerAnchor(scheme, block.anchorId);
    if (owner !== null && ancestors.has(owner)) {
      governing.set(block, positionOf(index));
    }
  }

  for (const [block, position] of unfiledGoverningWording({
    provision,
    scheme,
    inRange,
    rangeEnd,
    ancestors,
  })) {
    governing.set(block, position);
  }

  return provision.flatMap((block) => {
    const position = governing.get(block);
    return position === undefined ? [] : [{ block, position }];
  });
};

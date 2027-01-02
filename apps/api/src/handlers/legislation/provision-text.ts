import { panic } from "better-result";

import type {
  AppliedAnchor,
  Block,
  ProvisionWording,
} from "@stll/legal-ast/document-ast";
import { resolveDocumentAnchor } from "@stll/legal-ast/document-ast";
import {
  enclosingHeadingAnchor,
  gapsAround,
  governingWording,
  provisionBlocks,
  provisionPreviewBlocks,
} from "@stll/legal-ast/provision-preview";
import type { GoverningWordingPosition } from "@stll/legal-ast/provision-preview";
import {
  appliedAnchor,
  printedAnchor,
} from "@stll/legal-ast/provision-wording";
import type {
  ProvisionOnDay,
  WordingUndeterminedReason,
} from "@stll/legal-ast/provision-wording";
import { unfiledAnchor } from "@stll/legal-ast/statute-anchor-scheme";
import type { StatuteBlocks } from "@stll/legal-ast/statute-anchor-scheme";
import {
  blockGaps,
  isWideGap,
  joinTextsWithGaps,
  lawBlockText,
  trimTextWithGaps,
  wideGapsFirst,
} from "@stll/legal-ast/text-gap";
import type {
  GapElsewhere,
  PlacedGap,
  TextWithGaps,
} from "@stll/legal-ast/text-gap";

import { LIMITS } from "@/api/lib/limits";

type SubdivisionTarget = {
  provisionAnchorId: AppliedAnchor;
  citedAnchorId: AppliedAnchor;
};

/**
 * The blocks one subdivision anchor owns and those of the provision it is
 * filed under, or null when that provision does not carry it.
 *
 * `provisionPreviewBlocks` narrows to the whole provision body when the cited
 * anchor resolves to nothing, which is the right answer for a hover preview
 * and the wrong one for a caller asking for that subdivision: it would return
 * neighbouring text under an anchor the consolidation never had. So the
 * anchor is resolved first, and only a resolved one is narrowed.
 */
const subdivisionBlocks = (
  statute: StatuteBlocks<Block>,
  { provisionAnchorId, citedAnchorId }: SubdivisionTarget,
): { owned: readonly Block[]; provision: readonly Block[] } | null => {
  const provision = provisionBlocks(statute, provisionAnchorId);
  if (
    provision === null ||
    resolveDocumentAnchor(
      { blocks: provision, scheme: statute.scheme },
      citedAnchorId,
    ) === null
  ) {
    return null;
  }

  const owned = provisionPreviewBlocks(statute, {
    provisionAnchorId,
    citedAnchorId,
  });
  return owned === null ? null : { owned, provision };
};

/**
 * The heading whose range holds a block: the nearest heading above it, since
 * no heading stands between the two to close that range. How a block whose
 * anchor continues no heading's path (an unfiled `frag_…`) is still read
 * under the provision it is printed in.
 */
const headingHolding = (
  statute: StatuteBlocks<Block>,
  block: Block,
): AppliedAnchor | null => {
  const heading = statute.blocks
    .slice(0, Math.max(statute.blocks.indexOf(block), 0))
    .findLast((candidate) => candidate.type === "heading");
  return heading === undefined ? null : printedAnchor(heading);
};

/** Where a subdivision's governing wording sits, as a reader states it. */
type ProvisionGoverningText = {
  anchor: string;
  position: GoverningWordingPosition;
  body: TextWithGaps<PlacedGap>;
};

/** Words missing outside the texts of a reading. */
type OtherGaps = {
  /** Marks that speak for the text read: of the act, or of a part it lies in. */
  around: GapElsewhere[];
  /** The rest of the provision the read sits under: they leave the text whole. */
  beside: GapElsewhere[];
};

export type ProvisionReading = {
  /** The text with its gaps: no caller hands on a bare sign unexplained. */
  body: TextWithGaps<PlacedGap>;
  /** What a reader has to know beside the gaps of `body` and `governing`. */
  otherGaps: OtherGaps;
  /**
   * The anchor whose text was read: the wording that applies on the day, by
   * the anchor it is printed under. A link to the read opens here.
   */
  anchor: AppliedAnchor;
  /**
   * The heading the read sits under: the anchor itself for a whole
   * provision, the provision a subdivision is filed or printed under
   * otherwise. Where a caller places the read in the act's structure.
   */
  provisionAnchor: AppliedAnchor;
  /**
   * Wording outside the cited subdivision that governs it: the lead-in of
   * each unit it is nested in and the closing text after their lists. Empty
   * for a whole provision.
   */
  governing: ProvisionGoverningText[];
  /**
   * Whether governing wording past `LIMITS.legislationGoverningTextMax`
   * entries was left out, so a reader is told rather than handed a silent
   * cut.
   */
  governingTruncated: boolean;
};

const joinedText = (blocks: readonly Block[]): TextWithGaps<PlacedGap> =>
  joinTextsWithGaps(
    blocks
      .map((block) => trimTextWithGaps(lawBlockText(block)))
      .filter(({ gaps, text }) => text.length > 0 || gaps.length > 0),
    "\n",
  );

/**
 * Every gap that touches the text of a reading: the marks in it, and those
 * outside that speak for it. A text is whole only where there is none.
 */
export const gapsTouching = ({
  body,
  governing,
  otherGaps,
}: Pick<ProvisionReading, "body" | "governing" | "otherGaps">): (
  PlacedGap | GapElsewhere
)[] => [
  ...otherGaps.around,
  ...body.gaps,
  ...governing.flatMap((unit) => unit.body.gaps),
];

/** The gaps outside the texts of a reading, as an answer lists them. */
export const otherGapList = ({ around, beside }: OtherGaps): GapElsewhere[] =>
  wideGapsFirst([...around, ...beside]);

const gapsIn = (blocks: readonly Block[]): GapElsewhere[] =>
  blocks.flatMap((block) =>
    blockGaps(block).map((gap) => ({ ...gap, anchorId: block.anchorId })),
  );

const gapKey = ({ anchorId, kind }: GapElsewhere): string =>
  JSON.stringify([anchorId, kind]);

/** The gaps a read of `served` out of `section` leaves unstated. */
const gapsBeside = (
  statute: StatuteBlocks<Block>,
  section: readonly Block[],
  served: readonly Block[],
): OtherGaps => {
  const stated = new Set(served);
  const around = gapsAround(statute, served);
  const known = new Set(around.map(gapKey));
  return {
    around,
    beside: gapsIn(section.filter((block) => !stated.has(block))).filter(
      (gap) => !known.has(gapKey(gap)),
    ),
  };
};

/**
 * The text one anchor owns, with the wording that governs it.
 *
 * A provision heading (`par_1729`) owns its heading plus every block that
 * follows until a heading at the same or a shallower level opens the next
 * provision. Nested subdivisions stay inside, which is what a reader
 * comparing two consolidations of a section expects to see.
 *
 * A subdivision (`par_1729-odst_1`, `paragraf-36.pismeno-a`) owns itself, the
 * subdivisions nested under it and, for a subsection, the unnumbered wording
 * that carries it on. Both spellings are addressable because
 * both are what a citation names. The narrowing rule and the anchor grammar
 * are the shared ones in `@stll/legal-ast`, read through the publisher's
 * scheme, rather than a second reading of the path here. A subdivision's
 * reading also carries the wording of the units around it that governs it
 * (`governingWording`), so a read of one letter never silently drops the
 * sentence its parent closes the list with.
 *
 * Every block is readable by its own anchor: unfiled wording, whose anchor
 * continues no heading's path, is read under the heading it is printed in.
 *
 * Returns null when the consolidation carries no such anchor, which is how an
 * unknown anchor is told apart from a provision that exists and is empty. An
 * anchor in another publisher's grammar continues no heading, so it reads as
 * absent too.
 */
const readSettled = (
  statute: StatuteBlocks<Block>,
  anchorId: AppliedAnchor,
): ProvisionReading | null => {
  // A provision heading first, because that is what the anchor usually is and
  // a heading anchor may itself contain a separator (`sec-1-a`): the anchor
  // grammar is not a reliable way to tell the two apart, but the document is.
  const whole = provisionBlocks(statute, anchorId);
  if (whole !== null) {
    return {
      body: joinedText(whole),
      otherGaps: gapsBeside(statute, whole, whole),
      anchor: anchorId,
      provisionAnchor: printedAnchor(
        whole.at(0) ?? panic("A provision's blocks open with its heading"),
      ),
      governing: [],
      governingTruncated: false,
    };
  }
  // The block the anchor names, by its own anchor or by a unique tail of it
  // (`frag_6070235` for `par_5-pism_e-frag_6070235`).
  const cited = resolveDocumentAnchor(statute, anchorId);
  if (cited === null) {
    return null;
  }
  const provisionAnchorId =
    enclosingHeadingAnchor(statute, printedAnchor(cited)) ??
    (unfiledAnchor(statute.scheme, cited.anchorId)
      ? headingHolding(statute, cited)
      : null);
  if (provisionAnchorId === null) {
    return null;
  }
  const target = {
    provisionAnchorId,
    citedAnchorId: printedAnchor(cited),
  };
  const subdivision = subdivisionBlocks(statute, target);
  if (subdivision === null) {
    return null;
  }
  const { owned, provision } = subdivision;
  const governingUnits = governingWording(statute, target);
  const governingAll = governingUnits.flatMap(({ block, position }) => {
    const body = trimTextWithGaps(lawBlockText(block));
    return body.text === "" && body.gaps.length === 0
      ? []
      : [{ anchor: block.anchorId, position, body, block }];
  });
  const governing = governingAll.slice(0, LIMITS.legislationGoverningTextMax);
  return {
    body: joinedText(owned),
    otherGaps: gapsBeside(statute, provision, [
      ...owned,
      ...governing.map(({ block }) => block),
    ]),
    anchor: anchorId,
    provisionAnchor: provisionAnchorId,
    governing: governing.map(({ anchor, body, position }) => ({
      anchor,
      position,
      body,
    })),
    governingTruncated:
      governingAll.length > LIMITS.legislationGoverningTextMax,
  };
};

type PrintedReading = {
  /** The date this wording states for itself; null where it states none. */
  wording: ProvisionWording | null;
  reading: ProvisionReading;
};

export type ProvisionRead =
  | {
      type: "found";
      reading: ProvisionReading;
      /** Null for a provision not printed in dated wordings. */
      wording: ProvisionWording | null;
    }
  /** The dates the wordings state settle on none of them for the day. */
  | {
      type: "undetermined";
      reason: WordingUndeterminedReason;
      /** Every wording the consolidation prints, in its order. */
      printed: readonly [PrintedReading, ...PrintedReading[]];
    }
  | { type: "absent" };

/**
 * A provision by its number, on a day (see `readSettled` for what an anchor
 * owns). A consolidation may print it in several wordings, each from or until
 * a day; where their dates name none for this one, every wording is returned
 * with its date and none is singled out.
 */
export const readProvision = (
  statute: StatuteBlocks<Block>,
  provision: ProvisionOnDay,
): ProvisionRead => {
  const named = appliedAnchor(statute, provision);
  switch (named.type) {
    case "applied": {
      const reading = readSettled(statute, named.anchorId);
      return reading === null
        ? { type: "absent" }
        : { type: "found", reading, wording: named.wording };
    }
    case "undetermined": {
      const [first, ...others] = named.printed.flatMap(
        ({ anchorId, wording }) => {
          const reading = readSettled(statute, anchorId);
          return reading === null ? [] : [{ wording, reading }];
        },
      );
      return first === undefined
        ? { type: "absent" }
        : {
            type: "undetermined",
            reason: named.reason,
            printed: [first, ...others],
          };
    }
    default:
      named satisfies never;
      return panic("Unhandled anchor on a day");
  }
};

/**
 * Everything a consolidation prints under a number, for a reader who compares
 * consolidations with each other: the wording of the day, or, where the day
 * settles on none, all of them in printed order.
 */
export const everyPrintedReading = (
  read: ProvisionRead,
): ProvisionReading | null => {
  switch (read.type) {
    case "found":
      return read.reading;
    case "absent":
      return null;
    case "undetermined": {
      const readings = read.printed.map(({ reading }) => reading);
      const body = joinTextsWithGaps(
        readings.map(({ body: part }) => part),
        "\n",
      );
      const allGoverning = readings.flatMap(({ governing }) => governing);
      const governing = allGoverning.slice(
        0,
        LIMITS.legislationGoverningTextMax,
      );
      const cutGoverning = allGoverning.slice(
        LIMITS.legislationGoverningTextMax,
      );
      // A block printed in any wording's body or kept governing text is
      // already accounted for there and must not also be counted as elsewhere.
      const statedAnchors = new Set(
        [
          ...body.gaps.map(({ anchorId }) => anchorId),
          ...governing.flatMap(({ body: part }) =>
            part.gaps.map(({ anchorId }) => anchorId),
          ),
        ].filter((anchorId): anchorId is string => anchorId !== null),
      );
      // Each reading emits an unprinted block's gaps of one kind in reading
      // order, so `(anchorId, kind, ordinal)` identifies one gap without
      // collapsing two distinct gaps that carry the same fields.
      const seen = new Set<string>();
      const unstated = (gaps: readonly GapElsewhere[]): GapElsewhere[] => {
        const ordinals = new Map<string, number>();
        return gaps.filter((gap) => {
          if (gap.anchorId === null) {
            return true;
          }
          if (statedAnchors.has(gap.anchorId)) {
            return false;
          }
          const block = gapKey(gap);
          const ordinal = ordinals.get(block) ?? 0;
          ordinals.set(block, ordinal + 1);
          const key = `${block}${String(ordinal)}`;
          if (seen.has(key)) {
            return false;
          }
          seen.add(key);
          return true;
        });
      };
      const cut = cutGoverning.flatMap(({ body: part }) =>
        unstated(part.gaps.map(({ at: _at, ...gap }) => gap)),
      );
      // A mark that speaks for one of the wordings speaks for what is read.
      const around = [
        ...readings.flatMap((reading) => unstated(reading.otherGaps.around)),
        ...cut.filter(isWideGap),
      ];
      const otherGaps: OtherGaps = {
        around,
        beside: [
          ...readings.flatMap((reading) => unstated(reading.otherGaps.beside)),
          ...cut.filter((gap) => !isWideGap(gap)),
        ],
      };
      return {
        ...read.printed[0].reading,
        body,
        otherGaps,
        governing,
        governingTruncated:
          readings.some(({ governingTruncated }) => governingTruncated) ||
          allGoverning.length > LIMITS.legislationGoverningTextMax,
      };
    }
    default:
      read satisfies never;
      return panic("Unhandled provision read");
  }
};

/**
 * The whole provision each wording of a read stands in: what is said about a
 * subdivision's text is decided on all of its provision. The act answers for a
 * provision its anchor does not find again.
 */
export const readProvisionBlocks = (
  statute: StatuteBlocks<Block>,
  read: ProvisionRead,
): readonly Block[] => {
  switch (read.type) {
    case "absent":
      return [];
    case "found":
      return (
        provisionBlocks(statute, read.reading.provisionAnchor) ?? statute.blocks
      );
    case "undetermined":
      return read.printed.flatMap(
        ({ reading }) =>
          provisionBlocks(statute, reading.provisionAnchor) ?? statute.blocks,
      );
    default:
      read satisfies never;
      return panic("Unhandled provision read");
  }
};

/** The text one anchor owns; see `readProvision`. */
export const extractProvisionText = (
  statute: StatuteBlocks<Block>,
  provision: ProvisionOnDay,
): string | null =>
  everyPrintedReading(readProvision(statute, provision))?.body.text ?? null;

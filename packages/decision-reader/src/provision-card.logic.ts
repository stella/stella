import { blocksNestedUnder } from "@stll/legal-ast/provision-preview";
import type { StatuteAnchorScheme } from "@stll/legal-ast/statute-anchor-scheme";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  lacksCitedPart,
  printedWordingDates,
} from "./printed-wording-date.logic";
import type { PrintedWordingDate } from "./printed-wording-date.logic";
import type {
  CitedProvisionTarget,
  ProvisionPreviewData,
} from "./reader-types";

type ProvisionInVersionKey = {
  anchor: string;
  /** ISO day the provision is read for. */
  day: string;
  documentId: string;
};

const comparable = (text: string): string =>
  normalizeUnicode(text, "NFC")
    .toLocaleLowerCase()
    .replaceAll(/\s+/gu, " ")
    .trim();

type ProvisionTrailInput = {
  /** The card's own name for the provision: the citation as written. */
  label: string;
  /** The act, then the part, chapter and division the provision sits under. */
  places: readonly string[];
};

/**
 * Where a cited provision sits, minus what its label already says: a citation
 * that names its act ("§ 2 zákona č. 89/2012 Sb.") does not repeat the act
 * under it, and a heading the label spells out is not shown twice. Empty when
 * nothing is left to add, so the card shows no line for it.
 */
export const informativeProvisionTrail = ({
  label,
  places,
}: ProvisionTrailInput): string[] => {
  const name = comparable(label);
  const seen = new Set<string>();
  const trail: string[] = [];
  for (const place of places) {
    const text = comparable(place);
    if (text === "" || seen.has(text) || name.includes(text)) {
      continue;
    }
    seen.add(text);
    trail.push(place.trim());
  }
  return trail;
};

/** The subdivision a citation names, or the provision heading itself. */
const citedAnchor = ({ payload }: CitedProvisionTarget): string =>
  payload.highlightAnchorId ?? payload.anchorId;

const citesWholeProvision = (target: CitedProvisionTarget): boolean =>
  citedAnchor(target) === target.payload.anchorId;

const provisionInVersion = ({
  document,
  payload,
}: CitedProvisionTarget): ProvisionInVersionKey => ({
  anchor: payload.anchorId,
  day: payload.wording.day,
  documentId: document.id,
});

const isSameProvisionInVersion = (
  left: ProvisionInVersionKey,
  right: ProvisionInVersionKey,
): boolean =>
  left.anchor === right.anchor &&
  left.documentId === right.documentId &&
  left.day === right.day;

type ProvisionCitation = { id: string; target: CitedProvisionTarget };

/**
 * One paragraph's card for one provision in one consolidation, with every
 * distinct part of it the paragraph cites, in citation order. `id` is the
 * first citation's, stable while the paragraph is.
 */
export type ProvisionCardCitations = {
  /** Every citation the card stands for, repeats included, in text order. */
  citationIds: string[];
  citations: CitedProvisionTarget[];
  id: string;
  provision: ProvisionInVersionKey;
};

/**
 * A paragraph that cites one provision several times gets one card for it:
 * citations of the same provision in the same applied consolidation share a
 * card, a repeated citation of the same part adds nothing, and a citation of
 * another part adds that part. The same provision applied in another
 * consolidation is another wording, so it keeps a card of its own.
 */
export const provisionCardsOf = (
  citations: readonly ProvisionCitation[],
): ProvisionCardCitations[] => {
  const cards: ProvisionCardCitations[] = [];
  for (const { id, target } of citations) {
    const provision = provisionInVersion(target);
    const card = cards.find((candidate) =>
      isSameProvisionInVersion(candidate.provision, provision),
    );
    if (card === undefined) {
      cards.push({ citationIds: [id], citations: [target], id, provision });
      continue;
    }
    card.citationIds.push(id);
    if (
      card.citations.some((cited) => citedAnchor(cited) === citedAnchor(target))
    ) {
      continue;
    }
    card.citations.push(target);
  }
  return cards;
};

/** How much of its provision a card's citations name. */
export const PROVISION_CARD_SCOPE = {
  /** Some citation names the whole provision: there is nothing more to show. */
  whole: "whole",
  /** Every citation names a part: the rest of the provision folds away. */
  parts: "parts",
} as const;

type ProvisionCardScope =
  (typeof PROVISION_CARD_SCOPE)[keyof typeof PROVISION_CARD_SCOPE];

export const provisionCardScope = (
  citations: readonly CitedProvisionTarget[],
): ProvisionCardScope =>
  citations.some(citesWholeProvision)
    ? PROVISION_CARD_SCOPE.whole
    : PROVISION_CARD_SCOPE.parts;

/** Each distinct label once, in citation order. */
export const provisionCardLabels = (
  citations: readonly CitedProvisionTarget[],
): string[] => [
  ...new Set(citations.map(({ payload }) => payload.provisionLabel)),
];

type ProvisionWordingBlock = ProvisionPreviewData["blocks"][number];

export type CitedWording = {
  target: CitedProvisionTarget;
  /** Undefined while the citation's wording has not been read yet. */
  wording: ProvisionPreviewData | null | undefined;
};

/** A read answers with wording only when it contains text blocks. */
const hasProvisionWording = (
  wording: CitedWording["wording"],
): wording is ProvisionPreviewData =>
  wording !== null && wording !== undefined && wording.blocks.length > 0;

/** The card says which part is missing instead of marking the rest as cited. */
const missesCitedPart = (
  target: CitedProvisionTarget,
  wording: ProvisionPreviewData,
): boolean => !citesWholeProvision(target) && lacksCitedPart(wording);

/**
 * What a card quotes before the reader asks for the whole provision. Every
 * block in it is wording some citation names; `cited` marks the blocks a
 * citation of a part names, so a card quoting a whole provision still shows
 * which parts the paragraph pointed at.
 */
export type ProvisionCardPassage =
  | { type: "pending" }
  | {
      type: "passage";
      blocks: ProvisionWordingBlock[];
      cited: ReadonlySet<string>;
      dates: ReadonlyMap<string, PrintedWordingDate>;
      language: string | null;
      /** Words missing in the act or the part around the quoted blocks. */
      gapsAround: NonNullable<ProvisionPreviewData["otherGaps"]>;
      /** Distinct labels of quoted citations with no wording or no text blocks. */
      unavailable: string[];
    };

/** How a run of quoted wording relates to the paragraph's citations. */
export const PROVISION_WORDING_EMPHASIS = {
  /** Wording the paragraph cites, set off from the context around it. */
  cited: "cited",
  /** Wording drawn without emphasis: context, or a quote that is all cited. */
  plain: "plain",
} as const;

type ProvisionWordingEmphasis =
  (typeof PROVISION_WORDING_EMPHASIS)[keyof typeof PROVISION_WORDING_EMPHASIS];

export type ProvisionWordingRun = {
  blocks: ProvisionWordingBlock[];
  emphasis: ProvisionWordingEmphasis;
};

/**
 * The quoted wording as consecutive runs, each set as one unit: a cited
 * paragraph and the letters under it are one quotation, never a stack of
 * separately marked items. A mark only means something beside wording that
 * is not cited, so a passage quoting nothing but cited wording is one plain
 * run, and the card around it is the quotation's only frame.
 */
export const provisionWordingRuns = (
  blocks: readonly ProvisionWordingBlock[],
  cited: ReadonlySet<string>,
): ProvisionWordingRun[] => {
  const marks =
    blocks.some((block) => cited.has(block.id)) &&
    blocks.some((block) => !cited.has(block.id));
  const runs: ProvisionWordingRun[] = [];
  for (const block of blocks) {
    const emphasis =
      marks && cited.has(block.id)
        ? PROVISION_WORDING_EMPHASIS.cited
        : PROVISION_WORDING_EMPHASIS.plain;
    const last = runs.at(-1);
    if (last?.emphasis === emphasis) {
      last.blocks.push(block);
      continue;
    }
    runs.push({ blocks: [block], emphasis });
  }
  return runs;
};

/** What the host's full-provision read answered. */
export type FullProvisionRead = {
  isPending: boolean;
  /** Null while unread, and when the read failed or found nothing. */
  whole: ProvisionPreviewData | null;
};

export type FullProvisionOutcome =
  | { type: "pending" }
  | { type: "text"; wording: ProvisionPreviewData }
  | { type: "unavailable" };

export const fullProvisionOutcome = ({
  isPending,
  whole,
}: FullProvisionRead): FullProvisionOutcome => {
  if (isPending) {
    return { type: "pending" };
  }
  return hasProvisionWording(whole)
    ? { type: "text", wording: whole }
    : { type: "unavailable" };
};

/**
 * A whole provision's read, with the scheme its publisher's anchors nest in:
 * a cited part owns the blocks its anchor path holds.
 */
type FullProvisionWording = {
  scheme: StatuteAnchorScheme;
  wording: ProvisionPreviewData | null;
};

/**
 * The quoted passage of one card. A whole-provision citation quotes the
 * provision as it stands; otherwise the parts follow each other in citation
 * order, a block two of them share drawn once. Pending until every citation
 * has its answer, so the passage never reflows part by part. Unavailable
 * parts (null or empty previews) keep their distinct labels in citation order.
 * When a whole provision is cited, only its wording determines availability.
 * A successful full read supplies the displayed blocks and resolves each cited
 * part by its anchor, preserving notices for parts that read still lacks.
 */
export const provisionCardPassage = (
  wordings: readonly CitedWording[],
  fullWording: FullProvisionWording | null = null,
): ProvisionCardPassage => {
  if (wordings.some(({ wording }) => wording === undefined)) {
    return { type: "pending" };
  }
  const fullRead =
    fullWording !== null && hasProvisionWording(fullWording.wording)
      ? { scheme: fullWording.scheme, wording: fullWording.wording }
      : null;
  const resolved =
    fullRead === null
      ? wordings
      : wordings.map(({ target }) => {
          if (citesWholeProvision(target)) {
            return { target, wording: fullRead.wording };
          }
          // The read prints the provision under the anchor of the wording
          // that applies, its parts under it.
          const anchor = `${fullRead.wording.anchorId}${citedAnchor(target).slice(target.payload.anchorId.length)}`;
          const block = fullRead.wording.blocks.find(
            (candidate) => candidate.anchorId === anchor,
          );
          return {
            target,
            wording:
              block === undefined
                ? null
                : {
                    ...fullRead.wording,
                    blocks: blocksNestedUnder(
                      {
                        blocks: fullRead.wording.blocks,
                        scheme: fullRead.scheme,
                      },
                      block,
                    ),
                  },
          };
        });
  const whole = resolved.find(({ target }) => citesWholeProvision(target));
  const quoted = whole === undefined ? resolved : [whole];
  const unavailable = [
    ...new Set(
      quoted
        .filter(
          ({ target, wording }) =>
            !hasProvisionWording(wording) || missesCitedPart(target, wording),
        )
        .map(({ target }) => target.payload.provisionLabel),
    ),
  ];
  const blocks: ProvisionWordingBlock[] = [];
  const seen = new Set<string>();
  const dates = new Map<string, PrintedWordingDate>();
  const gapsAround = new Map<
    string,
    NonNullable<ProvisionPreviewData["otherGaps"]>[number]
  >();
  let language: string | null = null;
  const first = quoted.at(0);
  const displayed =
    fullRead === null || first === undefined
      ? quoted
      : [{ target: first.target, wording: fullRead.wording }];
  for (const { target, wording } of displayed) {
    if (!hasProvisionWording(wording)) {
      continue;
    }
    language ??= wording.language;
    for (const [blockId, date] of printedWordingDates(
      wording,
      target.windowEnd,
    )) {
      dates.set(blockId, date);
    }
    for (const gap of wording.otherGaps ?? []) {
      gapsAround.set(`${gap.kind}:${gap.anchorId ?? ""}`, gap);
    }
    for (const block of wording.blocks) {
      if (seen.has(block.id)) {
        continue;
      }
      seen.add(block.id);
      blocks.push(block);
    }
  }
  const cited = new Set<string>();
  for (const { target, wording } of resolved) {
    if (!hasProvisionWording(wording)) {
      continue;
    }
    if (citesWholeProvision(target) || missesCitedPart(target, wording)) {
      continue;
    }
    for (const block of wording.blocks) {
      cited.add(block.id);
    }
  }
  return {
    type: "passage",
    blocks,
    cited,
    dates,
    language,
    // Another citation may quote the block that carries the mark.
    gapsAround: [...gapsAround.values()].filter(
      ({ anchorId }) => !blocks.some((block) => block.anchorId === anchorId),
    ),
    unavailable,
  };
};

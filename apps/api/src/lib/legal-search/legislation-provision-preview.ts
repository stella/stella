import { panic } from "better-result";

import { PREVIEW_PRINTED_WORDINGS_MAX } from "@stll/api-contract/provision-wording-on-day";
import type { ProvisionWordingOnDay } from "@stll/api-contract/provision-wording-on-day";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import {
  resolveDocumentAnchor,
  resolveDocumentHeadingAnchor,
} from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import {
  gapsAround,
  provisionHeadingChain,
  provisionPreviewBlocks,
} from "@stll/legal-ast/provision-preview";
import {
  anchorsRead,
  appliedAnchorsOn,
} from "@stll/legal-ast/provision-wording";
import type { AnchorOnDay } from "@stll/legal-ast/provision-wording";
import {
  gapFields,
  lawBlockText,
  textWithGapEllipsis,
} from "@stll/legal-ast/text-gap";
import type { GapInText } from "@stll/legal-ast/text-gap";

import { legislationDocuments } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/** What a preview needs about the consolidation it was read from. */
type PreviewVersionRow = {
  country: string;
  id: SafeId<"legislationDocument">;
  language: string;
};

type ProvisionPreviewInput = {
  version: PreviewVersionRow;
  blocks: readonly Block[];
  anchor: string;
  citedAnchor: string | undefined;
  /** ISO day the citation is read for. */
  day: string;
};

/** The columns a preview response is built from, for a caller's own select. */
export const previewVersionColumns = {
  id: legislationDocuments.id,
  language: legislationDocuments.language,
  country: legislationDocuments.country,
  eli: legislationDocuments.eli,
  slug: legislationDocuments.slug,
  versionValidFrom: legislationDocuments.versionValidFrom,
  versionValidTo: legislationDocuments.versionValidTo,
  claimCutoff: legislationDocuments.claimCutoff,
  windowDispositionBasis: legislationDocuments.windowDispositionBasis,
};

/** A block's text, and where in it words of the source are missing. */
const previewText = (
  block: Block,
): { text: string; gaps?: readonly GapInText[] | undefined } => {
  const { gaps, text } = lawBlockText(block);
  return gaps.length === 0
    ? { text }
    : { text, gaps: gaps.map((gap) => ({ ...gapFields(gap), at: gap.at })) };
};

const previewBlock = (block: Block) => ({
  id: block.id,
  anchorId: block.anchorId,
  ...previewText(block),
});

/**
 * One provision's wording, small enough to hover over: the consolidation it
 * was read from, the headings enclosing it, the provision's own heading, and
 * only the blocks the citation points at. The own heading travels apart from
 * the blocks, which never repeat it: a preview card names the provision
 * itself, while a comparison of two consolidations reads the heading too, as
 * an amendment may change only the designation or the caption. The consolidation's own metadata stays on the reads that address
 * it; a preview carries only the language its text renders in.
 *
 * The anchors are those of the wording that applies on `day`, so a link built
 * from them opens the text shown (`previewedAnchor`). Where the printed dates
 * determine none, every wording is shown with its date (`wordingOnDay`) and
 * the anchors are the first one's.
 *
 * `blocks` is empty when the consolidation does not carry the anchor, which
 * is a real answer about that version rather than a failure.
 */
export const buildProvisionPreview = ({
  version,
  blocks,
  anchor,
  citedAnchor,
  day,
}: ProvisionPreviewInput) => {
  const statute = { blocks, scheme: statuteAnchorSchemeFor(version.country) };
  const read = appliedAnchorsOn(statute, day);
  const provision = read(anchor);
  const cited = citedAnchor === undefined ? undefined : read(citedAnchor);
  // Text and dates are cut together, so no wording is shown without its date.
  const printed = anchorsRead(provision).slice(0, PREVIEW_PRINTED_WORDINGS_MAX);
  const shown = printed.map((provisionAnchorId, index) => {
    const asked =
      cited === undefined
        ? undefined
        : (anchorsRead(cited)[index] ?? anchorsRead(cited)[0]);
    // A dated wording may lack a subdivision another one has: the provision
    // is shown whole then, and no anchor is named that the text does not hold.
    const holdsCited =
      asked === undefined ||
      (provision.type === "applied" && provision.wording === null) ||
      resolveDocumentAnchor(statute, asked) !== null;
    const citedAnchorId = holdsCited ? asked : undefined;
    return {
      provisionAnchorId,
      citedAnchorId,
      blocks:
        provisionPreviewBlocks(statute, { provisionAnchorId, citedAnchorId }) ??
        [],
    };
  });
  const [first] = shown;
  if (first === undefined) {
    return panic("A provision was read in no wording");
  }
  const chain = provisionHeadingChain(statute, first.provisionAnchorId);
  const own = resolveDocumentHeadingAnchor(statute, first.provisionAnchorId);

  return {
    documentId: version.id,
    language: version.language,
    anchorId: first.provisionAnchorId,
    // Null only where no wording shown holds the cited subdivision.
    citedAnchorId:
      shown.find((wording) => wording.citedAnchorId !== undefined)
        ?.citedAnchorId ?? null,
    wordingOnDay: wordingOnDay(
      provision,
      shown.map((wording) => wording.blocks.at(0)?.id ?? null),
    ),
    headings:
      chain === null
        ? []
        : chain.map((heading) => ({
            anchorId: heading.anchorId,
            level: heading.level,
            text: textWithGapEllipsis(lawBlockText(heading)),
          })),
    heading:
      own === null
        ? null
        : {
            id: own.id,
            anchorId: own.anchorId,
            level: own.level,
            ...previewText(own),
          },
    blocks: shown.flatMap((wording) => wording.blocks.map(previewBlock)),
    otherGaps: gapsAround(
      statute,
      shown.flatMap((wording) => wording.blocks),
    ),
  };
};

const wordingOnDay = (
  provision: AnchorOnDay,
  firstBlockIds: readonly (string | null)[],
): ProvisionWordingOnDay => {
  switch (provision.type) {
    case "applied":
      return provision.wording === null
        ? { status: "undated" }
        : { status: "dated", ...provision.wording };
    case "undetermined":
      return {
        status: "undetermined",
        reason: provision.reason,
        printed: provision.printed
          .slice(0, PREVIEW_PRINTED_WORDINGS_MAX)
          .map(({ anchorId, wording }, index) => ({
            anchorId,
            type: wording?.type ?? null,
            date: wording?.date ?? null,
            blockId: firstBlockIds[index] ?? null,
          })),
      };
    default:
      provision satisfies never;
      return panic("Unhandled anchor on a day");
  }
};

type BuiltProvisionPreview = ReturnType<typeof buildProvisionPreview>;

/** The wording one citation preview shows, its anchors as a response states them. */
export type ProvisionPreview = Omit<
  BuiltProvisionPreview,
  "anchorId" | "citedAnchorId"
> & { anchorId: string; citedAnchorId: string | null };

/**
 * Where a link opens the previewed wording. The act's page picks a dated
 * wording by the day, as this read did, so the link carries it.
 */
export const previewedLocation = (
  {
    anchorId,
    citedAnchorId,
    wordingOnDay: read,
  }: Pick<ProvisionPreview, "anchorId" | "citedAnchorId" | "wordingOnDay">,
  day: string,
): { anchor: string; wordingDay?: string } => ({
  anchor: citedAnchorId ?? anchorId,
  ...(read.status === "undated" ? {} : { wordingDay: day }),
});

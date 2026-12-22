import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { resolveDocumentHeadingAnchor } from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import {
  provisionHeadingChain,
  provisionPreviewBlocks,
} from "@stll/legal-ast/provision-preview";
import { appliedAnchorsOn } from "@stll/legal-ast/provision-wording";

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
};

const previewBlock = (block: Block) => ({
  id: block.id,
  anchorId: block.anchorId,
  text: block.plainText,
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
 * from them opens the text shown (`previewedAnchor`).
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
  const applied = appliedAnchorsOn(statute, day);
  const provisionAnchorId = applied(anchor);
  const citedAnchorId =
    citedAnchor === undefined ? undefined : applied(citedAnchor);
  const cited = provisionPreviewBlocks(statute, {
    provisionAnchorId,
    citedAnchorId,
  });
  const chain = provisionHeadingChain(statute, provisionAnchorId);
  const own = resolveDocumentHeadingAnchor(statute, provisionAnchorId);

  return {
    documentId: version.id,
    language: version.language,
    anchorId: provisionAnchorId,
    citedAnchorId: citedAnchorId ?? null,
    headings:
      chain === null
        ? []
        : chain.map((heading) => ({
            anchorId: heading.anchorId,
            level: heading.level,
            text: heading.plainText,
          })),
    heading:
      own === null
        ? null
        : {
            id: own.id,
            anchorId: own.anchorId,
            level: own.level,
            text: own.plainText,
          },
    blocks: cited === null ? [] : cited.map(previewBlock),
  };
};

type BuiltProvisionPreview = ReturnType<typeof buildProvisionPreview>;

/** The wording one citation preview shows, its anchors as a response states them. */
export type ProvisionPreview = Omit<
  BuiltProvisionPreview,
  "anchorId" | "citedAnchorId"
> & { anchorId: string; citedAnchorId: string | null };

/** The anchor a link to the previewed wording opens at. */
export const previewedAnchor = ({
  anchorId,
  citedAnchorId,
}: Pick<ProvisionPreview, "anchorId" | "citedAnchorId">): string =>
  citedAnchorId ?? anchorId;

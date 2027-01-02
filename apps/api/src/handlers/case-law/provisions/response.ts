import type { ProvisionPreview } from "@/api/lib/legal-search/legislation-provision-preview";
import {
  projectOtherGaps,
  projectTextGaps,
} from "@/api/lib/legal-search/text-gap-response";
import { LIMITS } from "@/api/lib/limits";
import { projectResponseText } from "@/api/lib/search/project-response-text";
import { truncateTextBytes } from "@/api/lib/search/response-text-bounds";

import {
  decisionProvisionsSuccessResponseSchema,
  PROVISION_PREVIEW_BLOCKS_MAX,
  PROVISION_PREVIEW_HEADINGS_MAX,
  PROVISION_PREVIEW_TEXT_BYTES,
} from "./response-schema";

type KeyedPreview = ProvisionPreview & { key: string };

/** The gaps follow the text to where the response cuts it. */
const withServedGaps = <Part extends ProvisionPreview["blocks"][number]>({
  gaps,
  ...part
}: Part) => ({
  ...part,
  ...projectTextGaps({
    gaps,
    text: truncateTextBytes(part.text, PROVISION_PREVIEW_TEXT_BYTES),
    textBytes: PROVISION_PREVIEW_TEXT_BYTES,
  }),
});

// The hover card is a preview: tell the caller when its display window ends.
export const projectProvisionPreview = ({
  otherGaps,
  ...preview
}: KeyedPreview) => {
  const schema = decisionProvisionsSuccessResponseSchema.entries.previews.item;
  const bounded = projectResponseText(
    {
      ...preview,
      headings: preview.headings.slice(0, PROVISION_PREVIEW_HEADINGS_MAX),
      heading:
        preview.heading === null ? null : withServedGaps(preview.heading),
      blocks: preview.blocks
        .slice(0, PROVISION_PREVIEW_BLOCKS_MAX)
        .map(withServedGaps),
      ...projectOtherGaps(otherGaps, LIMITS.legislationOtherTextGapsMax),
      truncated: false,
    },
    schema,
  );
  bounded.truncated =
    bounded.headings.length !== preview.headings.length ||
    bounded.blocks.length !== preview.blocks.length ||
    bounded.heading?.text !== preview.heading?.text ||
    bounded.headings.some(
      (heading, index) => heading.text !== preview.headings.at(index)?.text,
    ) ||
    bounded.blocks.some(
      (block, index) => block.text !== preview.blocks.at(index)?.text,
    );
  return bounded;
};

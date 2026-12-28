import { SK_COLLECTION_PDF_MAX_BYTES } from "@/api/lib/legal-search/sk-collection-enrichment";

import {
  RETENTION_PROJECTION_FAILURE,
  RETENTION_UNPARSED_REASON,
  type RetentionPolicy,
} from "../retention-policy";
import { projectPdfText } from "./pdf-text";

export const skNssIndexRetention = {
  type: "checked",
  async project(_sourceRaw, { sourceRawObjects }) {
    const bytes = sourceRawObjects["document-pdf"]?.bytes;
    return bytes === undefined
      ? {
          type: "unreadable",
          reason: RETENTION_PROJECTION_FAILURE.MISSING_TEXT_PART,
        }
      : await projectPdfText(bytes, SK_COLLECTION_PDF_MAX_BYTES);
  },
} satisfies RetentionPolicy;

/** The attached record holds no document. */
export const skNssSentencesRetention = {
  type: "unparsed",
  reason: RETENTION_UNPARSED_REASON.METADATA_ONLY,
} satisfies RetentionPolicy;

import type { ModelRuntimeTarget } from "@stll/ai-catalog/deployment-capabilities";
import {
  CSV_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";

import {
  modelAcceptsPdfDocumentInput,
  modelAcceptsTextualDocumentInput,
} from "@/api/lib/tanstack-ai-models";

const TEXTUAL_DOCUMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  PLAIN_TEXT_MIME_TYPE,
  CSV_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
]);

/**
 * Whether a chat model can receive a hydrated `document` attachment of the
 * given mime type as a content part without the provider adapter throwing.
 *
 * A PDF needs PDF document input; an extracted textual document (text/plain,
 * csv, markdown) needs textual document input, which Mistral's `document_url`
 * path does not provide. Any other mime — notably a raw docx that reached
 * dispatch without being extracted — is never a valid document part, so it is
 * refused rather than handed to an adapter that cannot map it. The chat send
 * gate uses this to reject before dispatch, turning an adapter-level crash
 * into a clean 422 (and keeping a document off a fallback that would crash).
 */
export const modelAcceptsDocumentAttachment = ({
  model,
  mimeType,
}: {
  model: ModelRuntimeTarget;
  mimeType: string;
}): boolean => {
  if (mimeType === PDF_MIME_TYPE) {
    return modelAcceptsPdfDocumentInput(model);
  }
  if (TEXTUAL_DOCUMENT_MIME_TYPES.has(mimeType)) {
    return modelAcceptsTextualDocumentInput(model);
  }
  return false;
};

import type { OfferedBYOKModelId } from "./index";

export type DocumentInputOverride = {
  /** Whether the model accepts a PDF/file content part. */
  supported: boolean;
  /** Why the live catalogue cannot answer correctly. Dated. */
  reason: string;
};

/**
 * Reviewed document-input corrections for models.dev records that exist but
 * under-report the provider API's file-input support. The generator rejects an
 * override once upstream agrees, so sourced data takes ownership automatically.
 */
export const DOCUMENT_INPUT_OVERRIDES: Partial<
  Record<OfferedBYOKModelId, DocumentInputOverride>
> = {
  "mistral-5-flash": {
    supported: false,
    reason:
      "2026-12-18: the TanStack Mistral adapter does not support PDF content " +
      "parts; models.dev currently reports the pdf modality",
  },
  "mistral-5-nano": {
    supported: false,
    reason:
      "2026-12-18: the TanStack Mistral adapter does not support PDF content " +
      "parts; models.dev currently reports the pdf modality",
  },
  "mistral-large-4": {
    supported: false,
    reason:
      "2026-10-23: the TanStack Mistral adapter does not support PDF content " +
      "parts; models.dev currently reports the pdf modality",
  },
  "mistral-large-latest": {
    supported: false,
    reason:
      "2026-10-23: the TanStack Mistral adapter does not support PDF content " +
      "parts; models.dev currently reports the pdf modality",
  },
  "mistral-small-latest": {
    supported: false,
    reason:
      "2026-10-23: the TanStack Mistral adapter does not support PDF content " +
      "parts; models.dev currently reports the pdf modality",
  },
  "gpt-5.4-mini": {
    supported: true,
    reason:
      "2026-08-20: OpenAI Responses accepts input_file PDF content for this " +
      "vision-capable model; models.dev currently omits the pdf modality",
  },
  "gpt-5.2": {
    supported: true,
    reason:
      "2026-08-20: OpenAI Responses accepts input_file PDF content for this " +
      "vision-capable model; models.dev currently omits the pdf modality",
  },
};

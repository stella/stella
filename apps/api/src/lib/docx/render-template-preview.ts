import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

import { discoverClauseSlots } from "./discover-clause-slots";
import { discoverTemplate } from "./discover-template";
import { extractTextForPreview } from "./extract-text";

type InspectTemplateDocumentOptions = {
  readonly signal?: AbortSignal | undefined;
  readonly deadlineAtMs?: number | undefined;
};

/** Keep marker checks and preview positions on the same cell-level paragraphs. */
export const inspectTemplateDocument = async (
  file: ScannedFile,
  options?: InspectTemplateDocumentOptions,
) => {
  const [{ paragraphs, charCount }, discovered, clauseSlots] =
    await Promise.all([
      extractTextForPreview(file, options),
      discoverTemplate(file),
      discoverClauseSlots(file),
    ]);

  const { structureErrors } = discovered;
  // Discovery reports section-relative indices; preview paragraphs use one
  // document-wide sequence with headers before the body and footers after it.
  const headerCount = paragraphs.filter((p) => p.source === "header").length;
  const bodyCount = paragraphs.filter((p) => p.source === "body").length;

  for (const error of structureErrors) {
    if (error.source === "body") {
      error.paragraphIndex += headerCount;
    } else if (error.source === "footer") {
      error.paragraphIndex += headerCount + bodyCount;
    }
  }

  return { paragraphs, charCount, discovered, clauseSlots };
};

export const renderTemplatePreview = async (
  file: ScannedFile,
  options?: InspectTemplateDocumentOptions,
) => {
  const {
    paragraphs,
    charCount,
    discovered: { structureErrors },
    clauseSlots,
  } = await inspectTemplateDocument(file, options);
  return {
    paragraphs,
    charCount,
    structureErrors,
    clauseSlots: clauseSlots.map((slot) => slot.name),
  };
};

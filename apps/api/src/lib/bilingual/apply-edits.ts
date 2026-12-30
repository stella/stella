import { Result } from "better-result";

import { DocxAuthoringError } from "@stll/docx-authoring/document";
import { canEditDocxShapes } from "@stll/docx-authoring/grouped-shapes";
import type { ApplyFolioAIEditsToBufferResult } from "@stll/folio-core/server";

import {
  buildFormattingPreservingOperations,
  buildOperations,
  type StoredRow,
} from "@/api/lib/bilingual/operations";
import { openScannedDocxReviewer } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

/** The author every edit applied by stella is attributed to. */
const STELLA_EDIT_AUTHOR = "Stella";

type Translation =
  | { type: "plain"; translated: ReadonlyMap<string, string> }
  | { type: "formatted"; translatedRowIds: ReadonlySet<string> };

// Only derive operations for this version-checked source (or its scanned,
// formatted copy). Never re-anchor a batch proposed on earlier bytes.
export const applyBilingualEdits = async (
  file: ScannedFile,
  rows: readonly StoredRow[],
  translation: Translation,
): Promise<Result<ApplyFolioAIEditsToBufferResult, DocxAuthoringError>> => {
  if (!(await canEditDocxShapes(file.bytes))) {
    return Result.err(
      new DocxAuthoringError({
        message: "This Word document can only be opened for reading.",
        cause: undefined,
      }),
    );
  }
  return await Result.tryPromise({
    try: async () => {
      const reviewer = await openScannedDocxReviewer(file, {
        author: STELLA_EDIT_AUTHOR,
      });
      const snapshot = reviewer.snapshot();
      const operations =
        translation.type === "plain"
          ? buildOperations(rows, translation.translated)
          : buildFormattingPreservingOperations(
              rows,
              translation.translatedRowIds,
            );
      const { applied, skipped } = reviewer.applyOperations(operations, {
        snapshot,
        mode: "direct",
        undefinedReferences: "refuse",
      });
      return { applied, skipped, buffer: await reviewer.toBuffer() };
    },
    catch: (cause) =>
      new DocxAuthoringError({
        message: "The edits could not be applied to the DOCX.",
        cause,
      }),
  });
};

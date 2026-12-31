import { documentToDocx } from "@stll/docx-authoring/document";
import {
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core/server";

import { extractScannedDocumentStyleSet } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

type CreateTemplateBufferOptions =
  | { type: "stella" }
  | {
      type: "style-source";
      file: ScannedFile;
      name: string;
      signal?: AbortSignal | undefined;
      deadlineAtMs?: number | undefined;
    };

/** Builds a content-free DOCX from Stella Style or an extracted style source. */
export const createTemplateBuffer = async (
  options: CreateTemplateBufferOptions,
): Promise<Buffer> => {
  const preset = createStellaStyleDocumentPreset();
  if (options.type === "style-source") {
    preset.styleSet = await extractScannedDocumentStyleSet(
      options.file,
      {
        name: options.name,
      },
      "interactive",
      {
        signal: options.signal,
        deadlineAtMs: options.deadlineAtMs,
      },
    );
  }

  return Buffer.from(
    new Uint8Array(await documentToDocx(createEmptyDocument({ preset }))),
  );
};

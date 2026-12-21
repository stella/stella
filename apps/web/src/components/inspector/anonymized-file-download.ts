import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { fetchPrintPdf } from "@/components/pdf/peek/peek-pdf-print";
import { detectFileAnonymizationTerms } from "@/lib/anonymize/file-anonymization-policy";
import { extractPdfAnonymizationText } from "@/lib/anonymize/pdf-anonymization-geometry";
import { ClientOperationError } from "@/lib/errors/client";
import { rasterizeAnonymizedPdf } from "@/lib/pdf/anonymized-export";
import {
  AnonymizedExportNoTextError,
  type BlockedExportPages,
} from "@/lib/pdf/anonymized-export-errors";
import { buildAnonymizedExportMasks } from "@/lib/pdf/anonymized-export.logic";
import type { ManualRedactionExport } from "@/lib/pdf/manual-redaction.logic";
import { downloadFile } from "@/lib/utils";

type DownloadAnonymizedFileOptions = {
  workspaceId: string;
  confirmedBlackout?: BlockedExportPages | undefined;
  fieldId: string;
  entityId: string | null;
  queryClient: QueryClient;
  /** Areas drawn over the reader's pages, blacked out with the detected terms. */
  manualRedaction: ManualRedactionExport | null;
};

export const downloadAnonymizedFile = async ({
  workspaceId,
  confirmedBlackout,
  fieldId,
  entityId,
  queryClient,
  manualRedaction,
}: DownloadAnonymizedFileOptions) =>
  await Result.tryPromise({
    try: async () => {
      const buffer = await fetchPrintPdf({ workspaceId, fieldId });
      const extraction = await extractPdfAnonymizationText(buffer);
      if (!extraction.text.trim()) {
        return Result.err(
          new AnonymizedExportNoTextError({
            message: "The file has no readable text to anonymize",
          }),
        );
      }
      const detectedTerms = await detectFileAnonymizationTerms({
        purpose: "export",
        text: extraction.text,
        workspaceId,
        entityId,
        queryClient,
      });
      const terms = detectedTerms.map(({ text }) => text);
      const masks = buildAnonymizedExportMasks({ extraction, terms });
      if (masks.isErr()) {
        return masks;
      }
      const exported = await rasterizeAnonymizedPdf({
        buffer,
        masks: masks.value,
        confirmedBlackout,
        manualRedaction,
      });
      if (exported.isErr()) {
        return exported;
      }
      downloadFile(
        new Blob([Uint8Array.from(exported.value)], { type: PDF_MIME_TYPE }),
        confirmedBlackout
          ? "anonymized-pages-blacked-out.pdf"
          : "anonymized.pdf",
      );
      return Result.ok();
    },
    catch: (cause) =>
      new ClientOperationError({
        action: "anonymized-export",
        message: "The anonymized PDF could not be prepared",
        cause,
      }),
  }).then((result) => (result.isErr() ? result : result.value));

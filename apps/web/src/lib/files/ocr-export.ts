import { panic, Result } from "better-result";

import { apiUrl } from "@/lib/api-url";
import {
  fetchAuthenticatedDownload,
  fetchStoredFileByLink,
} from "@/lib/files/storage-fetch";

export type OcrExportFormat = "searchable-pdf" | "text";

type FetchOcrExportOptions = {
  fieldId: string;
  format: OcrExportFormat;
  workspaceId: string;
};

/** The recognised text of a scan, or its PDF with that text laid under it. */
export const fetchOcrExport = async ({
  fieldId,
  format,
  workspaceId,
}: FetchOcrExportOptions): Promise<Result<Blob, unknown>> => {
  const url = apiUrl(
    `/files/${encodeURIComponent(workspaceId)}/ocr-export/${encodeURIComponent(fieldId)}?format=${format}`,
  );
  switch (format) {
    case "searchable-pdf":
      return await fetchStoredFileByLink(url);
    case "text":
      return Result.map(
        await fetchAuthenticatedDownload({ url }),
        ({ blob }) => blob,
      );
    default:
      format satisfies never;
      return panic(`Unhandled OCR export format: ${String(format)}`);
  }
};

import type { QueryClient } from "@tanstack/react-query";

import { APIError } from "@/lib/errors/api";
import { fetchStorageArrayBuffer } from "@/lib/files/storage-fetch";
import { prepareDownload } from "@/lib/files/word-download";
import {
  reportExportDetailOptions,
  reportExportsKeys,
} from "@/lib/workspaces/queries/report-exports";

type DownloadReportExportOptions = {
  exportId: string;
  queryClient: QueryClient;
  userId: string;
  workspaceId: string;
};

export const downloadReportExport = async ({
  exportId,
  queryClient,
  userId,
  workspaceId,
}: DownloadReportExportOptions) => {
  const offer = prepareReportDownload(exportId);
  const detail = await queryClient.query(
    reportExportDetailOptions({ exportId, userId, workspaceId }),
  );
  if (detail.status !== "completed" || detail.download === null) {
    await queryClient.invalidateQueries({
      queryKey: reportExportsKeys.all(workspaceId),
    });
    throw new APIError({
      status: 409,
      message: "Report export is not ready to download",
    });
  }

  await offer(detail.download);
};

export const prepareReportDownload = (exportId: string) => {
  const offer = prepareDownload({ kind: "report", id: exportId });
  return async (download: {
    downloadUrl: string;
    fileName: string;
    contentType: string;
  }) => {
    const bytes = await fetchStorageArrayBuffer(download.downloadUrl, {
      signal: AbortSignal.timeout(60_000),
      purpose: "download",
    });
    await offer(
      new Blob([bytes], { type: download.contentType }),
      download.fileName,
    );
  };
};

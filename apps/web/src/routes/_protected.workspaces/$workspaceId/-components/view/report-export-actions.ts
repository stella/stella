import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { isDocxFile } from "@/lib/consts";
import { APIError } from "@/lib/errors/api";
import { fetchDeliveredFile } from "@/lib/files/storage-fetch";
import { prepareDelivery } from "@/lib/files/word-download";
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
  const { offer, isCurrent } = prepareDelivery({
    kind: "report",
    id: exportId,
  });
  return async (download: {
    downloadUrl: string;
    fileName: string;
    contentType: string;
  }) => {
    if (!isCurrent()) {
      return;
    }
    if (!isDocxFile({ name: download.fileName, type: download.contentType })) {
      const link = document.createElement("a");
      link.href = download.downloadUrl;
      link.rel = "noopener";
      document.body.append(link);
      link.click();
      link.remove();
      return;
    }
    const file = await fetchDeliveredFile(download.downloadUrl);
    if (Result.isError(file)) {
      throw file.error;
    }
    await offer(
      file.value.slice(0, file.value.size, download.contentType),
      download.fileName,
    );
  };
};

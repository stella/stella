import type { QueryClient } from "@tanstack/react-query";

import { APIError } from "@/lib/errors/api";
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

  const link = document.createElement("a");
  link.href = detail.download.downloadUrl;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
};

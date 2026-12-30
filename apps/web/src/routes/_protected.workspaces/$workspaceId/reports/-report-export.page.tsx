import { useState } from "react";
import type { ReactNode } from "react";

import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { DownloadIcon, FileTextIcon } from "@stll/ui/icons";

import { MatterRef } from "@/components/matter-ref";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspaceOptions } from "@/lib/workspaces/queries";
import { reportExportRecoveryOptions } from "@/lib/workspaces/queries/report-exports";
import { resolveReportExportDestinationQuery } from "@/lib/workspaces/resolve-report-export-destination-query";
import { DEFAULT_WORKSPACE_VIEW_ID } from "@/lib/workspaces/view-params.logic";

import { prepareReportDownload } from "../-components/view/report-export-actions";
import { reportStanding } from "./-report-export.logic";
import type { ReportExport } from "./-report-export.logic";
import {
  ReportExportRecoveryPending,
  ReportExportRecoveryShell,
} from "./-report-export.pending";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/reports/$exportId",
);

/** One export of the matter: being made, ready to open or gone. */
export function ReportExportRecoveryPage() {
  const t = useTranslations();
  const { exportId, workspaceId } = routeApi.useParams({
    select: (params) => ({
      exportId: params.exportId,
      workspaceId: params.workspaceId,
    }),
  });
  const userId = routeApi.useRouteContext({
    select: (context) => context.user.id,
  });
  const { data: matter } = useSuspenseQuery(workspaceOptions(workspaceId));
  const report = useQuery(
    reportExportRecoveryOptions({ exportId, userId, workspaceId }),
  );
  const view = queryView(report);
  useQueryViewError(view, "ReportExportRecoveryPage:query");
  if (report.data === undefined) {
    return view.type === "pending" ? (
      <ReportExportRecoveryPending />
    ) : (
      <ReportExportRecoveryShell
        lead={t("workspaces.views.reportExport.page.title")}
      >
        <QueryViewFeedback view={view} />
      </ReportExportRecoveryShell>
    );
  }
  const standing = reportStanding(report.data);
  switch (standing) {
    case "preparing":
      return (
        <ReportExportRecoveryShell
          lead={t("workspaces.views.reportExport.page.preparing")}
        >
          <Detail>
            {t("workspaces.views.reportExport.page.preparingDetail")}
          </Detail>
          {/* A poll that failed: the report may be ready by now. */}
          <QueryViewFeedback view={view} />
        </ReportExportRecoveryShell>
      );
    case "saved":
      return (
        <ReportExportRecoveryShell
          action={
            <OpenReportButton
              exportId={exportId}
              userId={userId}
              workspaceId={workspaceId}
            />
          }
          lead={<bdi>{matter.name}</bdi>}
          status={t("notifications.kind.reportExportSucceeded")}
          label={
            <>
              <FileTextIcon className="text-muted-foreground size-6 shrink-0" />
              {t("workspaces.views.reportExport.page.matterReport")}
            </>
          }
        />
      );
    case "downloadable":
      return (
        <ReportExportRecoveryShell
          action={
            <DownloadReportButton
              exportId={exportId}
              refetch={report.refetch}
              format={
                report.data.download?.contentType === PDF_MIME_TYPE
                  ? t("workspaces.views.reportExport.formatPdf")
                  : t("workspaces.views.reportExport.formatDocx")
              }
            />
          }
          lead={<bdi>{matter.name}</bdi>}
          status={t("notifications.kind.reportExportSucceeded")}
          label={
            <>
              <FileTextIcon className="text-muted-foreground size-6 shrink-0" />
              {t("workspaces.views.reportExport.page.matterReport")}
            </>
          }
        />
      );
    case "failed":
    case "gone":
      return (
        <ReportExportRecoveryShell
          action={<MatterRef matter={matter} />}
          lead={t(
            standing === "failed"
              ? "workspaces.views.reportExport.page.failed"
              : "workspaces.views.reportExport.page.gone",
          )}
        >
          <Detail>{t("workspaces.views.reportExport.page.exportAgain")}</Detail>
        </ReportExportRecoveryShell>
      );
    default:
      standing satisfies never;
      return panic("Unknown report standing");
  }
}

const Detail = ({ children }: { children: ReactNode }) => (
  <p className="text-muted-foreground text-sm">{children}</p>
);

const DownloadReportButton = ({
  exportId,
  refetch,
  format,
}: {
  exportId: string;
  format: string;
  refetch: UseQueryResult<ReportExport>["refetch"];
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const [isDownloading, setIsDownloading] = useState(false);

  const handleDownload = async () => {
    setIsDownloading(true);
    const offer = prepareReportDownload(exportId);
    const result = await Result.tryPromise(async () => {
      const { data } = await refetch({ throwOnError: true });
      if (!data?.download) {
        notifyUserProblem("report-export", t("common.unexpectedError"));
        return Result.ok(undefined);
      }
      return await offer(data.download);
    }).then(Result.flatten);
    setIsDownloading(false);

    if (Result.isError(result)) {
      analytics.captureError(result.error, {
        fingerprintKey: "ReportExportRecoveryPage.handleDownload:failure",
        scope: {
          type: "handler",
          handlerId: "ReportExportRecoveryPage.handleDownload:failure",
        },
      });
      notifyUserError(result.error, t("common.unexpectedError"));
      return;
    }
  };

  const handleDownloadClick = () => {
    detached(
      handleDownload().catch((error: unknown) => {
        analytics.captureError(error, {
          fingerprintKey:
            "ReportExportRecoveryPage.handleDownloadClick:failure",
          scope: {
            type: "handler",
            handlerId: "ReportExportRecoveryPage.handleDownloadClick:failure",
          },
        });
        notifyUserError(error, t("common.unexpectedError"));
      }),
      "reports.download",
    );
  };

  return (
    <Button loading={isDownloading} onClick={handleDownloadClick}>
      <DownloadIcon />
      {t("inspector.fileParts.download", { fileName: format })}
    </Button>
  );
};

type OpenReportButtonProps = {
  exportId: string;
  userId: string;
  workspaceId: string;
};

const OpenReportButton = ({
  exportId,
  userId,
  workspaceId,
}: OpenReportButtonProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [isOpening, setIsOpening] = useState(false);

  const handleOpen = async () => {
    setIsOpening(true);
    const result = await Result.tryPromise(async () => {
      const destination = await resolveReportExportDestinationQuery({
        exportId,
        queryClient,
        userId,
        workspaceId,
      });
      if (destination === null) {
        return null;
      }
      // The report page sits outside every view of the matter.
      await navigate({
        to: "/workspaces/$workspaceId/$viewId/document",
        params: { workspaceId, viewId: DEFAULT_WORKSPACE_VIEW_ID },
        search: {
          entity: destination.entityId,
          field: destination.fieldId,
        },
      });
      return destination;
    });
    setIsOpening(false);
    if (Result.isError(result) || result.value === null) {
      if (Result.isError(result)) {
        analytics.captureError(result.error, {
          fingerprintKey: "ReportExportRecoveryPage.handleOpen:failure",
          scope: {
            type: "handler",
            handlerId: "ReportExportRecoveryPage.handleOpen:failure",
          },
        });
      }
      notifyUserError(
        Result.isError(result) ? result.error : undefined,
        t("common.unexpectedError"),
      );
    }
  };

  return (
    <Button
      loading={isOpening}
      onClick={() => detached(handleOpen(), "reports.open")}
    >
      {t("workspaces.views.reportExport.openReport")}
    </Button>
  );
};

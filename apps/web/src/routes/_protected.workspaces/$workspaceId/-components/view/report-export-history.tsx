import { useState } from "react";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";

import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import {
  REPORT_EXPORTS_PAGE_SIZE,
  reportExportsHistoryOptions,
} from "@/lib/workspaces/queries/report-exports";
import { resolveReportExportDestinationQuery } from "@/lib/workspaces/resolve-report-export-destination-query";
import { useWorkspaceViewParams } from "@/lib/workspaces/use-workspace-view-params";

import { downloadReportExport } from "./report-export-actions";
import type { ReportExportDeliveryMode } from "./report-export-tracking";

type ReportExportHistoryProps = {
  workspaceId: string;
};

export const ReportExportHistory = ({
  workspaceId,
}: ReportExportHistoryProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const viewParams = useWorkspaceViewParams(workspaceId);
  const queryClient = useQueryClient();
  const userId = useAuthenticatedUser().id;
  const [activeActionId, setActiveActionId] = useState<string | null>(null);
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isLoading,
  } = useInfiniteQuery(
    reportExportsHistoryOptions({
      limit: REPORT_EXPORTS_PAGE_SIZE,
      userId,
      workspaceId,
    }),
  );
  const reportExports =
    data === undefined ? [] : data.pages.flatMap((page) => page.items);

  const handleDownload = async (exportId: string) => {
    setActiveActionId(exportId);
    const result = await Result.tryPromise(async () => {
      await downloadReportExport({
        exportId,
        queryClient,
        userId,
        workspaceId,
      });
    });
    setActiveActionId(null);
    if (Result.isError(result)) {
      analytics.captureError(result.error, {
        fingerprintKey: "ReportExportHistory.handleDownload:failure",
        scope: {
          type: "handler",
          handlerId: "ReportExportHistory.handleDownload:failure",
        },
      });
      notifyUserError(result.error, t("workspaces.views.reportExport.failed"), {
        description: t("common.unexpectedError"),
      });
    }
  };

  const handleOpen = async (exportId: string) => {
    setActiveActionId(exportId);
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
      await navigate({
        to: "/workspaces/$workspaceId/$viewId/document",
        params: viewParams,
        search: {
          entity: destination.entityId,
          field: destination.fieldId,
        },
      });
      return destination;
    });
    setActiveActionId(null);
    if (Result.isError(result) || result.value === null) {
      if (Result.isError(result)) {
        analytics.captureError(result.error, {
          fingerprintKey: "ReportExportHistory.handleOpen:failure",
          scope: {
            type: "handler",
            handlerId: "ReportExportHistory.handleOpen:failure",
          },
        });
      }
      notifyUserError(
        Result.isError(result) ? result.error : undefined,
        t("common.unexpectedError"),
      );
    }
  };

  const handleDownloadClick = (exportId: string) => {
    handleDownload(exportId).catch((error: unknown) =>
      analytics.captureError(error, {
        fingerprintKey: "ReportExportHistory.handleDownloadClick:failure",
        scope: {
          type: "handler",
          handlerId: "ReportExportHistory.handleDownloadClick:failure",
        },
      }),
    );
  };

  const handleOpenClick = (exportId: string) => {
    handleOpen(exportId).catch((error: unknown) =>
      analytics.captureError(error, {
        fingerprintKey: "ReportExportHistory.handleOpenClick:failure",
        scope: {
          type: "handler",
          handlerId: "ReportExportHistory.handleOpenClick:failure",
        },
      }),
    );
  };

  let content = (
    <p className="text-muted-foreground text-sm">{t("common.noResults")}</p>
  );
  if (isLoading) {
    content = (
      <p className="text-muted-foreground text-sm">{t("common.loading")}</p>
    );
  } else if (isError) {
    content = (
      <p className="text-destructive text-sm">{t("common.unexpectedError")}</p>
    );
  } else if (reportExports.length > 0) {
    content = (
      <ul className="divide-y">
        {reportExports.map((reportExport) => (
          <li
            className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0"
            key={reportExport.id}
          >
            <div className="min-w-0">
              <p className="text-sm font-medium">
                {t(REPORT_EXPORT_STATUS_KEYS[reportExport.status])}
              </p>
              <p className="text-muted-foreground text-xs">
                {t(REPORT_EXPORT_MODE_KEYS[reportExport.mode])}
                {" · "}
                {format.dateTime(
                  Temporal.Instant.from(reportExport.createdAt)
                    .epochMilliseconds,
                  MEDIUM_DATE_SHORT_TIME_FORMAT,
                )}
              </p>
            </div>
            <ReportExportHistoryAction
              activeActionId={activeActionId}
              onDownload={handleDownloadClick}
              onOpen={handleOpenClick}
              reportExport={reportExport}
            />
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section
      aria-labelledby="report-export-history-heading"
      className="border-t pt-4"
    >
      <Heading
        className="mb-2"
        level={3}
        variant="label"
        id="report-export-history-heading"
      >
        {t("common.history")}
      </Heading>
      {content}
      {hasNextPage && (
        <Button
          className="mt-2 w-full"
          disabled={isFetchingNextPage}
          disabledReason={t("common.loading")}
          onClick={() => {
            fetchNextPage().catch((error: unknown) =>
              analytics.captureError(error, {
                fingerprintKey: "ReportExportHistory:failure",
                scope: {
                  type: "handler",
                  handlerId: "ReportExportHistory:failure",
                },
              }),
            );
          }}
          size="sm"
          type="button"
          variant="ghost"
        >
          {t("common.loadMore")}
        </Button>
      )}
    </section>
  );
};

type ReportExportStatus = "queued" | "running" | "completed" | "failed";

const REPORT_EXPORT_STATUS_KEYS = {
  queued: "common.preparing",
  running: "common.running",
  completed: "workspaces.views.reportExport.completed",
  failed: "workspaces.views.reportExport.failed",
} as const satisfies Record<ReportExportStatus, TranslationKey>;

const REPORT_EXPORT_MODE_KEYS = {
  workspace: "templates.moveToMatter",
  download: "common.download",
} as const satisfies Record<ReportExportDeliveryMode, TranslationKey>;

type ReportExportHistoryActionProps = {
  activeActionId: string | null;
  onDownload: (exportId: string) => void;
  onOpen: (exportId: string) => void;
  reportExport: {
    downloadAvailable: boolean;
    id: string;
    mode: ReportExportDeliveryMode;
    resultEntityId: unknown;
    status: ReportExportStatus;
  };
};

const ReportExportHistoryAction = ({
  activeActionId,
  onDownload,
  onOpen,
  reportExport,
}: ReportExportHistoryActionProps) => {
  const t = useTranslations();
  if (reportExport.status !== "completed") {
    return null;
  }

  if (reportExport.mode === "download" && reportExport.downloadAvailable) {
    return (
      <Button
        disabled={activeActionId === reportExport.id}
        disabledReason={t("common.preparing")}
        onClick={() => {
          onDownload(reportExport.id);
        }}
        size="sm"
        type="button"
        variant="ghost"
      >
        {t("common.download")}
      </Button>
    );
  }

  if (typeof reportExport.resultEntityId !== "string") {
    return null;
  }
  return (
    <Button
      disabled={activeActionId === reportExport.id}
      disabledReason={t("common.loading")}
      onClick={() => {
        onOpen(reportExport.id);
      }}
      size="sm"
      type="button"
      variant="ghost"
    >
      {t("workspaces.views.reportExport.openReport")}
    </Button>
  );
};

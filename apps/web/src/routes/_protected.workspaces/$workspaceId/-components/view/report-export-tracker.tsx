import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouteContext } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/shallow";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { useAnalytics } from "@/lib/analytics/provider";
import { apiCodeMessage, APIError } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import {
  reportExportDetailOptions,
  reportExportsKeys,
} from "@/lib/workspaces/queries/report-exports";
import { resolveReportExportDestinationQuery } from "@/lib/workspaces/resolve-report-export-destination-query";
import { useCurrentWorkspaceView } from "@/lib/workspaces/use-workspace-view-params";
import { resolveWorkspaceViewParams } from "@/lib/workspaces/view-params.logic";

import { downloadReportExport } from "./report-export-actions";
import {
  takeReportExportToast,
  useReportExportTrackingStore,
} from "./report-export-tracking";
import { trackedExportsForRequester } from "./report-export-tracking.logic";

const POLL_INTERVAL_MS = 2000;

type ReportExportTrackerProps = {
  workspaceId: string;
};

export const ReportExportTracker = ({
  workspaceId,
}: ReportExportTrackerProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const currentView = useCurrentWorkspaceView();
  // The toast is raised when the export settles and clicked later, so it
  // reads the view on screen at the click.
  const viewParamsAtClick = useLatestCallback((targetWorkspaceId: string) =>
    resolveWorkspaceViewParams(targetWorkspaceId, currentView),
  );
  const queryClient = useQueryClient();
  const requestedBy = useRouteContext({
    from: "/_protected",
    select: (context) => context.user.id,
  });
  const trackedExports = useReportExportTrackingStore(
    useShallow((state) =>
      trackedExportsForRequester(state.exports, requestedBy, workspaceId),
    ),
  );
  const results = useQueries({
    queries: trackedExports.map((reportExport) => ({
      ...reportExportDetailOptions({
        exportId: reportExport.exportId,
        userId: requestedBy,
        workspaceId: reportExport.workspaceId,
      }),
      refetchInterval: POLL_INTERVAL_MS,
      refetchOnWindowFocus: false,
      gcTime: 0,
    })),
  });
  const settledIndex = results.findIndex(
    ({ data, error }) =>
      data?.status === "completed" ||
      data?.status === "failed" ||
      (APIError.is(error) && error.status === 404),
  );
  const settledExport =
    settledIndex === -1 ? undefined : trackedExports.at(settledIndex);
  const settledDetail =
    settledIndex === -1 ? undefined : results.at(settledIndex)?.data;

  useExternalSyncEffect(() => {
    if (settledIndex === -1 || settledExport === undefined) {
      return;
    }

    useReportExportTrackingStore.getState().finish(settledExport.exportId);
    const toastId = takeReportExportToast(settledExport.exportId);
    queryClient
      .invalidateQueries({
        queryKey: reportExportsKeys.all(settledExport.workspaceId),
      })
      .catch((error: unknown) =>
        analytics.captureError(error, {
          fingerprintKey: "ReportExportTracker:failure",
          scope: { type: "handler", handlerId: "ReportExportTracker:failure" },
        }),
      );

    if (settledDetail === undefined) {
      notifyUserProblem(
        "report-export",
        t("workspaces.views.reportExport.failed"),
        {
          toastId,
          description: t("common.unexpectedError"),
        },
      );
      return;
    }

    if (settledDetail.status === "failed") {
      const { error, errorCode } = settledDetail;
      notifyUserProblem(
        "report-export",
        t("workspaces.views.reportExport.failed"),
        {
          toastId,
          description:
            (errorCode === null ? undefined : apiCodeMessage(errorCode)) ??
            error ??
            t("common.unexpectedError"),
        },
      );
      return;
    }

    if (settledExport.mode === "download" && settledDetail.download !== null) {
      const handleDownload = async () => {
        const result = await Result.tryPromise(async () => {
          await downloadReportExport({
            exportId: settledExport.exportId,
            queryClient,
            userId: requestedBy,
            workspaceId: settledExport.workspaceId,
          });
        });
        if (Result.isError(result)) {
          analytics.captureError(result.error, {
            fingerprintKey: "ReportExportTracker.handleDownload:failure",
            scope: {
              type: "handler",
              handlerId: "ReportExportTracker.handleDownload:failure",
            },
          });
          notifyUserError(
            result.error,
            t("workspaces.views.reportExport.failed"),
            { description: t("common.unexpectedError") },
          );
        }
      };
      const toast = {
        type: "success" as const,
        title: t("workspaces.views.reportExport.completed"),
        action: {
          label: t("common.download"),
          onClick: () => {
            handleDownload().catch((error: unknown) =>
              analytics.captureError(error, {
                fingerprintKey: "ReportExportTracker.onClick:failure",
                scope: {
                  type: "handler",
                  handlerId: "ReportExportTracker.onClick:failure",
                },
              }),
            );
          },
        },
      };
      if (toastId === undefined) {
        stellaToast.add(toast);
      } else {
        stellaToast.update(toastId, toast);
      }
      return;
    }

    if (typeof settledDetail.resultEntityId === "string") {
      invalidateChangedEntities({
        queryClient,
        workspaceId: settledExport.workspaceId,
        entityIds: [settledDetail.resultEntityId],
      }).catch((error: unknown) =>
        analytics.captureError(error, {
          fingerprintKey: "ReportExportTracker:failure-2",
          scope: {
            type: "handler",
            handlerId: "ReportExportTracker:failure-2",
          },
        }),
      );
      const handleOpen = async () => {
        const result = await Result.tryPromise(async () => {
          const destination = await resolveReportExportDestinationQuery({
            exportId: settledExport.exportId,
            queryClient,
            userId: requestedBy,
            workspaceId: settledExport.workspaceId,
          });
          if (destination === null) {
            return null;
          }
          await navigate({
            to: "/workspaces/$workspaceId/$viewId/document",
            params: viewParamsAtClick(settledExport.workspaceId),
            search: {
              entity: destination.entityId,
              field: destination.fieldId,
            },
          });
          return destination;
        });
        if (Result.isError(result) || result.value === null) {
          if (Result.isError(result)) {
            analytics.captureError(result.error, {
              fingerprintKey: "ReportExportTracker.handleOpen:failure",
              scope: {
                type: "handler",
                handlerId: "ReportExportTracker.handleOpen:failure",
              },
            });
          }
          notifyUserError(
            Result.isError(result) ? result.error : undefined,
            t("common.unexpectedError"),
          );
        }
      };
      const toast = {
        type: "success" as const,
        title: t("workspaces.views.reportExport.completed"),
        action: {
          label: t("workspaces.views.reportExport.openReport"),
          onClick: () => {
            handleOpen().catch((error: unknown) =>
              analytics.captureError(error, {
                fingerprintKey: "ReportExportTracker.onClick:failure-2",
                scope: {
                  type: "handler",
                  handlerId: "ReportExportTracker.onClick:failure-2",
                },
              }),
            );
          },
        },
      };
      if (toastId === undefined) {
        stellaToast.add(toast);
      } else {
        stellaToast.update(toastId, toast);
      }
      return;
    }

    notifyUserProblem(
      "report-export",
      t("workspaces.views.reportExport.failed"),
      {
        toastId,
        description: t("common.unexpectedError"),
      },
    );
  }, [
    analytics,
    navigate,
    queryClient,
    requestedBy,
    t,
    settledDetail,
    settledExport,
    settledIndex,
    viewParamsAtClick,
  ]);

  return null;
};

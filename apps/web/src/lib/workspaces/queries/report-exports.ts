import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { stringCursorSeed } from "@/lib/infinite-query";
import type { QueryOptionsInput } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const REPORT_EXPORTS_PAGE_SIZE = 20;
const REPORT_EXPORT_HISTORY_POLL_INTERVAL_MS = 2000;

type ReportExportsHistoryKey = {
  limit: number;
  userId: string;
  workspaceId: string;
};

type ReportExportDetailKey = {
  exportId: string;
  userId: string;
  workspaceId: string;
};

export const reportExportsKeys = {
  all: (workspaceId: string) => ["report-exports", workspaceId],
  history: (key: ReportExportsHistoryKey) => [
    ...reportExportsKeys.all(key.workspaceId),
    key.userId,
    "history",
    { limit: key.limit },
  ],
  detail: (key: ReportExportDetailKey) => [
    ...reportExportsKeys.all(key.workspaceId),
    key.userId,
    "detail",
    key.exportId,
  ],
};

// Built-in plus org-stored report templates offered by the export dialog.
// Cloning a built-in writes to the same list, so the clone site invalidates
// this key (and the knowledge templates list the clone shows up in).
export const reportTemplatesKeys = {
  all: (workspaceId: string) => ["report-templates", workspaceId],
};

type ReportExportsHistoryOptionsInput =
  QueryOptionsInput<ReportExportsHistoryKey>;
type ReportExportDetailOptionsInput = QueryOptionsInput<ReportExportDetailKey>;

export const reportExportsHistoryOptions = (
  key: ReportExportsHistoryOptionsInput,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: reportExportsKeys.history(key),
      queryFn: async ({ pageParam, signal }) => {
        const response = await api
          .workspaces({
            workspaceId: toSafeId<"workspace">(key.workspaceId),
          })
          .reports.get({
            query: {
              limit: key.limit,
              ...(pageParam === undefined ? {} : { cursor: pageParam }),
            },
            fetch: { signal },
          });

        return unwrapApiResponse(response);
      },
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      refetchInterval: (query) => {
        const pages = query.state.data?.pages;
        if (pages === undefined) {
          return false;
        }
        const hasNonTerminalExport = pages.some((page) =>
          page.items.some(
            ({ status }) => status === "queued" || status === "running",
          ),
        );
        return hasNonTerminalExport
          ? REPORT_EXPORT_HISTORY_POLL_INTERVAL_MS
          : false;
      },
    }),
    {
      // The export, and the file of the document it was saved as.
      resources: [
        RESOURCE_TYPE.REPORT_EXPORT,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
      ],
      scope: { type: "workspace", workspaceId: key.workspaceId },
    },
  );

export const reportExportDetailOptions = (
  key: ReportExportDetailOptionsInput,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: reportExportsKeys.detail(key),
      queryFn: async ({ signal }) => {
        const response = await api
          .workspaces({
            workspaceId: toSafeId<"workspace">(key.workspaceId),
          })
          .reports({
            exportId: toSafeId<"reportExport">(key.exportId),
          })
          .get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      staleTime: 0,
    }),
    {
      // The export, and the file of the document it was saved as.
      resources: [
        RESOURCE_TYPE.REPORT_EXPORT,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
      ],
      scope: { type: "workspace", workspaceId: key.workspaceId },
    },
  );

/** How often the recovery page rereads an export that has not settled. */
const REPORT_EXPORT_RECOVERY_POLL_INTERVAL_MS = 2000;

type ReportExportRecoveryKey = {
  exportId: string;
  userId: string;
  workspaceId: string;
};

const reportExportRecoveryKeys = {
  all: (workspaceId: string) =>
    ["report-export-recovery", workspaceId] as const,
  detail: ({ exportId, userId, workspaceId }: ReportExportRecoveryKey) =>
    [...reportExportRecoveryKeys.all(workspaceId), userId, exportId] as const,
};

/**
 * One export as the recovery page reads it, polled until it completes or
 * fails.
 */
export const reportExportRecoveryOptions = ({
  exportId,
  userId,
  workspaceId,
}: ReportExportRecoveryKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: reportExportRecoveryKeys.detail({
        exportId,
        userId,
        workspaceId,
      }),
      queryFn: async ({ signal }) => {
        const response = await api
          .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .reports({ exportId: toSafeId<"reportExport">(exportId) })
          .get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      refetchInterval: (query) => {
        const status = query.state.data?.status;
        if (status === "completed" || status === "failed") {
          return false;
        }
        // A page that says the export could not be read waits for the reader.
        if (status === undefined && query.state.status === "error") {
          return false;
        }
        return REPORT_EXPORT_RECOVERY_POLL_INTERVAL_MS;
      },
      staleTime: 0,
    }),
    {
      // The export, and the file of the document it was saved as.
      resources: [
        RESOURCE_TYPE.REPORT_EXPORT,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );

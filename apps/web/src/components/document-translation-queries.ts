import { queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { api } from "@/lib/api";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

const RUN_POLL_INTERVAL_MS = 2000;

type DocumentTranslationPreparationRef = {
  workspaceId: string;
  entityId: string;
  fieldId: string;
  entityVersionKey: number | string;
};

const documentTranslationPreparationKeys = {
  all: (workspaceId: string) =>
    ["document-translation-preparations", workspaceId] as const,
  detail: ({
    workspaceId,
    entityId,
    fieldId,
    entityVersionKey,
  }: DocumentTranslationPreparationRef) =>
    [
      ...documentTranslationPreparationKeys.all(workspaceId),
      entityId,
      fieldId,
      entityVersionKey,
    ] as const,
};

const fetchDocumentTranslationPreparation = async (
  { workspaceId, entityId, fieldId }: DocumentTranslationPreparationRef,
  signal: AbortSignal,
) => {
  const workspaceApi = api.workspaces({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });
  return unwrapApiResponse(
    await workspaceApi["document-translations"].prepare.post(
      {
        entityId: toSafeId<"entity">(entityId),
        fieldId: toSafeId<"field">(fieldId),
      },
      { fetch: { signal } },
    ),
  );
};

export const documentTranslationPreparationOptions = (
  ref: DocumentTranslationPreparationRef,
) =>
  queryOptions({
    queryKey: documentTranslationPreparationKeys.detail(ref),
    queryFn: async ({ signal }) =>
      await fetchDocumentTranslationPreparation(ref, signal),
    retry: shouldRetryAPIRequest,
    staleTime: Number.POSITIVE_INFINITY,
  });

type DocumentTranslationRunRef = {
  workspaceId: string;
  runId: string;
};

const documentTranslationRunKeys = {
  all: (workspaceId: string) =>
    ["document-translation-runs", workspaceId] as const,
  detail: ({ workspaceId, runId }: DocumentTranslationRunRef) =>
    [...documentTranslationRunKeys.all(workspaceId), "detail", runId] as const,
};

const fetchDocumentTranslationRun = async (
  { workspaceId, runId }: DocumentTranslationRunRef,
  signal?: AbortSignal,
) => {
  const workspaceApi = api.workspaces({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });
  return unwrapApiResponse(
    await workspaceApi["document-translations"]
      .runs({
        runId: toSafeId<"documentTranslationRun">(runId),
      })
      .get({ ...(signal === undefined ? {} : { fetch: { signal } }) }),
  );
};

type DocumentTranslationRunDetail = Awaited<
  ReturnType<typeof fetchDocumentTranslationRun>
>;
export type DocumentTranslationRun = DocumentTranslationRunDetail["run"];
type DocumentTranslationRunStatus = DocumentTranslationRun["status"];

export const isDocumentTranslationRunActive = (
  status: DocumentTranslationRunStatus,
): boolean => {
  switch (status) {
    case "queued":
    case "preparing":
    case "translating":
    case "assembling":
    case "validating":
      return true;
    case "completed":
    case "failed":
    case "cancelled":
      return false;
    default:
      status satisfies never;
      return panic(`Unhandled status: ${String(status)}`);
  }
};

export const documentTranslationRunOptions = (ref: DocumentTranslationRunRef) =>
  queryOptions({
    queryKey: documentTranslationRunKeys.detail(ref),
    queryFn: async ({ signal }) =>
      await fetchDocumentTranslationRun(ref, signal),
    retry: shouldRetryAPIRequest,
    staleTime: 0,
    refetchInterval: (query) => {
      const status = query.state.data?.run.status;
      if (status !== undefined) {
        return runPollInterval(status);
      }
      return query.state.error !== null &&
        shouldRetryAPIRequest(1, query.state.error)
        ? RUN_POLL_INTERVAL_MS
        : false;
    },
  });

const runPollInterval = (
  status: DocumentTranslationRunStatus,
): number | false =>
  isDocumentTranslationRunActive(status) ? RUN_POLL_INTERVAL_MS : false;

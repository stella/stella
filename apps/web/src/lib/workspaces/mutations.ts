import {
  type RefetchQueryFilters,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { panic } from "better-result";

import { IDEMPOTENCY_IN_PROGRESS_CODE } from "@stll/api-contract";
import type { MatterVisibility } from "@stll/api-contract/matter-visibility";
import { sleep } from "@stll/concurrency/sleep";

import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import {
  APIError,
  apiRetryDelayMs,
  RETRY_AFTER_MS_DETAIL,
  shouldRetryAPIRequest,
  toAPIError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import {
  queryResultWithExpectedRefusal,
  readQueryResult,
} from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";
import { isUnsavedTextRefusal } from "@/lib/workspaces/mutations/entities.logic";
import { workspacesKeys } from "@/lib/workspaces/queries";
import { useTableStore } from "@/lib/workspaces/table-store";

type CreateWorkspaceVars = {
  reference?: string;
  clientId?: string;
  memberUserIds?: string[];
  name: string;
  // Omitted: the API's default for whether `clientId` is given.
  visibility?: MatterVisibility;
};

const importRetryDelay = (attempt: number, error: unknown) => {
  const retryAfter = APIError.is(error)
    ? error.details?.[RETRY_AFTER_MS_DETAIL]
    : undefined;
  return typeof retryAfter === "number" && retryAfter > 0
    ? retryAfter
    : apiRetryDelayMs(attempt, error);
};

const importRetry = (attempt: number, error: unknown) => {
  if (
    !APIError.is(error) ||
    attempt >= 3 ||
    importRetryDelay(attempt, error) > 60_000
  ) {
    return false;
  }
  return (
    error.code === IDEMPOTENCY_IN_PROGRESS_CODE ||
    shouldRetryAPIRequest(attempt, error)
  );
};

export const classifyMatterFailure = (error: unknown) => {
  if (
    !APIError.is(error) ||
    error.transportKind !== undefined ||
    error.status >= 500 ||
    error.code === IDEMPOTENCY_IN_PROGRESS_CODE
  ) {
    return "unconfirmed";
  }
  if (error.status === 409 || error.status === 422 || error.status === 404) {
    return "failed";
  }
  return "stop";
};

export const useCreateWorkspace = ({
  refresh = "automatic",
  getSignal,
}: {
  refresh?: "automatic" | "manual";
  getSignal?: () => AbortSignal | undefined;
} = {}) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useIdempotentMutation({
    ...(refresh === "manual" && { retry: false }),
    mutationFn: resourceMutation({
      mutation: "createWorkspace",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (
        vars: CreateWorkspaceVars,
        request: IdempotentRequest,
      ) => {
        const signal = getSignal?.();
        signal?.throwIfAborted();
        // The server mints the id; a retry under the same Idempotency-Key
        // replays the first answer instead of opening a second matter.
        const send = async () =>
          await queryResultWithExpectedRefusal({
            isExpectedRefusal: (error): error is APIError => APIError.is(error),
            run: async () =>
              unwrapApiResponse(
                await api.workspaces.put(
                  {
                    ...(vars.clientId !== undefined && {
                      clientId: toSafeId<"contact">(vars.clientId),
                    }),
                    ...(vars.memberUserIds && vars.memberUserIds.length > 0
                      ? { memberUserIds: vars.memberUserIds }
                      : {}),
                    ...(vars.visibility === undefined
                      ? {}
                      : { visibility: vars.visibility }),
                    ...(vars.reference === undefined
                      ? {}
                      : { reference: vars.reference }),
                    name: vars.name,
                  },
                  request,
                ),
              ),
          });
        let response = await send();
        // Keep the original submission key through backoff. Stop immediately
        // during a delay, but let a write in flight report its destination.
        if (signal) {
          for (let attempt = 0; response.isErr() && attempt < 3; attempt++) {
            const error = response.error;
            if (!importRetry(attempt, error)) {
              break;
            }
            await sleep(importRetryDelay(attempt, error), { signal });
            signal.throwIfAborted();
            response = await send();
          }
        }
        const created = readQueryResult(response);

        return { id: toSafeId<"workspace">(created.id) };
      },
    }),
    onSuccess: async () => {
      if (refresh === "manual") {
        return;
      }
      await queryClient.invalidateQueries({
        queryKey: workspacesKeys.all,
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateWorkspace:failure",
        scope: { type: "handler", handlerId: "useCreateWorkspace:failure" },
      });
      if (refresh === "automatic") {
        notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
      }
    },
  });
};

type WorkspaceUpdateValueByType = {
  color: string | null;
  documentNamingEnabled: boolean;
  leadUserId: string | null;
  name: string;
  reference: string;
};

type WorkspaceUpdateType = keyof WorkspaceUpdateValueByType;

export type WorkspaceUpdate =
  | { type: "clientId"; value: string; expectedClientId: string | null }
  // `confirmWidening` is the person's consent to show the matter to people
  // who cannot see it now; the API refuses a widening sent without it.
  | { type: "visibility"; value: MatterVisibility; confirmWidening?: true }
  | {
      [Type in WorkspaceUpdateType]: {
        type: Type;
        value: WorkspaceUpdateValueByType[Type];
      };
    }[WorkspaceUpdateType];

type WorkspaceUpdateRefreshScope = "query-cache" | "route-metadata";

const WORKSPACE_UPDATE_REFRESH_SCOPE = {
  clientId: "query-cache",
  color: "query-cache",
  documentNamingEnabled: "query-cache",
  leadUserId: "query-cache",
  name: "route-metadata",
  reference: "query-cache",
  visibility: "query-cache",
} as const satisfies Record<
  WorkspaceUpdate["type"],
  WorkspaceUpdateRefreshScope
>;

type UpdateWorkspaceVars = {
  workspaceId: string;
  update: WorkspaceUpdate;
};

export const workspaceUpdateRefreshScope = (update: WorkspaceUpdate) =>
  WORKSPACE_UPDATE_REFRESH_SCOPE[update.type];

export const workspaceUpdateBody = (update: WorkspaceUpdate) => {
  switch (update.type) {
    case "clientId":
      return {
        clientId: toSafeId<"contact">(update.value),
        expectedClientId:
          update.expectedClientId === null
            ? null
            : toSafeId<"contact">(update.expectedClientId),
      };
    case "color":
      return { color: update.value };
    case "documentNamingEnabled":
      return { documentNamingEnabled: update.value };
    case "leadUserId":
      return { leadUserId: update.value };
    case "name":
      return { name: update.value };
    case "reference":
      return { reference: update.value };
    case "visibility":
      return update.confirmWidening
        ? { visibility: update.value, confirmWidening: true as const }
        : { visibility: update.value };
    default: {
      update satisfies never;
      return panic(`Unhandled update: ${String(update)}`);
    }
  }
};

export const workspaceUpdateInvalidationKeys = () => [workspacesKeys.all];

export const workspaceUpdateRefetchFilters = (
  workspaceId: string,
): RefetchQueryFilters[] => [
  { queryKey: workspacesKeys.all, type: "active" },
  {
    exact: true,
    queryKey: workspacesKeys.byId(workspaceId),
    type: "inactive",
  },
];

type MatterUpdateFailure = {
  error: unknown;
  message: string;
  update: WorkspaceUpdate;
};

/**
 * Reports its own failure once: in the field `showInPlace` puts it in, or as a
 * notice when that answers false, as it does once the field is gone.
 */
export const useUpdateWorkspace = (
  showInPlace: (failure: MatterUpdateFailure) => boolean = () => false,
) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const router = useRouter();

  const writeUpdate = resourceMutation({
    mutation: "updateWorkspace",
    queryClient,
    mutationFn: async ({ update, workspaceId }: UpdateWorkspaceVars) => {
      const response = await api
        .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .post(workspaceUpdateBody(update));

      if (response.error) {
        throw toAPIError(response.error);
      }
    },
  });

  return useMutation({
    // The rename field closes before the answer; see offline-writes.test.ts.
    networkMode: "online",
    mutationFn: writeUpdate,
    onSuccess: async (_data, variables) => {
      const { workspaceId } = variables;
      await Promise.all(
        workspaceUpdateInvalidationKeys().map(async (queryKey) => {
          await queryClient.invalidateQueries({
            queryKey,
            refetchType: "none",
          });
        }),
      );
      await Promise.all(
        workspaceUpdateRefetchFilters(toSafeId<"workspace">(workspaceId)).map(
          async (filters) => {
            await queryClient.refetchQueries(filters);
          },
        ),
      );
      if (workspaceUpdateRefreshScope(variables.update) === "route-metadata") {
        await router.invalidate();
      }
    },
    onError: (error, { update }) => {
      analytics.captureError(error, {
        fingerprintKey: "useUpdateWorkspace:failure",
        scope: { type: "handler", handlerId: "useUpdateWorkspace:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"), {
        showInPlace: (message) => showInPlace({ error, message, update }),
      });
    },
  });
};

type ArchiveWorkspaceVars = {
  workspaceId: string;
};

export const useArchiveWorkspace = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ workspaceId }: ArchiveWorkspaceVars) => {
      await invokeCapability("matters.archive", async (request) => {
        const response = await api
          .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .archive.post({}, request);

        return unwrapApiResponse(response);
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: workspacesKeys.all,
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useArchiveWorkspace:failure",
        scope: { type: "handler", handlerId: "useArchiveWorkspace:failure" },
      });
    },
  });
};

export const useUnarchiveWorkspace = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ workspaceId }: ArchiveWorkspaceVars) => {
      const response = await api
        .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .unarchive.post({});

      if (response.error) {
        throw toAPIError(response.error);
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: workspacesKeys.all,
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useUnarchiveWorkspace:failure",
        scope: { type: "handler", handlerId: "useUnarchiveWorkspace:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

type DeleteWorkspaceVars = {
  workspaceId: string;
  /** The answer to the question about unpublished text, if there was one. */
  confirmedUnsavedText: string | undefined;
};

/** `errorOwner` is `dialog` where a confirmation shows the failure itself. */
export const useDeleteWorkspace = ({
  errorOwner,
}: {
  errorOwner: "toast" | "dialog";
}) => {
  const analytics = useAnalytics();

  return useResourceMutation({
    retry: shouldRetryAPIRequest,
    // Organization scope: refresh the matter lists, not the deleted matter's
    // own readers, which would refetch into a 404.
    resource: {
      mutation: "deleteWorkspace",
      scope: { type: "organization" },
    },
    mutationFn: async ({
      workspaceId,
      confirmedUnsavedText,
    }: DeleteWorkspaceVars) => {
      const response = await api
        .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .delete(
          confirmedUnsavedText === undefined ? {} : { confirmedUnsavedText },
        );

      if (response.error) {
        throw toAPIError(response.error);
      }
    },
    onSuccess: (_data, { workspaceId }: DeleteWorkspaceVars) => {
      useTableStore.getState().dropMatter(workspaceId);
    },
    onError: (error) => {
      // An expected answer: the dialog asks again.
      if (!isUnsavedTextRefusal(error)) {
        analytics.captureError(error, {
          fingerprintKey: "useDeleteWorkspace:failure",
          scope: { type: "handler", handlerId: "useDeleteWorkspace:failure" },
        });
      }
      if (errorOwner === "toast") {
        notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
      }
    },
  });
};

type DuplicateWorkspaceVars = {
  workspaceId: string;
  includeContent: boolean;
};

const DUPLICATE_NETWORK_RETRIES = 3;
/** About ten minutes at the longest delay. */
const DUPLICATE_WAIT_ATTEMPTS = 120;
const DUPLICATE_RETRY_MS = 1000;
const DUPLICATE_RETRY_MAX_MS = 5000;

/**
 * Copying a matter's files can outlast one request. Every attempt carries the
 * same key, so asking again waits for the running copy and returns its matter.
 */
const awaitRunningDuplicate = (failureCount: number, error: Error) => {
  if (!APIError.is(error)) {
    return false;
  }
  if (
    error.transportKind === "timeout" ||
    error.code === IDEMPOTENCY_IN_PROGRESS_CODE
  ) {
    return failureCount < DUPLICATE_WAIT_ATTEMPTS;
  }
  return (
    error.transportKind === "network" &&
    failureCount < DUPLICATE_NETWORK_RETRIES
  );
};

/** The caller reports a failure: only it knows the notice it opened. */
export const useDuplicateWorkspace = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useIdempotentMutation({
    mutationFn: async (
      { includeContent, workspaceId }: DuplicateWorkspaceVars,
      request,
    ) => {
      const response = await api
        .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .duplicate.post({ includeContent }, request);

      return unwrapApiResponse(response);
    },
    onSuccess: () => {
      detached(
        queryClient.invalidateQueries({ queryKey: workspacesKeys.all }),
        "workspaces-mutations.invalidate",
      );
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useDuplicateWorkspace:failure",
        scope: { type: "handler", handlerId: "useDuplicateWorkspace:failure" },
      });
    },
    retry: awaitRunningDuplicate,
    retryDelay: (failureCount) =>
      Math.min(DUPLICATE_RETRY_MS * 2 ** failureCount, DUPLICATE_RETRY_MAX_MS),
  });
};

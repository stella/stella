import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";
import type { StoreApi } from "zustand";

import type { InspectorTabsStore } from "@/components/inspector/inspector-store-types";
import {
  closeInspectorTabsForEntities,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import { getCoreTranslator } from "@/i18n/translator";
import type { ExceptionFingerprintKey } from "@/lib/analytics/exception-fingerprint";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import type { UpsertFieldContent } from "@/lib/api-contract";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { replaceCachedFileName } from "@/lib/files/queries";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import { toSafeId } from "@/lib/safe-id";
import type { EntityKind, WorkspaceEntity } from "@/lib/types";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";
import { useEntityDeletionStore } from "@/lib/workspaces/entity-deletion-store";
import type {
  DeleteEntitiesVars,
  PendingDeletion,
} from "@/lib/workspaces/mutations/entities.logic";
import {
  captureDeleteAttempt,
  isUnsavedTextRefusal,
  offerDeleteUndo,
} from "@/lib/workspaces/mutations/entities.logic";
import {
  entitiesKeys,
  isEntityRowsKey,
} from "@/lib/workspaces/queries/entities.logic";

type CreateEntitiesVars = {
  type: "manual-input";
  workspaceId: string;
  kind?: EntityKind;
  parentId?: string | null;
  name: string;
};

export const useCreateEntities = () => {
  const analytics = useAnalytics();

  return useIdempotentMutation({
    mutationFn: async (
      { workspaceId, ...body }: CreateEntitiesVars,
      request,
    ) => {
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .put(
          {
            name: body.name,
            ...(body.kind !== undefined && { kind: body.kind }),
            ...(body.parentId !== undefined && {
              parentId:
                body.parentId === null
                  ? null
                  : toSafeId<"entity">(body.parentId),
            }),
          },
          request,
        );

      return unwrapApiResponse(response);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateEntities:failure",
        scope: { type: "handler", handlerId: "useCreateEntities:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

export const useDeleteEntities = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  const t = useTranslations();
  const requestDelete = (selection: DeleteEntitiesVars): void => {
    offerDeleteUndo(queryClient, selection, mutation.mutate);
  };
  const mutation = useResourceMutation({
    resource: { mutation: "deleteEntities" },
    retry: false,
    meta: { showsAhead: [] },
    onMutate: (selection: PendingDeletion) =>
      captureDeleteAttempt(queryClient, selection),
    mutationFn: async (selection: PendingDeletion) => {
      const { workspaceId, entityIds, confirmedUnsavedText } = selection;
      const attempt = captureDeleteAttempt(queryClient, selection);
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .delete({
          entityIds: entityIds.map((entityId) => toSafeId<"entity">(entityId)),
          ...(confirmedUnsavedText === undefined
            ? {}
            : { confirmedUnsavedText }),
        });

      unwrapApiResponse(response);
      // Before the matter's reads refresh, so no open tab reads what is gone.
      if (attempt.isCurrent()) {
        closeInspectorTabsForEntities(entityIds);
        // The resource refresh runs in the background. Remove confirmed rows
        // before releasing the Undo filter, even if the next read fails.
        const removed = new Set(entityIds);
        queryClient.setQueriesData<
          InfiniteData<{ entities: WorkspaceEntity[] }>
        >(
          {
            queryKey: entitiesKeys.all(workspaceId),
            predicate: ({ queryKey }) => isEntityRowsKey(queryKey),
          },
          (data) => {
            if (
              !data?.pages.some(({ entities }) =>
                entities.some(({ entityId }) => removed.has(entityId)),
              )
            ) {
              return undefined;
            }
            return {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                entities: page.entities.filter(
                  ({ entityId }) => !removed.has(entityId),
                ),
              })),
            };
          },
        );
      }
      return { changedEntities: { type: "named", entityIds } } as const;
    },
    onSettled: (_data, _error, { finish }) => finish(),
    onError: (error, { workspaceId, entityIds, name }, attempt): void => {
      // Text saved since the question: nothing was deleted, so ask again.
      if (isUnsavedTextRefusal(error)) {
        if (attempt?.isCurrent()) {
          useEntityDeletionStore
            .getState()
            .ask({ workspaceId, entityIds, name, askedAgain: true });
        }
        return;
      }
      analytics.captureError(error, {
        fingerprintKey: "useDeleteEntities:failure",
        scope: { type: "handler", handlerId: "useDeleteEntities:failure" },
      });
      if (!attempt?.isCurrent()) {
        return;
      }
      const onClick = attempt.retryAction(error, requestDelete);
      notifyUserError(error, t("errors.failedToDeleteEntities"), {
        action: onClick
          ? {
              label: t("common.retry"),
              onClick,
            }
          : undefined,
      });
    },
  });
  return requestDelete;
};

type MoveEntityVars = {
  workspaceId: string;
  entityId: string;
  parentId: string | null;
};

export const useMoveEntity = () => {
  const analytics = useAnalytics();

  return useResourceMutation({
    resource: { mutation: "moveEntity" },
    mutationFn: async ({ workspaceId, entityId, parentId }: MoveEntityVars) => {
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .move.patch({
          entityId: toSafeId<"entity">(entityId),
          parentId: parentId === null ? null : toSafeId<"entity">(parentId),
        });

      return unwrapApiResponse(response);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useMoveEntity:failure",
        scope: { type: "handler", handlerId: "useMoveEntity:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

type CreateFolderFromSelectionVars = {
  workspaceId: string;
  name: string;
  parentId: string | null;
  entityIds: readonly string[];
};

export const useCreateFolderFromSelection = () => {
  const analytics = useAnalytics();

  return useIdempotentMutation({
    mutationFn: async (
      { workspaceId, name, parentId, entityIds }: CreateFolderFromSelectionVars,
      intentRequest,
    ) =>
      await invokeCapability(
        "entities.folder-from-selection.create",
        async (request) => {
          const entitiesRoute = api.entities({
            workspaceId: toSafeId<"workspace">(workspaceId),
          });
          const response = await entitiesRoute["folder-from-selection"].post(
            {
              name,
              parentId: parentId === null ? null : toSafeId<"entity">(parentId),
              entityIds: entityIds.map((entityId) =>
                toSafeId<"entity">(entityId),
              ),
            },
            {
              ...request,
              fetch: { headers: intentRequest.headers },
            },
          );
          return unwrapApiResponse(response);
        },
      ),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateFolderFromSelection:failure",
        scope: {
          type: "handler",
          handlerId: "entities.folder-from-selection.create",
        },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

type RenameEntityVars = {
  workspaceId: string;
  entityId: string;
  name: string;
};

type RenameEntityCompletion = {
  onSuccess?: () => void;
  onError?: (error: Error) => void;
};

type RenameEntityInvocation = RenameEntityVars & {
  completion?: RenameEntityCompletion;
};

// Shared across observers, but isolated to the query client's session.
const renameQueues = new WeakMap<QueryClient, Map<string, Promise<void>>>();

export const useRenameEntity = (
  inspectorStore?: StoreApi<InspectorTabsStore>,
) => {
  const analytics = useAnalytics();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const notifyRenameFailure = (
    error: unknown,
    fingerprintKey: ExceptionFingerprintKey,
  ) => {
    analytics.captureError(error, {
      fingerprintKey,
      scope: { type: "handler", handlerId: fingerprintKey },
    });
    notifyUserError(error, t("errors.actionFailed"));
  };

  const renameEntityRequest = async ({
    workspaceId,
    entityId,
    name,
  }: RenameEntityInvocation) => {
    const response = await api
      .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
      .rename.patch({ entityId: toSafeId<"entity">(entityId), name });
    return unwrapApiResponse(response);
  };

  const renameMutation = resourceMutation({
    mutation: "renameEntity",
    queryClient,
    mutationFn: renameEntityRequest,
  });

  const mutation = useMutation({
    // The rename field closes before the answer; see offline-writes.test.ts.
    networkMode: "online",
    meta: { showsAhead: [] },
    onMutate: async ({
      workspaceId,
      entityId,
      name,
    }: RenameEntityInvocation) => {
      let queues = renameQueues.get(queryClient);
      if (!queues) {
        queues = new Map();
        renameQueues.set(queryClient, queues);
      }
      const key = JSON.stringify([workspaceId, entityId]);
      const previous = queues.get(key);
      const gate = Promise.withResolvers<undefined>();
      queues.set(key, gate.promise);
      const release = () => {
        if (queues.get(key) === gate.promise) {
          queues.delete(key);
        }
        gate.resolve(undefined);
      };
      const optimistic = await Result.tryPromise(async () => {
        await previous;
        const store = inspectorStore
          ? inspectorStore.getState()
          : useInspectorTabsStore.getState();
        const previousLabel = store.tabs.find(
          (tab) =>
            tab.type === "pdf" &&
            tab.workspaceId === workspaceId &&
            tab.entityId === entityId,
        )?.label;
        for (const tab of store.tabs) {
          if (
            tab.type === "pdf" &&
            tab.workspaceId === workspaceId &&
            tab.entityId === entityId
          ) {
            store.updateLabel(tab.id, name);
          }
        }
        return { previousLabel, release };
      });
      if (optimistic.isErr()) {
        release();
        panic("Inspector optimistic rename failed", optimistic.error);
      }
      return optimistic.value;
    },
    mutationFn: renameMutation,
    onSuccess: (data, { workspaceId, entityId }, context) => {
      const reconciled = Result.try(() => {
        const store = inspectorStore
          ? inspectorStore.getState()
          : useInspectorTabsStore.getState();
        for (const tab of store.tabs) {
          if (
            tab.type !== "pdf" ||
            tab.workspaceId !== workspaceId ||
            tab.entityId !== entityId
          ) {
            continue;
          }
          if (data.file && tab.id === data.file.fieldId) {
            store.updateFileMetadata(tab.id, {
              label: data.name,
              fileName: data.file.fileName,
            });
            continue;
          }
          store.updateLabel(tab.id, data.name);
        }
      });
      if (reconciled.isErr()) {
        analytics.captureError(reconciled.error, {
          fingerprintKey: "useRenameEntity:failure",
          scope: { type: "handler", handlerId: "useRenameEntity:failure" },
        });
      }
      if (data.file) {
        replaceCachedFileName(queryClient, {
          fieldId: data.file.fieldId,
          fileName: data.file.fileName,
          workspaceId,
        });
      }
      context.release();
    },
    onError: (error, { workspaceId, entityId, name }, context) => {
      const rolledBack = Result.try(() => {
        if (context?.previousLabel !== undefined) {
          const store = inspectorStore
            ? inspectorStore.getState()
            : useInspectorTabsStore.getState();
          for (const tab of store.tabs) {
            if (
              tab.type === "pdf" &&
              tab.workspaceId === workspaceId &&
              tab.entityId === entityId &&
              tab.label === name
            ) {
              store.updateLabel(tab.id, context.previousLabel);
            }
          }
        }
      });
      if (rolledBack.isErr()) {
        analytics.captureError(rolledBack.error, {
          fingerprintKey: "useRenameEntity:failure-2",
          scope: { type: "handler", handlerId: "useRenameEntity:failure-2" },
        });
      }
      notifyRenameFailure(error, "useRenameEntity:rename");
    },
    onSettled: (_data, error, { completion }, context) => {
      context?.release();
      const completed = Result.try(() => {
        if (error !== null) {
          completion?.onError?.(error);
          return;
        }
        completion?.onSuccess?.();
      });
      if (completed.isErr()) {
        notifyRenameFailure(completed.error, "useRenameEntity:completion");
      }
    },
  });

  // Observer callbacks only run for the latest invocation. Carry completion
  // handlers in the variables so every mutation owns its settlement instead.
  return {
    ...mutation,
    mutate: (
      variables: RenameEntityVars,
      completion?: RenameEntityCompletion,
    ) =>
      mutation.mutate({ ...variables, ...(completion ? { completion } : {}) }),
    mutateAsync: async (
      variables: RenameEntityVars,
      completion?: RenameEntityCompletion,
    ) =>
      mutation.mutateAsync({
        ...variables,
        ...(completion ? { completion } : {}),
      }),
  };
};

type UpsertFieldVars = {
  expectedFieldId: string;
  workspaceId: string;
  propertyId: string;
  entityId: string;
  content: UpsertFieldContent;
};

/**
 * Write one field. The bare request, for a caller that settles a batch of
 * writes itself (one invalidation, one toast) instead of per write.
 */
export const upsertFieldRequest = async ({
  expectedFieldId,
  workspaceId,
  propertyId,
  entityId,
  content,
}: UpsertFieldVars) => {
  const response = await api
    .fields({ workspaceId: toSafeId<"workspace">(workspaceId) })
    .post({
      expectedFieldId:
        expectedFieldId === "empty"
          ? "empty"
          : toSafeId<"field">(expectedFieldId),
      propertyId: toSafeId<"property">(propertyId),
      entityId: toSafeId<"entity">(entityId),
      content,
    });

  return unwrapApiResponse(response);
};

type UpdateKanbanPlacementVars = {
  expectedUpdatedAt: string;
  workspaceId: string;
  entityId: string;
  status?: string | undefined;
  fields: {
    expectedFieldId: string;
    propertyId: string;
    content: UpsertFieldContent;
  }[];
};

/** Move one card to a subgroup cell: its column and lane in one request. */
export const updateKanbanPlacementRequest = async ({
  expectedUpdatedAt,
  workspaceId,
  entityId,
  status,
  fields,
}: UpdateKanbanPlacementVars) => {
  const fieldsApi = api.fields({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });

  const response = await fieldsApi["kanban-placement"].patch({
    expectedUpdatedAt,
    entityId: toSafeId<"entity">(entityId),
    ...(status !== undefined && { status }),
    fields: fields.map(({ propertyId, content, expectedFieldId }) => ({
      expectedFieldId:
        expectedFieldId === "empty"
          ? "empty"
          : toSafeId<"field">(expectedFieldId),
      propertyId: toSafeId<"property">(propertyId),
      content,
    })),
  });

  return unwrapApiResponse(response);
};

export const useUpsertField = () => {
  const analytics = useAnalytics();
  const t = useTranslations();

  return useMutation({
    mutationFn: upsertFieldRequest,

    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useUpsertField:failure",
        scope: { type: "handler", handlerId: "useUpsertField:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};

import type { QueryClient } from "@tanstack/react-query";

import { stellaToast } from "@stll/ui/toast";

import { getCoreTranslator } from "@/i18n/translator";
import {
  captureSessionQueryOwner,
  isCurrentSessionQueryOwner,
  isObservedSessionQueryOwner,
} from "@/lib/account/auth-query-owner";
import { shouldRetryAPIRequest } from "@/lib/errors/api";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { workspacesKeys } from "@/lib/workspaces/queries.logic";
import {
  entitiesKeys,
  isEntityCollectionQueryKey,
} from "@/lib/workspaces/queries/entities.logic";
import { taskKeys } from "@/lib/workspaces/queries/tasks.logic";

type InvalidateDeletedEntityQueriesOptions = {
  queryClient: QueryClient;
  workspaceId: string;
  entityIds: readonly string[];
};

export const invalidateDeletedEntityQueries = async ({
  queryClient,
  workspaceId,
  entityIds,
}: InvalidateDeletedEntityQueriesOptions): Promise<void> => {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: entitiesKeys.all(workspaceId),
      predicate: ({ queryKey }) => isEntityCollectionQueryKey(queryKey),
    }),
    ...entityIds.map(
      async (entityId) =>
        await queryClient.invalidateQueries({
          queryKey: entitiesKeys.detail(workspaceId, entityId),
        }),
    ),
    queryClient.invalidateQueries({
      queryKey: taskKeys.all(workspaceId),
    }),
    queryClient.invalidateQueries({
      queryKey: workspacesKeys.overview(workspaceId),
    }),
  ]);
};

export type DeleteEntitiesVars = {
  workspaceId: string;
  entityIds: string[];
  name: string | null;
};

// A toast can outlive the menu, the selection and even the signed-in account.
export const captureDeleteAttempt = (
  queryClient: QueryClient,
  selection: DeleteEntitiesVars,
) => {
  const owner = captureSessionQueryOwner(queryClient);
  const target = { ...selection, entityIds: [...selection.entityIds] };
  return {
    isCurrent: () => isObservedSessionQueryOwner(queryClient, owner),
    retryAction: (
      error: unknown,
      submit: (request: DeleteEntitiesVars) => void,
    ) => {
      if (!shouldRetryAPIRequest(0, error)) {
        return undefined;
      }
      return () => {
        if (isObservedSessionQueryOwner(queryClient, owner)) {
          submit(target);
        }
      };
    },
  };
};

const DELETE_UNDO_MS = 6000;
const pendingDeletes = new WeakMap<QueryClient, Set<string>>();

// The toast owns the deadline, including pauses for keyboard focus and hover.
// Its action runs before onClose. No request exists until that close.
export const offerDeleteUndo = (
  queryClient: QueryClient,
  selection: DeleteEntitiesVars,
  submit: (request: DeleteEntitiesVars) => void,
) => {
  const t = getCoreTranslator();
  const owner = captureSessionQueryOwner(queryClient);
  if (!owner) {
    notifyUserProblem("expected", t("errors.failedToDeleteEntities"));
    return;
  }
  const pending = pendingDeletes.get(queryClient) ?? new Set<string>();
  const entityIds = [...selection.entityIds];
  if (entityIds.some((id) => pending.has(id))) {
    stellaToast.add({
      title: t("errors.actionAdmission.concurrencyBusy"),
      type: "info",
    });
    return;
  }
  pendingDeletes.set(queryClient, pending);
  for (const id of entityIds) {
    pending.add(id);
  }
  const target = { ...selection, entityIds };
  let state: "pending" | "cancelled" | "closed" = "pending";
  stellaToast.add({
    type: "info",
    title: t("common.deleting"),
    description:
      target.name ?? t("common.selectedCount", { count: entityIds.length }),
    timeout: DELETE_UNDO_MS,
    action: {
      label: t("common.undo"),
      onClick: () => {
        if (state === "pending") {
          state = "cancelled";
        }
      },
    },
    onClose: () => {
      if (state === "closed") {
        return;
      }
      const commit = state === "pending";
      state = "closed";
      for (const id of entityIds) {
        pending.delete(id);
      }
      if (!commit || !isObservedSessionQueryOwner(queryClient, owner)) {
        return;
      }
      // A failed refresh preserves completion ownership but cannot authorize a new write.
      if (!isCurrentSessionQueryOwner(queryClient, owner)) {
        notifyUserProblem("expected", t("errors.failedToDeleteEntities"));
        return;
      }
      submit(target);
    },
  });
};

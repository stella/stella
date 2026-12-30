import type { QueryClient } from "@tanstack/react-query";

import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import { stellaToast } from "@stll/ui/toast";

import { getCoreTranslator } from "@/i18n/translator";
import {
  captureSessionQueryOwner,
  isCurrentSessionQueryOwner,
  isObservedSessionQueryOwner,
} from "@/lib/account/auth-query-owner";
import { APIError, shouldRetryAPIRequest } from "@/lib/errors/api";
import { notifyUserProblem } from "@/lib/errors/user-toast";

export type DeleteEntitiesVars = {
  workspaceId: string;
  entityIds: string[];
  name: string | null;
  /** The answer to the question about unpublished text, if there was one. */
  confirmedUnsavedText?: string | undefined;
};

const UNSAVED_TEXT_CODE = "unsaved_text_would_end" satisfies ApiRefusalCode;

/** Nothing was deleted: there is unpublished text nobody was asked about. */
export const isUnsavedTextRefusal = (error: unknown): boolean =>
  APIError.is(error) && error.code === UNSAVED_TEXT_CODE;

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

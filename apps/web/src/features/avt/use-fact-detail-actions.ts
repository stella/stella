import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  withFactDetailChanges,
  withFactDetails,
} from "@/features/avt/fact-details.logic";
import type { SaveState } from "@/features/avt/save-state.logic";
import { readTargetIds, saveStateOf } from "@/features/avt/save-state.logic";
import type {
  FactDetailChanges,
  FactDetails,
  ListItem,
} from "@/features/avt/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import { toSafeId } from "@/lib/safe-id";
import { legalListItemsOptions } from "@/lib/workspaces/queries/legal-lists";

type ListScope = {
  workspaceId: string;
  listId: string;
};

const factDetailsMutationKey = ({ workspaceId, listId }: ListScope) =>
  ["avt", workspaceId, "fact-details", listId] as const;

type SaveVariables = {
  targetIds: [ListItem["id"]];
  changes: FactDetailChanges;
};

type PreviousDetails = { previous: FactDetails | null };

/**
 * Evidential-detail edits on a list's facts. Each edit is its own PUT of the
 * details it changes: the fact shows them at once, the stored detail replaces
 * it on success, and a failure restores the previous detail with a toast.
 */
export const useFactDetailActions = (scope: ListScope) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const itemsQuery = {
    workspaceId: scope.workspaceId,
    listId: scope.listId,
    viewer: { userId: user.id, organizationId: user.activeOrganizationId },
  };
  const itemsKey = legalListItemsOptions(itemsQuery).queryKey;
  const mutationKey = factDetailsMutationKey(scope);

  const writeDetails = (
    itemEntityId: ListItem["id"],
    details: FactDetails | null,
  ) => {
    queryClient.setQueryData(itemsKey, (current) =>
      current === undefined
        ? current
        : {
            ...current,
            pages: withFactDetails(current.pages, itemEntityId, details),
          },
    );
  };

  const save = useMutation({
    mutationKey,
    scope: { id: mutationKey.join(":") },
    mutationFn: async ({
      targetIds: [itemEntityId],
      changes,
    }: SaveVariables) => {
      const listsApi = api.lists({
        workspaceId: toSafeId<"workspace">(scope.workspaceId),
      });
      return unwrapApiResponse(
        await listsApi["item-fact-details"].put({
          ...changes,
          listId: toSafeId<"legalList">(scope.listId),
          itemEntityId,
        }),
      );
    },
    meta: { showsAhead: [{ queryKey: itemsKey, exact: true }] },
    onMutate: async ({
      targetIds: [itemEntityId],
      changes,
    }): Promise<PreviousDetails> => {
      await queryClient.cancelQueries({ queryKey: itemsKey });
      const previous =
        queryClient
          .getQueryData(itemsKey)
          ?.pages.flatMap((page) => page.items)
          .find((item) => item.id === itemEntityId)?.factDetails ?? null;
      writeDetails(itemEntityId, withFactDetailChanges(previous, changes));
      return { previous };
    },
    onSuccess: async ({ itemEntityId, ...stored }) => {
      writeDetails(itemEntityId, stored);
      // A changed date can move the fact in the list read by date.
      await queryClient.invalidateQueries({
        queryKey: legalListItemsOptions({ ...itemsQuery, order: "date" })
          .queryKey,
      });
    },
    onError: (error, { targetIds: [itemEntityId] }, context) => {
      if (context !== undefined) {
        writeDetails(itemEntityId, context.previous);
      }
      analytics.captureError(error, {
        fingerprintKey: "useFactDetailActions:failure",
        scope: { type: "handler", handlerId: "useFactDetailActions:failure" },
      });
      notifyUserError(error, t("avt.save.failedTitle"));
    },
  });

  return {
    saveDetails: (itemEntityId: ListItem["id"], changes: FactDetailChanges) => {
      save.mutate({ targetIds: [itemEntityId], changes });
    },
    /**
     * Saves and says whether the edit is stored. Awaits this edit alone, also
     * when another one follows it. `onError` above has reported a refusal.
     */
    saveDetailsAndConfirm: async (
      itemEntityId: ListItem["id"],
      changes: FactDetailChanges,
    ): Promise<"saved" | "refused"> => {
      const result = await Result.tryPromise(
        async () =>
          await save.mutateAsync({ targetIds: [itemEntityId], changes }),
      );
      return result.isOk() ? "saved" : "refused";
    },
  };
};

/** The save indicator for one fact, derived from this list's detail PUTs. */
export const useFactSaveState = (
  scope: ListScope,
  itemEntityId: ListItem["id"],
): SaveState => {
  const entries = useObservedMutationState({
    filters: { mutationKey: factDetailsMutationKey(scope) },
    select: (state) => ({
      targetIds: readTargetIds(state.variables),
      status: state.status,
    }),
  });
  return saveStateOf(entries, itemEntityId);
};

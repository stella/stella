import { useMutation, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { CorrespondenceHandlingState } from "@stll/api-contract/correspondence";

import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import {
  correspondenceAddressOptions,
  correspondenceKeys,
} from "@/lib/workspaces/queries/correspondence";

type UpdateCorrespondenceVars = {
  workspaceId: string;
  correspondenceId: string;
} & (
  | { type: "set_handling"; handlingState: CorrespondenceHandlingState }
  | { type: "assign"; assigneeId: string | null }
);

export const useUpdateCorrespondence = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const t = useTranslations();

  return useMutation({
    mutationFn: async ({
      workspaceId,
      correspondenceId,
      ...body
    }: UpdateCorrespondenceVars): Promise<void> => {
      const endpoint = api
        .workspaces({ workspaceId })
        .correspondence({ correspondenceId });
      switch (body.type) {
        case "set_handling":
          unwrapApiResponse(
            await endpoint.patch({ handlingState: body.handlingState }),
          );
          return;
        case "assign":
          unwrapApiResponse(
            await endpoint.patch({
              assigneeId:
                body.assigneeId === null
                  ? null
                  : toSafeId<"user">(body.assigneeId),
            }),
          );
          return;
        default: {
          body satisfies never;
          return panic("Unhandled correspondence update command");
        }
      }
    },
    onSuccess: async (_result, { workspaceId }) => {
      await queryClient.invalidateQueries({
        queryKey: correspondenceKeys.all(workspaceId),
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useUpdateCorrespondence:failure",
        scope: {
          type: "handler",
          handlerId: "useUpdateCorrespondence:failure",
        },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};

export const useRotateCorrespondenceAddress = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const t = useTranslations();

  return useMutation({
    mutationFn: async ({
      workspaceId,
    }: {
      workspaceId: string;
      /** The confirmation that replaces an address shows its own failure. */
      errorOwner: "toast" | "dialog";
    }) => {
      const response = await api
        .workspaces({ workspaceId })
        .correspondence.address.post();
      return unwrapApiResponse(response);
    },
    onSuccess: async ({ address }, { workspaceId }) => {
      // The page must know the new address even when it cannot be read back:
      // asking for one again would end it.
      queryClient.setQueryData(
        correspondenceAddressOptions(workspaceId).queryKey,
        { address, setupHint: null },
      );
      await queryClient.invalidateQueries({
        queryKey: correspondenceKeys.address(workspaceId),
      });
    },
    onError: (error, { errorOwner }) => {
      analytics.captureError(error, {
        fingerprintKey: "useRotateCorrespondenceAddress:failure",
        scope: {
          type: "handler",
          handlerId: "useRotateCorrespondenceAddress:failure",
        },
      });
      if (errorOwner === "toast") {
        notifyUserError(error, t("errors.actionFailed"));
      }
    },
  });
};

export const useRevokeCorrespondenceAddress = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      workspaceId,
    }: {
      workspaceId: string;
    }): Promise<void> => {
      const response = await api
        .workspaces({ workspaceId })
        .correspondence.address.delete();
      unwrapApiResponse(response);
    },
    onSuccess: async (_result, { workspaceId }) => {
      queryClient.setQueryData(
        correspondenceAddressOptions(workspaceId).queryKey,
        { address: null, setupHint: null },
      );
      await queryClient.invalidateQueries({
        queryKey: correspondenceKeys.address(workspaceId),
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useRevokeCorrespondenceAddress:failure",
        scope: {
          type: "handler",
          handlerId: "useRevokeCorrespondenceAddress:failure",
        },
      });
    },
  });
};

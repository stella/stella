import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";

import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { fieldIssueOrToast, notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import { toSafeId } from "@/lib/safe-id";
import type { ViewLayout } from "@/lib/types";
import { viewTemplateKeys } from "@/lib/workspaces/queries/view-templates";

type CreateViewTemplateVars = {
  workspaceId: string;
  name: string;
  layout: ViewLayout;
};

type CreateViewTemplateOptions = {
  /** Whether the name field that shows a verdict on the name is on screen. */
  isFormOpen: () => boolean;
};

export const useCreateViewTemplate = ({
  isFormOpen,
}: CreateViewTemplateOptions) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const organizationId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const userId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.id,
  });

  return useIdempotentMutation({
    mutationFn: async (
      { workspaceId, ...body }: CreateViewTemplateVars,
      request,
    ) => {
      const response = await api["view-templates"]({
        workspaceId: toSafeId<"workspace">(workspaceId),
      }).put(body, request);
      return { data: unwrapApiResponse(response), workspaceId };
    },
    onSuccess: () => {
      detached(
        queryClient.invalidateQueries({
          queryKey: viewTemplateKeys.all({ organizationId, userId }),
        }),
        "view-templates.invalidate",
      );
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateViewTemplate:failure",
        scope: { type: "handler", handlerId: "useCreateViewTemplate:failure" },
      });
      // The dialog shows a verdict on the name under its field.
      fieldIssueOrToast(
        error,
        "name",
        getCoreTranslator()("errors.failedToSaveTemplate"),
        isFormOpen,
      );
    },
  });
};

type DeleteViewTemplateVars = {
  workspaceId: string;
  templateId: string;
};

export const useDeleteViewTemplate = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const organizationId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const userId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.id,
  });

  return useMutation({
    mutationFn: async ({ workspaceId, templateId }: DeleteViewTemplateVars) => {
      const response = await api["view-templates"]({
        workspaceId: toSafeId<"workspace">(workspaceId),
      })({
        templateId: toSafeId<"workspaceViewTemplate">(templateId),
      }).delete();
      return { data: unwrapApiResponse(response), workspaceId };
    },
    onSuccess: () => {
      detached(
        queryClient.invalidateQueries({
          queryKey: viewTemplateKeys.all({ organizationId, userId }),
        }),
        "view-templates.invalidate",
      );
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useDeleteViewTemplate:failure",
        scope: { type: "handler", handlerId: "useDeleteViewTemplate:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

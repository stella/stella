import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { OrganizationAiClientAccessMode } from "@stll/api-contract/ai-client-access";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * Who may connect AI assistants (Claude, ChatGPT, Claude Code, Codex, the
 * stella CLI and API keys; not stella's own apps) to the organization's
 * data: the policy, the members an owner or admin allowed, and how many
 * members limiting access would disconnect. Only owners and admins read or
 * change it.
 */

type AiClientAccessCaller = {
  organizationId: string;
  userId: string;
};

export const organizationAiClientAccessOptions = ({
  organizationId,
  userId,
}: AiClientAccessCaller) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        "organization-ai-client-access",
        organizationId,
        userId,
      ] as const,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["organization-settings"]["ai-clients"].get({
            fetch: { signal },
          }),
        ),
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );

export const useUpdateAiClientPolicy = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resourceMutation({
      mutation: "updateOrganizationAiClientPolicy",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (mode: OrganizationAiClientAccessMode) =>
        await invokeAppOnlyWrite(
          "organization-settings.ai-clients.policy.put",
          async () =>
            unwrapApiResponse(
              await api["organization-settings"]["ai-clients"].policy.put({
                mode,
              }),
            ),
        ),
    }),
    onError: (error) => notifyUserError(error, t("errors.actionFailed")),
  });
};

export const useUpdateMemberAiClientAccess = (memberId: string) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resourceMutation({
      mutation: "updateMemberAiClientAccess",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (allowed: boolean) =>
        await invokeAppOnlyWrite(
          "organization-settings.ai-clients.members.put",
          async () =>
            unwrapApiResponse(
              await api["organization-settings"]["ai-clients"]
                .members({ memberId })
                .put({ allowed }),
            ),
        ),
    }),
    onError: (error) => notifyUserError(error, t("errors.actionFailed")),
  });
};

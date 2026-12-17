import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import type { WebApiRoutes } from "@/lib/api-contract";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { type SafeId, toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type SkillAccess =
  WebApiRoutes["skills"]["access"]["list"]["get"]["response"][200];
export type SkillReviewSuggestion = SkillAccess["suggestion"];
export type SkillReviewPolicy =
  WebApiRoutes["skills"][":skillId"]["get"]["response"][200]["reviewPolicy"];
export type ListedGrant = SkillAccess["grants"][number];
export type SkillGrant = Omit<ListedGrant, "granteeName" | "skillName">;
export type GrantTarget = Omit<SkillGrant, "tier">;
export type AccessCommand =
  | GrantCommand
  | {
      type: "policy";
      skillId: SafeId<"agentSkill">;
      reviewPolicy: SkillReviewPolicy;
    };
export type GrantCommand =
  { type: "set"; grant: SkillGrant } | { type: "remove"; target: GrantTarget };

type SkillAccessQuery = { organizationId: string; userId: string } & (
  { type: "skill"; skillId: string } | { type: "group"; groupId: string }
);

export const skillAccessOptions = (input: SkillAccessQuery) => {
  const { organizationId, userId } = input;
  const query =
    input.type === "skill"
      ? { skillId: toSafeId<"agentSkill">(input.skillId) }
      : { groupId: toSafeId<"organizationGroup">(input.groupId) };
  return resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...knowledgeKeys.skills.user(organizationId, userId),
        "access",
        query,
      ] as const,
      queryFn: async ({ signal }) => {
        const readPage = async (cursor?: string): Promise<SkillAccess> =>
          unwrapApiResponse(
            await api.skills.access.list.get({
              query: cursor ? { ...query, cursor } : query,
              fetch: { signal },
            }),
          );
        let page = await readPage();
        // Only the first page reads the cited provisions.
        const { suggestion } = page;
        const grants = [...page.grants];
        const seen = new Set<string>();
        while (page.nextCursor !== null) {
          if (seen.has(page.nextCursor)) {
            return panic("Skill grant pagination did not advance");
          }
          seen.add(page.nextCursor);
          page = await readPage(page.nextCursor);
          grants.push(...page.grants);
        }
        return { ...page, suggestion, grants };
      },
    }),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL, RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );
};

export const useManageSkillAccess = (
  acknowledge: (change: {
    skillId: string;
    expectedUpdatedAt: string;
    updatedAt: string;
  }) => void,
) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resourceMutation({
      mutation: "manageSkillAccess",
      scope: { type: "organization" },
      queryClient,
      mutationFn: async (command: AccessCommand) => {
        if (command.type === "remove") {
          return invokeCapability("skills.access.remove", async (request) =>
            unwrapApiResponse(
              await api.skills.access.remove.post(command.target, request),
            ),
          );
        }
        const payload =
          command.type === "set"
            ? command.grant
            : { skillId: command.skillId, reviewPolicy: command.reviewPolicy };
        const result = await invokeCapability(
          "skills.access.update",
          async (request) =>
            unwrapApiResponse(
              await api.skills.access.set.post(payload, request),
            ),
        );
        // Switching back to Instructions can unmount the access row before
        // this write completes. The open editor still needs its new base.
        if (
          command.type === "policy" &&
          result.previousUpdatedAt &&
          result.updatedAt &&
          result.previousUpdatedAt !== result.updatedAt
        ) {
          acknowledge({
            skillId: command.skillId,
            expectedUpdatedAt: result.previousUpdatedAt,
            updatedAt: result.updatedAt,
          });
        }
        return result;
      },
    }),
    onError: (error) => notifyUserError(error, t("errors.actionFailed")),
  });
};

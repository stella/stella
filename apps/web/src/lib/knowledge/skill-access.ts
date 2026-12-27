import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { pushEach } from "@stll/collections";

import { api } from "@/lib/api";
import type { WebApiRoutes } from "@/lib/api-contract";
import {
  invokeAppOnlyWrite,
  invokeCapability,
} from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type SkillAccess =
  WebApiRoutes["skills"]["access"]["list"]["get"]["response"][200];
export type ListedGrant = SkillAccess["grants"][number];
export type SkillGrant = Omit<ListedGrant, "granteeName" | "skillName">;
export type GrantTarget = Omit<SkillGrant, "tier">;
export type GrantCommand =
  { type: "set"; grant: SkillGrant } | { type: "remove"; target: GrantTarget };

type SkillAccessQuery = { organizationId: string; userId: string } & (
  | { type: "skill"; skillId: string; sharing?: boolean }
  | { type: "group"; groupId: string }
);

export const skillAccessOptions = (input: SkillAccessQuery) => {
  const { organizationId, userId } = input;
  const query =
    input.type === "skill"
      ? {
          skillId: toSafeId<"agentSkill">(input.skillId),
          ...(input.sharing && { sharing: "yes" as const }),
        }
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
        const grants = [...page.grants];
        const seen = new Set<string>();
        while (page.nextCursor !== null) {
          if (seen.has(page.nextCursor)) {
            return panic("Skill grant pagination did not advance");
          }
          seen.add(page.nextCursor);
          page = await readPage(page.nextCursor);
          pushEach(grants, page.grants);
        }
        return { canAdmin: page.canAdmin, grants };
      },
    }),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL, RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );
};

export const useManageSkillAccess = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resourceMutation({
      mutation: "manageSkillAccess",
      scope: { type: "organization" },
      queryClient,
      mutationFn: async (command: GrantCommand) =>
        command.type === "set"
          ? invokeCapability("skills.access.update", async (request) =>
              unwrapApiResponse(
                await api.skills.access.set.post(command.grant, request),
              ),
            )
          : invokeCapability("skills.access.remove", async (request) =>
              unwrapApiResponse(
                await api.skills.access.remove.post(command.target, request),
              ),
            ),
    }),
    onError: (error) =>
      notifyUserError(error, t("knowledge.agentSkills.accessNotChanged")),
  });
};

export const sharingOptions = (
  organizationId: string,
  userId: string,
  id: string,
) => {
  const skillId = toSafeId<"agentSkill">(id);
  return resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...knowledgeKeys.skills.user(organizationId, userId),
        "sharing",
        skillId,
      ] as const,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.skills({ skillId }).share.get({ fetch: { signal } }),
        ),
      staleTime: 0,
    }),
    {
      resources: [
        RESOURCE_TYPE.AGENT_SKILL,
        RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );
};

export const useSaveSkillAccess = (id: string) => {
  const queryClient = useQueryClient();
  const skill = api.skills({ skillId: toSafeId<"agentSkill">(id) });
  const save = resourceMutation({
    mutation: "manageSkillAccess",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (body: Parameters<typeof skill.share.post>[0]) =>
      await invokeAppOnlyWrite("skills.share.create", async () =>
        unwrapApiResponse(await skill.share.post(body)),
      ),
  });
  return useMutation({ mutationFn: save });
};

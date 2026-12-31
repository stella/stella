import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * The chat's skill build, or what its first write stores. The chat
 * writes it too: `use-chat-session` refetches it after each such call.
 */
export const threadSkillBuildOptions = (
  organizationId: string,
  userId: string,
  threadId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.build(organizationId, userId, threadId),
      queryFn: async ({ signal }) => {
        const response = await api["skill-builds"]
          .threads({ threadId: toSafeId<"chatThread">(threadId) })
          .get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL],
      scope: { type: "organization", organizationId, userId },
      keptCurrentBy: ["editSkillBuild"],
    },
  );

/** How far stella checked a skill's citations; null when nothing was recorded. */
export const skillCitationCheckOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.citationCheck(
        organizationId,
        userId,
        skillId,
      ),
      queryFn: async ({ signal }) => {
        const skill = api["skill-builds"].skills({
          skillId: toSafeId<"agentSkill">(skillId),
        });
        const response = await skill["citation-check"].get({
          fetch: { signal },
        });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL],
      scope: { type: "organization", organizationId, userId },
    },
  );

export type SkillBuildRead = Awaited<
  ReturnType<NonNullable<ReturnType<typeof threadSkillBuildOptions>["queryFn"]>>
>;
export type SkillBuild = NonNullable<SkillBuildRead["build"]>;

export const skillCitationReviewOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...knowledgeKeys.skills.citationCheck(organizationId, userId, skillId),
        "review",
      ],
      queryFn: async ({ signal }) => {
        const skill = api["skill-builds"].skills({
          skillId: toSafeId<"agentSkill">(skillId),
        });
        const response = await skill["citation-review"].get({
          fetch: { signal },
        });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL],
      keptCurrentBy: ["decideSkillCitation"],
      scope: { type: "organization", organizationId, userId },
    },
  );

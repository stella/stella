import { queryOptions } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * The chat's skill build, or null before anything was recorded. The chat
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
    { type: "independent" },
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
    { type: "independent" },
  );

export type SkillBuild = NonNullable<
  Awaited<
    ReturnType<
      NonNullable<ReturnType<typeof threadSkillBuildOptions>["queryFn"]>
    >
  >["build"]
>;

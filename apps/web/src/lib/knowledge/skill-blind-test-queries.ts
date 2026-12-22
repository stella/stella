import { queryOptions } from "@tanstack/react-query";

import { SKILL_BLIND_TEST_ACTIVE_STATUSES } from "@stll/api-contract/skill-blind-test";
import type { SkillBlindTestStatus } from "@stll/api-contract/skill-blind-test";

import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** A step takes minutes, so a running test is asked about calmly. */
const RUNNING_POLL_INTERVAL_MS = 5000;

const ACTIVE_STATUSES: ReadonlySet<SkillBlindTestStatus> = new Set(
  SKILL_BLIND_TEST_ACTIVE_STATUSES,
);
export const isBlindTestActive = (status: SkillBlindTestStatus): boolean =>
  ACTIVE_STATUSES.has(status);

/** The reader's own blind tests of one skill, newest first. */
export const skillBlindTestsOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.blindTestsOf(
        organizationId,
        userId,
        skillId,
      ),
      queryFn: async ({ signal }) => {
        const response = await api["skill-blind-tests"]
          .skills({ skillId: toSafeId<"agentSkill">(skillId) })
          .get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      refetchInterval: ({ state }) =>
        state.data?.tests.some(({ status }) => isBlindTestActive(status))
          ? RUNNING_POLL_INTERVAL_MS
          : false,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

/** One blind test, with everything its state lets the author see. */
export const skillBlindTestOptions = (
  organizationId: string,
  userId: string,
  testId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.blindTest(organizationId, userId, testId),
      queryFn: async ({ signal }) => {
        const response = await api["skill-blind-tests"]({
          testId: toSafeId<"skillBlindTest">(testId),
        }).get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      refetchInterval: ({ state }) =>
        state.data !== undefined && isBlindTestActive(state.data.status)
          ? RUNNING_POLL_INTERVAL_MS
          : false,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

export type SkillBlindTestSummary = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillBlindTestsOptions>["queryFn"]>>
>["tests"][number];
export type SkillBlindTest = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillBlindTestOptions>["queryFn"]>>
>;
export type OpenSkillBlindTest = Extract<
  SkillBlindTest["access"],
  { type: "open" }
>;

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type {
  SkillBlindTestDecision,
  SkillBlindTestPoint,
} from "@stll/api-contract/skill-blind-test";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";

type UseBlindTestActionsOptions = {
  organizationId: string;
  testId: string;
  userId: string;
};

/** What the author can do with one test. Each write is followed by a fresh
 *  read of the test and the list, before the control is usable again. */
export const useBlindTestActions = ({
  organizationId,
  testId,
  userId,
}: UseBlindTestActionsOptions) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const endpoint = api["skill-blind-tests"]({
    testId: toSafeId<"skillBlindTest">(testId),
  });
  const settled = {
    onError: (error: unknown) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
    onSettled: async () =>
      await queryClient.invalidateQueries({
        queryKey: knowledgeKeys.skills.blindTests(organizationId, userId),
      }),
  };
  return {
    confirmPoints: useMutation({
      mutationFn: async (points: SkillBlindTestPoint[]) =>
        await invokeAppOnlyWrite("skill-blind-tests.confirm-points", async () =>
          unwrapApiResponse(await endpoint.points.put({ points })),
        ),
      ...settled,
    }),
    runAgain: useMutation({
      mutationFn: async () =>
        await invokeAppOnlyWrite("skill-blind-tests.run-again", async () =>
          unwrapApiResponse(await endpoint["run-again"].post()),
        ),
      ...settled,
    }),
    stop: useMutation({
      mutationFn: async () =>
        await invokeAppOnlyWrite("skill-blind-tests.stop", async () =>
          unwrapApiResponse(await endpoint.stop.post()),
        ),
      ...settled,
    }),
    decide: useMutation({
      mutationFn: async (body: {
        pointId: string;
        decision: SkillBlindTestDecision | null;
      }) =>
        await invokeAppOnlyWrite("skill-blind-tests.decide", async () =>
          unwrapApiResponse(await endpoint.decisions.post(body)),
        ),
      ...settled,
    }),
    remove: useMutation({
      mutationFn: async () =>
        await invokeAppOnlyWrite("skill-blind-tests.delete", async () =>
          unwrapApiResponse(await endpoint.delete()),
        ),
      onError: settled.onError,
      // The deleted test itself is not read again.
      onSuccess: async () =>
        await queryClient.invalidateQueries({
          queryKey: knowledgeKeys.skills.blindTestLists(organizationId, userId),
        }),
    }),
  };
};
export type BlindTestActions = ReturnType<typeof useBlindTestActions>;

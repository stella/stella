import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { requeueBlindTest } from "@/api/lib/skill-blind-tests/store";

import { continueBlindTest } from "./continue";
import { startBlindTestJob } from "./job";
import { skillBlindTestParamsSchema } from "./schema";

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "skill-blind-tests.start" },
  permissions: { agentSkill: ["create"], chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  realtime: noResourceSetUpdates(
    "A blind test is private to its author, whose page reads its tests again after each write.",
  ),
  params: skillBlindTestParamsSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "One conditional update moves the test on; a repeat finds it moved and changes nothing.",
  },
} satisfies HandlerConfig;

/** Run a failed or stopped test on from the first step it lacks. */
export const createRunSkillBlindTestAgain = ({
  startJob = startBlindTestJob,
}: { startJob?: typeof startBlindTestJob } = {}) =>
  createSafeRootHandler(
    config,
    async function* ({
      params: { testId },
      recordAuditEvent,
      safeDb,
      session,
      user,
    }) {
      const outcome = yield* Result.await(
        continueBlindTest(
          {
            id: testId,
            organizationId: session.activeOrganizationId,
            userId: user.id,
          },
          {
            safeDb,
            startJob,
            requeue: async (tx, key) =>
              await requeueBlindTest(tx, key, recordAuditEvent),
          },
        ),
      );
      return Result.ok(outcome);
    },
  );

export default createRunSkillBlindTestAgain();

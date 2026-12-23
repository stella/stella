import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { confirmBlindTestPoints } from "@/api/lib/skill-blind-tests/store";

import { continueBlindTest } from "./continue";
import { startBlindTestJob } from "./job";
import {
  confirmSkillBlindTestPointsBodySchema,
  skillBlindTestParamsSchema,
} from "./schema";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { agentSkill: ["create"], chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  realtime: noResourceSetUpdates(
    "A blind test is private to its author, whose page reads its tests again after each write.",
  ),
  params: skillBlindTestParamsSchema,
  body: confirmSkillBlindTestPointsBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "One conditional update moves the test on; a repeat finds it moved and changes nothing.",
  },
} satisfies HandlerConfig;

/**
 * Confirm the points the answers are held against, as the author left them.
 * No answer exists yet, so none can shape the points.
 */
export const createConfirmSkillBlindTestPoints = ({
  startJob = startBlindTestJob,
}: { startJob?: typeof startBlindTestJob } = {}) =>
  createSafeRootHandler(
    config,
    async function* ({
      body,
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
              await confirmBlindTestPoints(
                tx,
                key,
                body.points,
                recordAuditEvent,
              ),
          },
        ),
      );
      return Result.ok(outcome);
    },
  );

export default createConfirmSkillBlindTestPoints();

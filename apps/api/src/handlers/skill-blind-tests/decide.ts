import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { readResultRefusal } from "@/api/lib/skill-blind-tests/response";
import { decideBlindTestPoint } from "@/api/lib/skill-blind-tests/store";

import { blindTestNotFoundError } from "./job";
import {
  decideSkillBlindTestBodySchema,
  skillBlindTestParamsSchema,
} from "./schema";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  realtime: noResourceSetUpdates(
    "A blind test is private to its author, whose page reads its tests again after each write.",
  ),
  params: skillBlindTestParamsSchema,
  body: decideSkillBlindTestBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "One statement sets one key of an author-owned row, so decisions on different points or answers never overwrite each other.",
  },
} satisfies HandlerConfig;

/** The author's word on one verdict; the verdict itself stays as it was. */
const decidePoint = createSafeRootHandler(
  config,
  async function* ({
    body,
    params: { testId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const key = {
      id: testId,
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const decisions = yield* Result.await(
      safeDb(async (tx) =>
        (await readResultRefusal(tx, key)) === null
          ? await decideBlindTestPoint(tx, key, body, recordAuditEvent)
          : null,
      ),
    );
    return decisions === null
      ? Result.err(blindTestNotFoundError())
      : Result.ok({ decisions });
  },
);

export default decidePoint;

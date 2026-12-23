import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { deleteBlindTest } from "@/api/lib/skill-blind-tests/store";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

import { blindTestNotFoundError } from "./job";
import { skillBlindTestParamsSchema } from "./schema";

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
  aggregateMutation: {
    type: "independent",
    reason:
      "Deletes one author-owned row under its matter's legal hold fence; a running worker then finds nothing to write.",
  },
} satisfies HandlerConfig;

/** Delete a test with every text in it, unless a legal hold keeps it. */
const deleteTest = createSafeRootHandler(
  config,
  async function* ({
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
    const deleted = yield* Result.await(
      safeDb(async (tx) => {
        const removed = await deleteBlindTest(tx, key, recordAuditEvent);
        if (Result.isError(removed)) {
          return Result.err(legalHoldRefusal(removed.error));
        }
        return removed.value
          ? Result.ok({ id: testId })
          : Result.err(blindTestNotFoundError());
      }),
    );
    return deleted;
  },
);

export default deleteTest;

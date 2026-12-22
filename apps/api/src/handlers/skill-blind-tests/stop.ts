import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import {
  readBlindTestState,
  stopBlindTest,
} from "@/api/lib/skill-blind-tests/store";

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
      "One conditional update of an author-owned row; a repeat is a no-op.",
  },
} satisfies HandlerConfig;

/** Stop a running test; what it already answered is kept. */
const stopTest = createSafeRootHandler(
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
    const status = yield* Result.await(
      safeDb(async (tx) => {
        await stopBlindTest(tx, key, recordAuditEvent);
        return (await readBlindTestState(tx, key))?.status ?? null;
      }),
    );
    return status === null
      ? Result.err(blindTestNotFoundError())
      : Result.ok({ status });
  },
);

export default stopTest;

import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readBlindTestDetail } from "@/api/lib/skill-blind-tests/response";

import { blindTestNotFoundError } from "./job";
import { skillBlindTestParamsSchema } from "./schema";

const config = {
  effect: "read",
  contract: "patch",
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: skillBlindTestParamsSchema,
} satisfies HandlerConfig;

/** One of the caller's tests, with its texts while the matter is open to it. */
const getTest = createSafeRootHandler(
  config,
  async function* ({ params: { testId }, safeDb, session, user }) {
    const detail = yield* Result.await(
      safeDb(
        async (tx) =>
          await readBlindTestDetail(tx, {
            id: testId,
            organizationId: session.activeOrganizationId,
            userId: user.id,
          }),
      ),
    );
    return detail === null
      ? Result.err(blindTestNotFoundError())
      : Result.ok(detail);
  },
);

export default getTest;

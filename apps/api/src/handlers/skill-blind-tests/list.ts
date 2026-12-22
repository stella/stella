import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { toListedBlindTest } from "@/api/lib/skill-blind-tests/response";
import { listSkillBlindTests } from "@/api/lib/skill-blind-tests/store";

import { skillBlindTestSkillParamsSchema } from "./schema";

const config = {
  effect: "read",
  contract: "patch",
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: skillBlindTestSkillParamsSchema,
} satisfies HandlerConfig;

/** The caller's own tests of one skill, newest first. */
const listTests = createSafeRootHandler(
  config,
  async function* ({ params: { skillId }, safeDb, session, user }) {
    const { tests, truncated } = yield* Result.await(
      safeDb(
        async (tx) =>
          await listSkillBlindTests(tx, {
            organizationId: session.activeOrganizationId,
            userId: user.id,
            skillId,
          }),
      ),
    );
    return Result.ok({ tests: tests.map(toListedBlindTest), truncated });
  },
);

export default listTests;

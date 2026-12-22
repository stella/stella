import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { toSkillBuildResponse } from "@/api/lib/skill-builds/response";
import { findThreadSkillBuild } from "@/api/lib/skill-builds/store";

import { skillBuildThreadParamsSchema } from "./schema";

const config = {
  effect: "read",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: skillBuildThreadParamsSchema,
} satisfies HandlerConfig;

/** The caller's build in one chat; `build` is null before anything is recorded. */
const getSkillBuildByThread = createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session, user }) {
    const build = yield* Result.await(
      safeDb((tx) =>
        findThreadSkillBuild(tx, {
          owner: {
            organizationId: session.activeOrganizationId,
            userId: user.id,
          },
          threadId: params.threadId,
        }),
      ),
    );
    return Result.ok({
      build: build === null ? null : toSkillBuildResponse(build),
    });
  },
);

export default getSkillBuildByThread;

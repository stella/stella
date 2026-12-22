import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { ReadWithdrawnCopies } from "@/api/lib/case-law/withdrawn-copy-read";
import { extractLangFromRequest } from "@/api/lib/locale";
import { toSkillBuildResponse } from "@/api/lib/skill-builds/response";
import {
  findSkillBuildChat,
  findThreadSkillBuild,
  loadSkillBuildDefaults,
} from "@/api/lib/skill-builds/store";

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

/**
 * The caller's build in one chat. Before anything is recorded `build` is null,
 * `defaults` holds what the first write will store, and `chat` says whether
 * the chat is one a skill is built in.
 */
export const createGetSkillBuildByThread = ({
  readWithdrawnCopies,
}: { readWithdrawnCopies?: ReadWithdrawnCopies } = {}) =>
  createSafeRootHandler(
    config,
    async function* ({ params: { threadId }, request, safeDb, session, user }) {
      const interfaceLanguage = extractLangFromRequest(request);
      const owner = {
        organizationId: session.activeOrganizationId,
        userId: user.id,
      };
      const read = yield* Result.await(
        safeDb(async (tx) => {
          const build = await findThreadSkillBuild(tx, {
            readWithdrawnCopies,
            interfaceLanguage,
            owner,
            threadId,
          });
          return build === null
            ? {
                build,
                chat: await findSkillBuildChat(tx, { owner, threadId }),
                defaults: await loadSkillBuildDefaults(tx, {
                  interfaceLanguage,
                  owner,
                }),
              }
            : { build, chat: "build" as const, defaults: null };
        }),
      );
      return Result.ok({
        ...read,
        build: read.build === null ? null : toSkillBuildResponse(read.build),
      });
    },
  );

export default createGetSkillBuildByThread();

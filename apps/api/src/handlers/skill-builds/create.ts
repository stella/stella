import { panic, Result } from "better-result";
import type * as v from "valibot";

import { skillBuildRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { extractLangFromRequest } from "@/api/lib/locale";
import {
  scanSavedSkillNames,
  type SkillNameScan,
} from "@/api/lib/skill-builds/own-file-names";
import { toSkillBuildResponse } from "@/api/lib/skill-builds/response";
import {
  createSkillBuild as insertSkillBuild,
  type NewSkillBuild,
} from "@/api/lib/skill-builds/store";

import { createSkillBuildBodySchema } from "./schema";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillBuildRealtimeUpdates,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  body: createSkillBuildBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Inserts one author-owned build whose unique indexes settle a repeated request; a repeat that changes the recorded build takes that build's row lock.",
  },
} satisfies HandlerConfig;

const toNewBuild = (
  body: v.InferOutput<typeof createSkillBuildBodySchema>,
): NewSkillBuild => {
  const changes = { country: body.country, language: body.language };
  switch (body.mode) {
    case "stella":
      return {
        mode: body.mode,
        threadId: body.threadId,
        changes,
      };
    case "own_files":
      return {
        mode: body.mode,
        threadId: body.threadId,
        skillId: body.skillId,
        changes,
      };
    default:
      body satisfies never;
      return panic("Unknown skill build mode");
  }
};

/** Files stella writes with the author are scanned before each save instead. */
const NOTHING_TO_SCAN: SkillNameScan = { status: "scanned", names: [] };

/**
 * Record a build when its author fills in the first thing about it, or when
 * they bring finished files; those are kept as they are, and the names of
 * people and organizations in them come back for the author to look at.
 */
const createSkillBuild = createSafeRootHandler(
  config,
  async function* ({
    body,
    memberRole,
    recordAuditEvent,
    request,
    safeDb,
    scopedDb,
    session,
    user,
  }) {
    const created = yield* Result.await(
      safeDb(
        async (tx) =>
          await insertSkillBuild(tx, {
            build: toNewBuild(body),
            interfaceLanguage: extractLangFromRequest(request),
            memberRole,
            owner: {
              organizationId: session.activeOrganizationId,
              userId: user.id,
            },
            recordAuditEvent,
          }),
      ),
    );
    const build = toSkillBuildResponse(yield* created);
    const names =
      body.mode === "own_files"
        ? await scanSavedSkillNames({
            organizationId: session.activeOrganizationId,
            safeDb,
            scopedDb,
            skillId: body.skillId,
          })
        : NOTHING_TO_SCAN;
    return Result.ok({ build, names });
  },
);

export default createSkillBuild;

import { Result } from "better-result";

import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { ReadWithdrawnCopies } from "@/api/lib/case-law/withdrawn-copy-read";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { extractLangFromRequest } from "@/api/lib/locale";
import { toSkillBuildResponse } from "@/api/lib/skill-builds/response";
import { updateSkillBuild as writeSkillBuild } from "@/api/lib/skill-builds/store";

import { skillBuildParamsSchema, updateSkillBuildBodySchema } from "./schema";

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "updatedAt", field: "expectedUpdatedAt" },
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: skillBuildParamsSchema,
  body: updateSkillBuildBodySchema,
  aggregateMutation: { type: "aggregate", aggregates: ["skillBuild"] },
} satisfies HandlerConfig;

export const createUpdateSkillBuild = ({
  readWithdrawnCopies,
}: { readWithdrawnCopies?: ReadWithdrawnCopies } = {}) =>
  createSafeRootHandler(
    config,
    async function* ({
      body,
      params,
      recordAuditEvent,
      request,
      safeDb,
      session,
      user,
    }) {
      const { expectedUpdatedAt, relocation, ...changes } = body;
      if (
        relocation === undefined &&
        Object.values(changes).every((value) => value === undefined)
      ) {
        return Result.err(
          new HandlerError({
            status: 422,
            code: API_VALIDATION_ERROR_CODE,
            message:
              "No skill build changes. Send at least one field to change.",
          }),
        );
      }
      const updated = yield* Result.await(
        safeDb((tx) =>
          writeSkillBuild(tx, {
            readWithdrawnCopies,
            changes,
            expectedUpdatedAt,
            id: params.skillBuildId,
            interfaceLanguage: extractLangFromRequest(request),
            owner: {
              organizationId: session.activeOrganizationId,
              userId: user.id,
            },
            recordAuditEvent,
            relocation,
          }),
        ),
      );
      return Result.ok(toSkillBuildResponse(yield* updated));
    },
  );

export default createUpdateSkillBuild();

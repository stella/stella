import { Result } from "better-result";

import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract";

import { skillBuilds } from "@/api/db/schema";
import { skillBuildRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { ReadWithdrawnCopies } from "@/api/lib/case-law/withdrawn-copy-read";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { extractLangFromRequest } from "@/api/lib/locale";
import { toSkillBuildResponse } from "@/api/lib/skill-builds/response";
import { writeLockedSkillBuild } from "@/api/lib/skill-builds/store";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

import { skillBuildParamsSchema, updateSkillBuildBodySchema } from "./schema";

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "updatedAt", field: "expectedUpdatedAt" },
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillBuildRealtimeUpdates,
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
      const { expectedUpdatedAt: _, relocation, ...changes } = body;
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
      const owner = {
        organizationId: session.activeOrganizationId,
        userId: user.id,
      };
      const written = yield* Result.await(
        safeDb(async (tx) => {
          const acquisition = await withAggregateRowQuery({
            aggregate: "skillBuild",
            id: {
              id: params.skillBuildId,
              organizationId: session.activeOrganizationId,
              userId: user.id,
            },
            tx,
            mode: "update",
            select: (lockTx) => lockTx.select().from(skillBuilds),
          });
          const locked = acquisition.rows.at(0);
          if (!locked) {
            return Result.err(
              new HandlerError({
                status: 404,
                code: "not_found",
                message: "Skill build not found",
              }),
            );
          }
          const conflict = enforceWritePrecondition({
            type: "updatedAt",
            field: "expectedUpdatedAt",
            storedUpdatedAt: locked.updatedAt,
            expectedUpdatedAt: body.expectedUpdatedAt,
            resource: "Skill build",
          });
          if (conflict) {
            return Result.err(conflict);
          }
          return await writeLockedSkillBuild(tx, {
            changes,
            interfaceLanguage: extractLangFromRequest(request),
            locked,
            owner,
            readWithdrawnCopies,
            recordAuditEvent,
            relocation,
          });
        }),
      );
      const updated = yield* written;
      return Result.ok(toSkillBuildResponse(updated));
    },
  );

export default createUpdateSkillBuild();

import { Result } from "better-result";

import { infoSoudTrackedCases } from "@/api/db/schema";
import { workspaceEntityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  buildInfoSoudAgendaItems,
  importInfoSoudAgendaItems,
} from "@/api/lib/infosoud/agenda-import";
import { LIMITS } from "@/api/lib/limits";

import {
  getInfoSoudClient,
  infosoudLookupBodySchema,
  toInfoSoudLookupError,
} from "./infosoud-common";

const config = {
  effect: "write",
  contract: "patch",
  body: infosoudLookupBodySchema,
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: workspaceEntityRealtimeUpdates,
  mcp: { type: "internal", reason: "native_tool_ui" },
} satisfies WorkspaceHandlerConfig;

const infosoudImportAgenda = createSafeHandler(
  config,
  async function* ({
    body,
    request,
    safeDb,
    session,
    user,
    workspaceId,
    recordAuditEvent,
  }) {
    const courtCode = body.courtCode.trim();
    const spisZn = body.spisZn.trim();
    const lookupResult = yield* Result.await(
      Result.tryPromise({
        try: async () => {
          const client = getInfoSoudClient();
          return await client.searchCaseWithHearings({
            courtCode,
            signal: request.signal,
            spisZn,
          });
        },
        catch: toInfoSoudLookupError,
      }),
    );

    const agendaItems = buildInfoSoudAgendaItems(
      lookupResult.case,
      lookupResult.hearings.udalosti,
    );

    if (agendaItems.length > LIMITS.infoSoudAgendaImportItemsMax) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "InfoSoud agenda import limit reached",
        }),
      );
    }

    const result = yield* Result.await(
      safeDb(async (tx) => {
        // Only a re-import of an already tracked case feeds the inbox; the
        // first import would otherwise surface every historical hearing.
        const alreadyTracked = await tx.query.infoSoudTrackedCases.findFirst({
          where: {
            workspaceId: { eq: workspaceId },
            courtCode: { eq: courtCode },
            spisZn: { eq: spisZn },
          },
          columns: { id: true },
        });
        const importResult = await importInfoSoudAgendaItems({
          actorUserId: user.id,
          agendaItems,
          tx,
          workspaceId,
          signals: alreadyTracked
            ? { organizationId: session.activeOrganizationId }
            : undefined,
        });

        if (!importResult.ok) {
          return importResult;
        }

        await tx
          .insert(infoSoudTrackedCases)
          .values({
            courtCode,
            createdBy: user.id,
            enabled: true,
            lastSyncError: null,
            lastSyncAttemptAt: new Date(),
            lastSyncedAt: new Date(),
            spisZn,
            workspaceId,
          })
          .onConflictDoUpdate({
            target: [
              infoSoudTrackedCases.workspaceId,
              infoSoudTrackedCases.courtCode,
              infoSoudTrackedCases.spisZn,
            ],
            set: {
              enabled: true,
              lastSyncError: null,
              lastSyncAttemptAt: new Date(),
              lastSyncedAt: new Date(),
            },
          });

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          resourceId: workspaceId,
          changes: {
            infoSoudAgendaImport: {
              old: null,
              new: {
                courtCode,
                spisZn,
                created: importResult.created,
                skipped: importResult.skipped,
                total: importResult.total,
              },
            },
          },
          metadata: {
            source: "infosoud",
            courtCode,
            spisZn,
          },
        });

        return importResult;
      }),
    );

    if (!result.ok) {
      return Result.err(
        new HandlerError({
          status: result.status,
          message: result.message,
        }),
      );
    }

    return Result.ok({
      created: result.created,
      skipped: result.skipped,
      total: result.total,
    });
  },
);

export default infosoudImportAgenda;

import { Result } from "better-result";

import type { SafeDb } from "@/api/db/safe-db";
import { infoSoudTrackedCases } from "@/api/db/schema";
import { workspaceEntityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  agendaEntriesToIndexFirst,
  buildInfoSoudAgendaItems,
  importInfoSoudAgendaItems,
} from "@/api/lib/infosoud/agenda-import";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  flushEntitySearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";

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

type StoreCaseAgendaHandlerProps = {
  agendaItems: ReturnType<typeof buildInfoSoudAgendaItems>;
  courtCode: string;
  now: Date;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  spisZn: string;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  flushSearchRepairs?: typeof flushEntitySearchRepairs;
};

export const storeCaseAgendaHandler = async function* ({
  agendaItems,
  courtCode,
  now,
  organizationId,
  recordAuditEvent,
  safeDb,
  spisZn,
  userId,
  workspaceId,
  flushSearchRepairs = flushEntitySearchRepairs,
}: StoreCaseAgendaHandlerProps) {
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
        actorUserId: userId,
        agendaItems,
        tx,
        workspaceId,
        signals: alreadyTracked ? { organizationId } : undefined,
      });

      if (!importResult.ok) {
        return importResult;
      }

      await tx
        .insert(infoSoudTrackedCases)
        .values({
          courtCode,
          createdBy: userId,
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

  flushSearchRepairsAfterCommit({
    flush: flushSearchRepairs,
    ids: agendaEntriesToIndexFirst(result.createdEntries, now),
    context: handlerErrorContext(
      "storeCaseAgendaHandler.flushEntitySearchRepairs",
    ),
  });

  return Result.ok({
    created: result.created,
    skipped: result.skipped,
    total: result.total,
  });
};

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

    return yield* storeCaseAgendaHandler({
      agendaItems,
      courtCode,
      now: new Date(),
      organizationId: session.activeOrganizationId,
      recordAuditEvent,
      safeDb,
      spisZn,
      userId: user.id,
      workspaceId,
    });
  },
);

export default infosoudImportAgenda;

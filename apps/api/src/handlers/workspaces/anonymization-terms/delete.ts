import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { resultTx } from "@/api/db/safe-db";
import { anonymizationBlacklistEntries } from "@/api/db/schema";
import { workspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Remove one always-mask term from a matter's anonymization gazetteer, so " +
    "it is no longer force-masked and is redacted only when detection finds it " +
    "on its own. Only entries scoped to this matter can be removed here, never " +
    "organization-wide ones; text already sent to a provider is unaffected.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: workspaceRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "anonymization_admin",
    consumesServices: false,
  },
  params: workspaceParams({
    entryId: resourceIdSchema("anonymizationBlacklistEntry"),
  }),
} satisfies WorkspaceHandlerConfig;

const deleteWorkspaceAnonymizationTerm = createSafeHandler(
  config,
  async function* ({
    params: { entryId },
    safeDb,
    session,
    workspaceId,
    recordAuditEvent,
  }) {
    yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const [deleted] = await tx
          .delete(anonymizationBlacklistEntries)
          .where(
            and(
              eq(
                anonymizationBlacklistEntries.organizationId,
                session.activeOrganizationId,
              ),
              eq(anonymizationBlacklistEntries.id, entryId),
              eq(anonymizationBlacklistEntries.workspaceId, workspaceId),
            ),
          )
          .returning({
            id: anonymizationBlacklistEntries.id,
            canonical: anonymizationBlacklistEntries.canonical,
            label: anonymizationBlacklistEntries.label,
          });

        if (!deleted) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "not_found",
              message: "Anonymization entry not found",
            }),
          );
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          resourceId: workspaceId,
          changes: {
            anonymizationTerms: {
              old: { removed: deleted },
              new: null,
            },
          },
        });
        return Result.ok();
      }),
    );
    return Result.ok({ success: true as const });
  },
);

export default deleteWorkspaceAnonymizationTerm;

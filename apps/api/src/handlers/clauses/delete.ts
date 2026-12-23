import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import { clauses } from "@/api/db/schema";
import { clauseDeleteRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { singleDeletedRow } from "@/api/lib/db/single-deletion";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const deleteClauseParamsSchema = v.object({
  clauseId: resourceIdSchema("clause", { description: "Clause id to delete" }),
});

type DeleteClauseProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
  recordAuditEvent: AuditRecorder;
};

export const deleteClauseHandler = async function* ({
  safeDb,
  organizationId,
  clauseId,
  recordAuditEvent,
}: DeleteClauseProps) {
  // The returned row owns the audit entry, even when two removals race.
  const deleted = yield* Result.await(
    safeDb(async (tx) => {
      const removed = singleDeletedRow(
        await tx
          .delete(clauses)
          .where(
            and(
              eq(clauses.id, clauseId),
              eq(clauses.organizationId, organizationId),
            ),
          )
          .returning({
            id: clauses.id,
            title: clauses.title,
            categoryId: clauses.categoryId,
            currentVersion: clauses.currentVersion,
          }),
        clauseId,
      );
      if (!removed) {
        return false;
      }
      const { id, ...old } = removed;
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
        resourceId: id,
        changes: { deleted: { old, new: null } },
      });
      return true;
    }),
  );
  if (!deleted) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "clause_not_found",
        message: "Clause not found",
      }),
    );
  }
  return Result.ok({});
};

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete a clause and all its variants and versions from the " +
    "organization's clause library. This is irreversible.",
  permissions: { clause: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: clauseDeleteRealtimeUpdates,
  mcp: { type: "tool", name: "delete_clause" },
  params: deleteClauseParamsSchema,
} satisfies HandlerConfig;

const deleteClause = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, recordAuditEvent }) {
    return yield* deleteClauseHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      clauseId: params.clauseId,
      recordAuditEvent,
    });
  },
);

export default deleteClause;

import { Result } from "better-result";
import { sql } from "drizzle-orm";

import { entityViews } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { lockEntityViewsForReorder } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";
import { checkOrder } from "@/api/lib/write-contract/order";

import { entityViewReorderBody, viewOwner } from "./shared";

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "revision", fields: ["expectedOrder"] },
  description:
    "Reorder every personal cross-matter view. Supply each of the user's view IDs exactly once.",
  permissions: { view: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  body: entityViewReorderBody,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({
    body: { viewIds, expectedOrder },
    safeDb,
    session,
    user,
    recordAuditEvent,
  }) {
    if (new Set(viewIds).size !== viewIds.length) {
      return Result.err(
        new HandlerError({ status: 400, message: "Duplicate view IDs" }),
      );
    }
    const changed = yield* Result.await(
      safeDb(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${session.activeOrganizationId}), hashtext(${user.id}))`,
        );
        const where = viewOwner({
          organizationId: session.activeOrganizationId,
          userId: user.id,
        });
        const locked = await lockEntityViewsForReorder(
          tx,
          session.activeOrganizationId,
          user.id,
          LIMITS.viewsCount + 1,
        );
        const existing = locked.rows;
        const ids = new Set(locked.ids);
        if (
          existing.length !== viewIds.length ||
          viewIds.some((id) => !ids.has(id))
        ) {
          return false;
        }
        const conflict = checkOrder(existing, expectedOrder);
        if (conflict) {
          return conflict;
        }
        await tx
          .update(entityViews)
          .set({
            position: sqlCaseFragment({
              branches: viewIds.map(
                (id, index) =>
                  sql`when ${entityViews.id} = ${id} then ${index}::integer`,
              ),
              fallback: sql`${entityViews.position}`,
            }),
            updatedAt: new Date(),
          })
          .where(locked.where(where));
        await recordAuditEvent(
          tx,
          existing.flatMap((row) => {
            const next = viewIds.indexOf(row.id);
            if (next === row.position) {
              return [];
            }
            return [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.VIEW,
                resourceId: row.id,
                changes: { position: { old: row.position, new: next } },
              },
            ];
          }),
        );
        return true;
      }),
    );
    if (changed instanceof HandlerError) {
      return Result.err(changed);
    }
    if (!changed) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Supply every saved view exactly once",
        }),
      );
    }
    return Result.ok({});
  },
);

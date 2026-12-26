import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { BILLING_STATUS, expenses } from "@/api/db/schema";
import { expenseRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  canApproveExpenses,
  canManageExpense,
  expenseApprovalRequired,
} from "@/api/lib/billing/expense-authorization";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  assertUnchangedSince,
  optionalExpectedUpdatedAtSchema,
  VERSION_CONFLICT_ERROR_CODE,
} from "@/api/lib/optimistic-concurrency";

const deleteExpenseBodySchema = v.object({
  id: resourceIdSchema("expense"),
  expectedUpdatedAt: optionalExpectedUpdatedAtSchema,
  expectedStatus: v.optional(
    v.pipe(
      v.literal(BILLING_STATUS.DRAFT),
      v.description(
        "Send draft to delete only a draft: an expense that was approved " +
          "meanwhile is refused instead of written off.",
      ),
    ),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Delete an expense: a draft expense is permanently deleted, by whoever " +
    "recorded it or with expense approval access, and any other unbilled " +
    "expense is written off instead (kept for the audit trail, excluded from " +
    "billing), which needs expense approval access. A billed " +
    "expense is refused until its invoice is reverted; the return value says " +
    "which of the two happened.",
  permissions: { expense: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: expenseRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  body: deleteExpenseBodySchema,
} satisfies WorkspaceHandlerConfig;

const deleteExpense = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    memberRole,
    user,
    body,
    recordAuditEvent,
  }) {
    const result = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const [existing] = await tx
          .select()
          .from(expenses)
          .where(
            and(
              eq(expenses.id, body.id),
              eq(expenses.workspaceId, workspaceId),
            ),
          )
          .limit(1)
          .for("update");

        if (!existing) {
          return Result.err(
            new HandlerError({ status: 404, message: "Expense not found" }),
          );
        }

        if (
          body.expectedStatus !== undefined &&
          existing.status !== body.expectedStatus
        ) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: VERSION_CONFLICT_ERROR_CODE,
              message: "Expense is no longer a draft; reload and try again",
            }),
          );
        }

        // A billed expense is attached to an invoice; writing it off here would
        // leave the invoice total stale. Match batch-delete, which excludes BILLED.
        if (existing.status === BILLING_STATUS.BILLED) {
          return Result.err(
            new HandlerError({
              status: 400,
              message:
                "Cannot delete a billed expense; revert the invoice first",
            }),
          );
        }

        // Past draft, removing it from billing is a reviewer's decision, as it
        // is for time entries.
        const mayDelete =
          existing.status === BILLING_STATUS.DRAFT
            ? canManageExpense({
                memberRole,
                currentUserId: user.id,
                expenseUserId: existing.userId,
              })
            : canApproveExpenses(memberRole);
        if (!mayDelete) {
          return Result.err(expenseApprovalRequired());
        }

        if (existing.status === BILLING_STATUS.WRITTEN_OFF) {
          return Result.ok({ deleted: false });
        }

        const conflict = assertUnchangedSince({
          storedUpdatedAt: existing.updatedAt,
          expectedUpdatedAt: body.expectedUpdatedAt,
          resource: "Expense",
        });
        if (conflict) {
          return Result.err(conflict);
        }

        const target = and(
          eq(expenses.id, body.id),
          eq(expenses.workspaceId, workspaceId),
        );
        if (existing.status === BILLING_STATUS.DRAFT) {
          const [deleted] = await tx.delete(expenses).where(target).returning({
            id: expenses.id,
            amount: expenses.amount,
            currency: expenses.currency,
            category: expenses.category,
            matterId: expenses.matterId,
            dateIncurred: expenses.dateIncurred,
          });

          if (!deleted) {
            return panic("Locked expense delete returned no row");
          }

          const { id, ...old } = deleted;
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.EXPENSE,
            resourceId: id,
            changes: { deleted: { old, new: null } },
          });
          return Result.ok({ deleted: true });
        }

        // Non-draft expenses get written off instead of deleted
        const [updated] = await tx
          .update(expenses)
          .set({
            status: BILLING_STATUS.WRITTEN_OFF,
            updatedAt: new Date(),
          })
          .where(target)
          .returning({ id: expenses.id, status: expenses.status });

        if (!updated) {
          return panic("Locked expense write-off returned no row");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.EXPENSE,
          resourceId: updated.id,
          changes: {
            status: {
              old: existing.status,
              new: updated.status,
            },
          },
        });
        return Result.ok({ deleted: false });
      }),
    );
    return Result.ok(result);
  },
);

export default deleteExpense;

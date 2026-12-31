import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDbError } from "@/api/db/safe-db-types";
import { billingCodes, rateEntries } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { billingCodeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { billingCodeOwnerCondition } from "@/api/lib/billing/rate-table-owner";
import type { BillingCodeOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockBillingCode } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isRowStillReferenced } from "@/api/lib/pg-error";

export const deleteBillingCodeBodySchema = v.object({
  id: resourceIdSchema("billingCode"),
});

type DeleteBillingCodeOptions = {
  /** A transaction; firm codes also hold the organization's rate-card lock. */
  tx: Transaction;
  organizationId: SafeId<"organization">;
  owner: BillingCodeOwner;
  body: v.InferOutput<typeof deleteBillingCodeBodySchema>;
  recordAuditEvent: AuditRecorder;
};

const MISSING_CODE_ERROR = {
  status: 404,
  code: "billing_code_not_found",
  message: "Billing code not found",
} as const;

const REFERENCED_CODE_ERROR = {
  status: 409,
  code: "billing_code_referenced",
  message: "Remove the activity rates using this code before deleting it",
} as const;

/** A delete the rate-line foreign key refused, named as a referenced code. */
export const billingCodeDeleteFailure = <T>(
  result: Result<T, HandlerError | SafeDbError>,
) =>
  result.isErr() && isRowStillReferenced(result.error)
    ? Result.err(new HandlerError(REFERENCED_CODE_ERROR))
    : result;

/** Whether a rate line the caller can read names this code. */
export const isBillingCodeReferenced = async (
  tx: Transaction,
  id: SafeId<"billingCode">,
): Promise<boolean> => {
  const references = await tx
    .select({ id: rateEntries.id })
    .from(rateEntries)
    .where(eq(rateEntries.activityCodeId, id))
    .limit(1);
  return references.length > 0;
};

/** One code deletion for any owner; the matter and firm handlers share it. */
export const deleteBillingCodeInTx = async ({
  tx,
  organizationId,
  owner,
  body,
  recordAuditEvent,
}: DeleteBillingCodeOptions) => {
  const ownerCondition = billingCodeOwnerCondition(organizationId, owner);
  const existing = await lockBillingCode(tx, {
    id: body.id,
    ownerCondition,
  });
  if (!existing) {
    return Result.err(new HandlerError(MISSING_CODE_ERROR));
  }
  // A firm code can be named by lines in matters the caller cannot read; the
  // foreign key refuses those deletes (billingCodeDeleteFailure).
  if (await isBillingCodeReferenced(tx, body.id)) {
    return Result.err(new HandlerError(REFERENCED_CODE_ERROR));
  }
  const [removed] = await tx
    .delete(billingCodes)
    .where(and(eq(billingCodes.id, body.id), ownerCondition))
    .returning({
      id: billingCodes.id,
      type: billingCodes.type,
      code: billingCodes.code,
      label: billingCodes.label,
    });
  if (!removed) {
    return Result.err(new HandlerError(MISSING_CODE_ERROR));
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.BILLING_CODE,
    resourceId: removed.id,
    changes: {
      deleted: {
        old: {
          type: removed.type,
          code: removed.code,
          label: removed.label,
        },
        new: null,
      },
    },
  });
  return Result.ok({ deleted: true });
};

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete one billing code (a task or activity code) from a " +
    "matter's code list. Time entries already recorded under it keep their " +
    "stored code string, so past entries are not rewritten; the code just " +
    "stops being offered. Remove activity rates referencing the code before deleting it.",
  permissions: { billingCode: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: billingCodeRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  body: deleteBillingCodeBodySchema,
} satisfies WorkspaceHandlerConfig;

const deleteBillingCode = createSafeHandler(
  config,
  async function* ({ safeDb, session, workspaceId, body, recordAuditEvent }) {
    const outcome = yield* billingCodeDeleteFailure(
      await resultTx(
        safeDb,
        async (tx) =>
          await deleteBillingCodeInTx({
            tx,
            organizationId: session.activeOrganizationId,
            owner: { scope: "matter", workspaceId },
            body,
            recordAuditEvent,
          }),
      ),
    );
    return Result.ok(outcome);
  },
);

export default deleteBillingCode;

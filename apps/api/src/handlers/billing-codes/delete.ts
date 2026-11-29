import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db";
import type { SafeDbError } from "@/api/db/safe-db-types";
import { billingCodes, rateEntries } from "@/api/db/schema";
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
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { PG_ERROR } from "@/api/lib/pg-error";

export const deleteBillingCodeBodySchema = v.object({
  id: resourceIdSchema("billingCode"),
});

type DeleteBillingCodeResult = Result<
  { deleted: true },
  HandlerError | SafeDbError
>;

type DeleteBillingCodeOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  owner: BillingCodeOwner;
  body: v.InferOutput<typeof deleteBillingCodeBodySchema>;
  recordAuditEvent: AuditRecorder;
};

const REFERENCED_CODE_ERROR = {
  status: 409,
  code: "billing_code_referenced",
  message: "Remove the activity rates using this code before deleting it",
} as const;

/** One code deletion for any owner; the matter and firm handlers share it. */
export const deleteBillingCodeForOwner = async ({
  safeDb,
  organizationId,
  owner,
  body,
  recordAuditEvent,
}: DeleteBillingCodeOptions): Promise<DeleteBillingCodeResult> => {
  const ownerCondition = billingCodeOwnerCondition(organizationId, owner);
  const deletion = await safeDb(async (tx) => {
    const existing = await lockBillingCode(tx, {
      id: body.id,
      ownerCondition,
    });
    if (!existing) {
      return { type: "not_found" as const };
    }
    // A firm code can be named by lines in matters the caller cannot read;
    // the foreign key refuses those deletes, handled below.
    const references = await tx
      .select({ id: rateEntries.id })
      .from(rateEntries)
      .where(eq(rateEntries.activityCodeId, body.id))
      .limit(1);
    if (references.length > 0) {
      return { type: "referenced" as const };
    }
    await tx
      .delete(billingCodes)
      .where(and(eq(billingCodes.id, body.id), ownerCondition));
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.BILLING_CODE,
      resourceId: body.id,
      changes: {
        deleted: {
          old: {
            type: existing.type,
            code: existing.code,
            label: existing.label,
          },
          new: null,
        },
      },
    });
    return { type: "deleted" as const };
  });
  if (Result.isError(deletion)) {
    if (
      DatabaseError.is(deletion.error) &&
      deletion.error.code === PG_ERROR.FOREIGN_KEY_VIOLATION
    ) {
      return Result.err(new HandlerError(REFERENCED_CODE_ERROR));
    }
    return Result.err(deletion.error);
  }
  const outcome = deletion.value;
  switch (outcome.type) {
    case "not_found":
      return Result.err(
        new HandlerError({
          status: 404,
          code: "billing_code_not_found",
          message: "Billing code not found",
        }),
      );
    case "referenced":
      return Result.err(new HandlerError(REFERENCED_CODE_ERROR));
    case "deleted":
      return Result.ok({ deleted: true as const });
    default:
      outcome satisfies never;
      return panic("Unknown billing code deletion outcome");
  }
};

const config = {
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
    const deleted = yield* Result.await(
      deleteBillingCodeForOwner({
        safeDb,
        organizationId: session.activeOrganizationId,
        owner: { scope: "matter", workspaceId },
        body,
        recordAuditEvent,
      }),
    );
    return Result.ok(deleted);
  },
);

export default deleteBillingCode;

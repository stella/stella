import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDbError } from "@/api/db/safe-db-types";
import { billingCodes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { billingCodeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { billingCodeOwnerCondition } from "@/api/lib/billing/rate-table-owner";
import type { BillingCodeOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { lockBillingCodeCapacity } from "@/api/lib/db/aggregate-lock";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { PG_ERROR } from "@/api/lib/pg-error";

export const createBillingCodeBodySchema = v.object({
  type: v.picklist(["task", "activity"]),
  code: v.pipe(v.string(), v.minLength(1), v.maxLength(20)),
  label: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  active: v.optional(v.boolean()),
  sortOrder: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
});

type CreateBillingCodeOptions = {
  /** A transaction already holding the owner's capacity lock. */
  tx: Transaction;
  organizationId: SafeId<"organization">;
  owner: BillingCodeOwner;
  body: v.InferOutput<typeof createBillingCodeBodySchema>;
  recordAuditEvent: AuditRecorder;
};

const BILLING_CODE_EXISTS = {
  status: 409,
  code: "billing_code_exists",
  message: "A billing code with this code already exists",
} as const;

/** A code write's database failure, with a duplicate literal named as such. */
export const billingCodeWriteFailure = <T>(
  result: Result<T, HandlerError | SafeDbError>,
) =>
  result.isErr() &&
  DatabaseError.is(result.error) &&
  result.error.code === PG_ERROR.UNIQUE_VIOLATION
    ? Result.err(new HandlerError(BILLING_CODE_EXISTS))
    : result;

/**
 * One code creation for any owner; the matter and firm handlers share it.
 * The caller owns the transaction and holds the owner's capacity lock, so
 * the count and, for firm codes, the duplicate read stay current.
 */
export const createBillingCodeInTx = async ({
  tx,
  organizationId,
  owner,
  body,
  recordAuditEvent,
}: CreateBillingCodeOptions) => {
  const totalCodes = await tx.$count(
    billingCodes,
    billingCodeOwnerCondition(organizationId, owner),
  );
  if (totalCodes >= LIMITS.billingCodesPerOwner) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "billing_code_limit_reached",
        message: "Billing codes limit reached for this owner",
      }),
    );
  }
  // The firm code key is built online, so until it exists the owner lock
  // and this read keep a firm literal unique per type. A matter's key has
  // always existed.
  if (owner.scope === "organization") {
    const duplicate = await tx
      .select({ id: billingCodes.id })
      .from(billingCodes)
      .where(
        and(
          billingCodeOwnerCondition(organizationId, owner),
          eq(billingCodes.type, body.type),
          eq(billingCodes.code, body.code),
        ),
      )
      .limit(1);
    if (duplicate.length > 0) {
      return Result.err(new HandlerError(BILLING_CODE_EXISTS));
    }
  }

  const [created] = await tx
    .insert(billingCodes)
    .values({
      organizationId,
      scope: owner.scope,
      workspaceId: owner.scope === "matter" ? owner.workspaceId : null,
      type: body.type,
      code: body.code,
      label: body.label,
      active: body.active ?? true,
      sortOrder: body.sortOrder ?? 0,
    })
    .returning({ id: billingCodes.id });
  if (!created) {
    return panic("Failed to create billing code");
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.CREATE,
    resourceType: AUDIT_RESOURCE_TYPE.BILLING_CODE,
    resourceId: created.id,
    changes: {
      created: {
        old: null,
        new: {
          scope: owner.scope,
          type: body.type,
          code: body.code,
          label: body.label,
          active: body.active ?? true,
          sortOrder: body.sortOrder ?? 0,
        },
      },
    },
  });
  return Result.ok({ id: created.id });
};

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Add one task or activity billing code to a matter's code list. The code " +
    "string must be unique within the matter for its type, so the same " +
    "literal may exist once as a task code and once as an activity code; a " +
    "duplicate of the same type is refused, and the matter has a fixed cap " +
    "on how many codes it may hold. Firm-wide codes, usable in every " +
    "matter, are added with billing-codes.firm.create.",
  permissions: { billingCode: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: billingCodeRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  body: createBillingCodeBodySchema,
} satisfies WorkspaceHandlerConfig;

const createBillingCode = createSafeHandler(
  config,
  async function* ({ safeDb, session, workspaceId, body, recordAuditEvent }) {
    const outcome = yield* billingCodeWriteFailure(
      await resultTx(safeDb, async (tx) => {
        await lockBillingCodeCapacity(tx, workspaceId);
        return await createBillingCodeInTx({
          tx,
          organizationId: session.activeOrganizationId,
          owner: { scope: "matter", workspaceId },
          body,
          recordAuditEvent,
        });
      }),
    );
    return Result.ok(outcome);
  },
);

export default createBillingCode;

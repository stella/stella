import { panic, Result } from "better-result";
import { and, eq, ne } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { billingCodes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { billingCodeWriteFailure } from "@/api/handlers/billing-codes/create";
import { isBillingCodeReferenced } from "@/api/handlers/billing-codes/delete";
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
import { pickDefined } from "@/api/lib/pick-defined";

export const updateBillingCodeBodySchema = v.object({
  id: resourceIdSchema("billingCode"),
  code: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(20))),
  label: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
  active: v.optional(v.boolean()),
  sortOrder: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
});

type UpdateBillingCodeOptions = {
  /** A transaction; firm codes also hold the organization's rate-card lock. */
  tx: Transaction;
  organizationId: SafeId<"organization">;
  owner: BillingCodeOwner;
  body: v.InferOutput<typeof updateBillingCodeBodySchema>;
  recordAuditEvent: AuditRecorder;
};

const FIXED_NAME = {
  status: 409,
  code: "billing_code_referenced",
  hint: "Add a new code with that name instead. The label, sort order and active flag of this one can still change.",
} as const;

const NAME_IN_USE_ERROR = {
  ...FIXED_NAME,
  message: "This code keeps its name because rates use it",
} as const;

const FIRM_NAME_FIXED_ERROR = {
  ...FIXED_NAME,
  message:
    "A firm-wide activity code keeps its name because rates in any matter may use it",
} as const;

/** One code update for any owner; the matter and firm handlers share it. */
export const updateBillingCodeInTx = async ({
  tx,
  organizationId,
  owner,
  body,
  recordAuditEvent,
}: UpdateBillingCodeOptions) => {
  const ownerCondition = billingCodeOwnerCondition(organizationId, owner);
  const existing = await lockBillingCode(tx, { id: body.id, ownerCondition });
  if (!existing) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "billing_code_not_found",
        message: "Billing code not found",
      }),
    );
  }

  const fields = ["code", "label", "active", "sortOrder"] as const;
  const updates = pickDefined(body, fields);
  const changeEntries = new Map<string, { old: unknown; new: unknown }>();
  for (const field of fields) {
    const next = updates[field];
    if (next !== undefined && next !== existing[field]) {
      changeEntries.set(field, { old: existing[field], new: next });
    }
  }
  if (changeEntries.size === 0) {
    return Result.ok({ id: existing.id });
  }
  const changes = Object.fromEntries(changeEntries);

  // Recorded time names its activity code by this string, and pricing looks
  // the rate up through it. The row lock above holds off a rate line naming
  // this code, so one saved at the same moment is seen here or finds the new
  // name. A firm code can be named by lines in matters the caller cannot
  // read, so its name never changes.
  if (changeEntries.has("code") && existing.type === "activity") {
    if (owner.scope === "organization") {
      return Result.err(new HandlerError(FIRM_NAME_FIXED_ERROR));
    }
    if (await isBillingCodeReferenced(tx, existing.id)) {
      return Result.err(new HandlerError(NAME_IN_USE_ERROR));
    }
  }

  // As on create: until the online firm code key exists, the rate-card lock
  // the caller holds and this read keep a firm literal unique per type.
  if (
    owner.scope === "organization" &&
    updates.code !== undefined &&
    updates.code !== existing.code
  ) {
    const duplicate = await tx
      .select({ id: billingCodes.id })
      .from(billingCodes)
      .where(
        and(
          ownerCondition,
          eq(billingCodes.type, existing.type),
          eq(billingCodes.code, updates.code),
          ne(billingCodes.id, body.id),
        ),
      )
      .limit(1);
    if (duplicate.length > 0) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "billing_code_exists",
          message: "A billing code with this code already exists",
        }),
      );
    }
  }

  const [saved] = await tx
    .update(billingCodes)
    .set(updates)
    .where(and(eq(billingCodes.id, body.id), ownerCondition))
    .returning({ id: billingCodes.id });
  if (!saved) {
    return panic("Locked billing code was not updated");
  }

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.BILLING_CODE,
    resourceId: saved.id,
    changes,
  });

  return Result.ok(saved);
};

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Change one billing code's code string, label, sort order, or active " +
    "flag in a matter. Only the fields you pass are written, the code string " +
    "must stay unique within the matter for its type, and deactivating a " +
    "code stops it " +
    "being offered without rewriting entries already recorded under it. An " +
    "activity code that rates use keeps its code string: add a new code " +
    "with that string instead.",
  permissions: { billingCode: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: billingCodeRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  body: updateBillingCodeBodySchema,
} satisfies WorkspaceHandlerConfig;

const updateBillingCode = createSafeHandler(
  config,
  async function* ({ safeDb, session, workspaceId, body, recordAuditEvent }) {
    const outcome = yield* billingCodeWriteFailure(
      await resultTx(
        safeDb,
        async (tx) =>
          await updateBillingCodeInTx({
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

export default updateBillingCode;

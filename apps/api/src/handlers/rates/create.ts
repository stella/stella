import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { currencyCodeSchema } from "@stll/api-contract/currency-code";

import { resultTx } from "@/api/db/safe-db";
import { rateTables } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { rateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  rateTableOwnerColumns,
  rateTableOwnerCondition,
} from "@/api/lib/billing/rate-table-owner";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { displayNameSchema } from "@/api/lib/custom-schema";
import { lockRateTableWorkspace } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

export const createRateTableBodyEntries = {
  name: displayNameSchema(),
  currency: currencyCodeSchema,
  isDefault: v.optional(v.boolean()),
};

const createRateTableBodySchema = v.object(createRateTableBodyEntries);

export type CreateRateTableInTxOptions = {
  /** A transaction already holding the owner's lock. */
  tx: Transaction;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  body: v.InferOutput<typeof createRateTableBodySchema>;
  recordAuditEvent: AuditRecorder;
};

// Shared rate-table creation reused by the matter and rate-card handlers and
// the review organization seed, so all cap and audit the same way. The
// caller owns the transaction and holds the owner's lock: row locks cannot
// serialize the first table of an owner with none.
export const createRateTableInTx = async ({
  tx,
  organizationId,
  owner,
  body,
  recordAuditEvent,
}: CreateRateTableInTxOptions) => {
  const ownerCondition = rateTableOwnerCondition(organizationId, owner);
  // Every rate-table write of the owner holds its lock, so this read
  // stays current until the insert lands.
  const lockedRows = await tx
    .select({ id: rateTables.id, isDefault: rateTables.isDefault })
    .from(rateTables)
    .where(ownerCondition);

  if (lockedRows.length >= LIMITS.rateTablesPerOwner) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "rate_table_limit_reached",
        message: "Rate tables limit reached for this owner",
      }),
    );
  }

  // Rates resolve only from an owner's default table, so an owner that
  // has tables always has exactly one default: a table created while the
  // owner has none becomes the default whatever the request asked.
  const isDefault =
    body.isDefault === true || !lockedRows.some((row) => row.isDefault);

  const previousDefaults = isDefault
    ? await tx
        .update(rateTables)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(and(ownerCondition, eq(rateTables.isDefault, true)))
        .returning({ id: rateTables.id })
    : [];

  const [table] = await tx
    .insert(rateTables)
    .values({
      organizationId,
      ...rateTableOwnerColumns(owner),
      name: body.name,
      currency: body.currency,
      isDefault,
    })
    .returning({ id: rateTables.id });

  if (!table) {
    // The insert cleared the owner's previous default table above; the
    // refusal rolls the caller's transaction back with it.
    return Result.err(
      new HandlerError({
        status: 500,
        message: "Failed to create rate table",
      }),
    );
  }

  await recordAuditEvent(tx, [
    {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.RATE_TABLE,
      resourceId: table.id,
      changes: {
        created: {
          old: null,
          new: {
            ...rateTableOwnerColumns(owner),
            name: body.name,
            currency: body.currency,
            isDefault,
          },
        },
      },
    },
    ...previousDefaults.map((row) => ({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.RATE_TABLE,
      resourceId: row.id,
      changes: {
        isDefault: { old: true, new: false },
      },
    })),
  ]);

  return Result.ok({ id: table.id });
};

const createRateTable = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    idempotency: { type: "replay" },
    description:
      "Create a rate table, a named set of hourly rates in a single " +
      "currency, in a matter. Rates apply only from the matter's default " +
      "table, which takes precedence over the client's and the firm's rate " +
      "cards (rates.cards.create). Pass isDefault to make it the default, which clears the flag " +
      "on the previous default; a table created while the matter has no " +
      "default becomes the default. Matters have a fixed cap on how many " +
      "rate tables they may hold. Add the rates " +
      "themselves with rates.entries.create.",
    permissions: { rate: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: rateRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    body: createRateTableBodySchema,
  },
  async function* ({ safeDb, session, workspaceId, body, recordAuditEvent }) {
    const outcome = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        await lockRateTableWorkspace(tx, workspaceId);
        return await createRateTableInTx({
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

export default createRateTable;

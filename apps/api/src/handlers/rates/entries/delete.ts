import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { rateEntries } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { loadRateEntry } from "@/api/handlers/rates/existing-rate-entry";
import { rateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import {
  lockLegacyRateEntryTable,
  lockRateTableWorkspace,
} from "../rate-table-lock";

export const deleteRateEntryBodySchema = v.object({
  id: resourceIdSchema("rateEntry"),
});

const rateEntryParamsSchema = workspaceParams({
  rateTableId: resourceIdSchema("rateTable"),
});

type DeleteRateEntryOptions = {
  /** A transaction already holding the owner's lock. */
  tx: Transaction;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  params: { rateTableId: SafeId<"rateTable"> };
  body: v.InferOutput<typeof deleteRateEntryBodySchema>;
  recordAuditEvent: AuditRecorder;
};

/** One line deletion for any owner; the matter and rate-card handlers share it. */
export const deleteRateEntryInTx = async ({
  tx,
  organizationId,
  owner,
  params,
  body,
  recordAuditEvent,
}: DeleteRateEntryOptions) => {
  const loaded = await loadRateEntry({
    tx,
    organizationId,
    owner,
    rateTableId: params.rateTableId,
    entryId: body.id,
  });
  if (loaded.isErr()) {
    return Result.err(loaded.error);
  }

  await lockLegacyRateEntryTable(tx, params.rateTableId);
  const [removed] = await tx
    .delete(rateEntries)
    .where(
      and(
        eq(rateEntries.id, body.id),
        eq(rateEntries.rateTableId, params.rateTableId),
      ),
    )
    .returning({
      id: rateEntries.id,
      userId: rateEntries.userId,
      role: rateEntries.role,
      hourlyRate: rateEntries.hourlyRate,
      effectiveFrom: rateEntries.effectiveFrom,
      effectiveTo: rateEntries.effectiveTo,
    });
  if (!removed) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "rate_entry_not_found",
        message: "Rate entry not found",
      }),
    );
  }

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.RATE_ENTRY,
    resourceId: removed.id,
    changes: {
      deleted: {
        old: {
          userId: removed.userId,
          role: removed.role,
          hourlyRate: removed.hourlyRate,
          effectiveFrom: removed.effectiveFrom,
          effectiveTo: removed.effectiveTo,
        },
        new: null,
      },
    },
  });

  return Result.ok({ deleted: true });
};

const deleteRateEntry = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Delete one person, role, or table-default rate line (hourly rate and effective dates) from " +
      "a rate table, leaving the table and its other lines in place. Use " +
      "rates.delete to remove the whole table instead.",
    permissions: { rate: ["delete"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: rateRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    params: rateEntryParamsSchema,
    body: deleteRateEntryBodySchema,
  },
  async function* ({
    safeDb,
    session,
    workspaceId,
    params,
    body,
    recordAuditEvent,
  }) {
    const outcome = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        await lockRateTableWorkspace(tx, workspaceId);
        return await deleteRateEntryInTx({
          tx,
          organizationId: session.activeOrganizationId,
          owner: { scope: "matter", workspaceId },
          params,
          body,
          recordAuditEvent,
        });
      }),
    );
    return Result.ok(outcome);
  },
);

export default deleteRateEntry;

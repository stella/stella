import { panic, Result } from "better-result";
import { and, eq, ne } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { rateTables } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { rateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { rateTableOwnerCondition } from "@/api/lib/billing/rate-table-owner";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import {
  lockLegacyRateEntryTable,
  lockRateTableWorkspace,
} from "./rate-table-lock";

export const deleteRateTableBodySchema = v.object({
  id: resourceIdSchema("rateTable"),
});

type DeleteRateTableOptions = {
  /** A transaction already holding the owner's lock. */
  tx: Transaction;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  body: v.InferOutput<typeof deleteRateTableBodySchema>;
  recordAuditEvent: AuditRecorder;
};

/** One table deletion for any owner; the matter and rate-card handlers share it. */
export const deleteRateTableInTx = async ({
  tx,
  organizationId,
  owner,
  body,
  recordAuditEvent,
}: DeleteRateTableOptions) => {
  const ownerCondition = rateTableOwnerCondition(organizationId, owner);
  const outcome = await (async () => {
    // The owner lock that creating and updating a table take, so the
    // default decided here cannot change before this delete lands.
    // Previous builds create and move entries under this lock alone.
    await lockLegacyRateEntryTable(tx, body.id);
    const [existing] = await tx
      .select({
        isDefault: rateTables.isDefault,
      })
      .from(rateTables)
      .where(and(eq(rateTables.id, body.id), ownerCondition));

    if (!existing) {
      return { status: "not-found" as const };
    }

    // An owner with tables keeps exactly one default, so the default may
    // go only when it is the last table.
    if (existing.isDefault) {
      const [otherTable] = await tx
        .select({ id: rateTables.id })
        .from(rateTables)
        .where(and(ownerCondition, ne(rateTables.id, body.id)))
        .limit(1);
      if (otherTable) {
        return { status: "default-with-others" as const };
      }
    }

    const [removed] = await tx
      .delete(rateTables)
      .where(and(eq(rateTables.id, body.id), ownerCondition))
      .returning({
        id: rateTables.id,
        name: rateTables.name,
        currency: rateTables.currency,
      });
    if (!removed) {
      return { status: "not-found" as const };
    }

    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.RATE_TABLE,
      resourceId: removed.id,
      changes: {
        deleted: {
          old: {
            name: removed.name,
            currency: removed.currency,
          },
          new: null,
        },
      },
    });
    return { status: "deleted" as const };
  })();

  switch (outcome.status) {
    case "not-found":
      return Result.err(
        new HandlerError({
          status: 404,
          code: "rate_table_not_found",
          message: "Rate table not found",
        }),
      );
    case "default-with-others":
      return Result.err(
        new HandlerError({
          status: 400,
          code: "rate_table_default_in_use",
          message:
            "Cannot delete the default rate table while its owner has " +
            "other tables. Set another table as default first.",
        }),
      );
    case "deleted":
      return Result.ok({ deleted: true });
    default:
      outcome satisfies never;
      return panic("Unknown rate table deletion outcome");
  }
};

const deleteRateTable = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Permanently delete one rate table from a matter and, with it, every " +
      "per-user rate line it holds. While the matter has other tables, its " +
      "default table is refused until another table is made the default; " +
      "the matter's last table can always be deleted. Time entries already " +
      "recorded keep the rate they were billed at.",
    permissions: { rate: ["delete"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: rateRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    body: deleteRateTableBodySchema,
  },
  async function* ({ safeDb, session, workspaceId, body, recordAuditEvent }) {
    const outcome = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        await lockRateTableWorkspace(tx, workspaceId);
        return await deleteRateTableInTx({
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

export default deleteRateTable;

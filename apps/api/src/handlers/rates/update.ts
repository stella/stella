import { panic, Result } from "better-result";
import { and, eq, ne, sql } from "drizzle-orm";
import * as v from "valibot";

import { currencyCodeSchema } from "@stll/api-contract/currency-code";
import { currencyMinorUnitDigits } from "@stll/money";

import type { SafeDb } from "@/api/db/safe-db";
import { rateEntries, rateTables } from "@/api/db/schema";
import { rateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  lockRateTableOwner,
  rateTableOwnerCondition,
} from "@/api/lib/billing/rate-table-owner";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { pickDefined } from "@/api/lib/pick-defined";

import { lockLegacyRateEntryTable } from "./rate-table-lock";

export const updateRateTableBodySchema = v.object({
  id: resourceIdSchema("rateTable"),
  name: v.optional(displayNameSchema()),
  currency: v.optional(currencyCodeSchema),
  isDefault: v.optional(v.boolean()),
});

type UpdateRateTableOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  body: v.InferOutput<typeof updateRateTableBodySchema>;
  recordAuditEvent: AuditRecorder;
};

/** One table update for any owner; the matter and rate-card handlers share it. */
export const updateRateTableForOwner = async function* ({
  safeDb,
  organizationId,
  owner,
  body,
  recordAuditEvent,
}: UpdateRateTableOptions) {
  const ownerCondition = rateTableOwnerCondition(organizationId, owner);
  const existing = yield* Result.await(
    safeDb((tx) =>
      tx
        .select({ id: rateTables.id })
        .from(rateTables)
        .where(and(eq(rateTables.id, body.id), ownerCondition))
        .limit(1),
    ),
  );

  if (existing.length === 0) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "rate_table_not_found",
        message: "Rate table not found",
      }),
    );
  }

  const changedFields = pickDefined(body, ["name", "currency", "isDefault"]);
  const updates = {
    ...changedFields,
    updatedAt: new Date(),
  };

  const outcome = yield* Result.await(
    safeDb(async (tx) => {
      await lockRateTableOwner(tx, organizationId, owner);
      // Previous builds create and move entries under this lock alone.
      await lockLegacyRateEntryTable(tx, body.id);
      // The currency the rates are currently stored in, read under a row
      // lock BEFORE anything is written. The `existing` read above happened
      // outside this transaction, so a currency change that landed in
      // between would leave this one scaling from a code the table no longer
      // carries; the lock also serializes two concurrent currency changes,
      // which would otherwise both scale from the same starting point.
      const lockedRows = await tx
        .select({
          currency: rateTables.currency,
          name: rateTables.name,
          isDefault: rateTables.isDefault,
        })
        .from(rateTables)
        .where(and(eq(rateTables.id, body.id), ownerCondition));
      const locked = lockedRows.at(0);
      if (!locked) {
        return { status: "rate-not-found" as const };
      }
      const sourceCurrency = locked.currency;

      // Read under the owner lock that creating and updating a table take,
      // so a default seen here is not cleared before this write lands.
      if (body.isDefault === false) {
        const otherDefault = await tx
          .select({ id: rateTables.id })
          .from(rateTables)
          .where(
            and(
              ownerCondition,
              eq(rateTables.isDefault, true),
              ne(rateTables.id, body.id),
            ),
          )
          .limit(1);
        if (otherDefault.length === 0) {
          return { status: "no-other-default" as const };
        }
      }

      const nextCurrency = changedFields.currency;
      const exponentShift =
        nextCurrency === undefined || nextCurrency === sourceCurrency
          ? 0
          : currencyMinorUnitDigits(nextCurrency) -
            currencyMinorUnitDigits(sourceCurrency);

      // Three decimals from none multiplies by a thousand, so a rate well
      // inside the old currency's range can leave the range where a stored
      // integer still names itself. Refused here, before any write: the
      // column is `bigint` and would take the value, but the API reads it
      // back as a JSON number.
      if (exponentShift > 0) {
        const beyondRange = await tx
          .select({ id: rateEntries.id })
          .from(rateEntries)
          .where(
            and(
              eq(rateEntries.rateTableId, body.id),
              sql`ABS(ROUND(${rateEntries.hourlyRate} * power(10::numeric, ${exponentShift}))) > ${Number.MAX_SAFE_INTEGER}`,
            ),
          )
          .limit(1);
        if (beyondRange.length > 0) {
          return { status: "rate-out-of-range" as const };
        }
      }

      const previousDefaults = body.isDefault
        ? await tx
            .update(rateTables)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(and(ownerCondition, eq(rateTables.isDefault, true)))
            .returning({ id: rateTables.id })
        : [];

      await tx
        .update(rateTables)
        .set(updates)
        .where(and(eq(rateTables.id, body.id), ownerCondition));

      // A rate table's currency is the currency of every rate under it, and
      // a rate is stored in that currency's minor units. Changing the code
      // alone would restate every rate's value (10000 is 100.00 USD and
      // 10000 JPY), so the rates move with it, in this transaction. Rates
      // already copied onto time entries are not rewritten; those entries
      // carry the currency they were billed in.
      //
      // One set-based statement, not a CASE built from an earlier SELECT:
      // each row's own current value is what gets scaled, so a rate updated
      // between that read and this write is carried forward rather than
      // overwritten with the value it used to have. The shift is the same
      // for every row because both currencies are fixed, and `power` on
      // `numeric` keeps the arithmetic exact.
      if (exponentShift !== 0) {
        await tx
          .update(rateEntries)
          .set({
            hourlyRate: sql`ROUND(${rateEntries.hourlyRate} * power(10::numeric, ${exponentShift}))::bigint`,
          })
          .where(eq(rateEntries.rateTableId, body.id));
      }

      const changeEntries = new Map<string, { old: unknown; new: unknown }>();
      for (const field of ["name", "currency", "isDefault"] as const) {
        const next = changedFields[field];
        if (next !== undefined) {
          // Every old value comes from the same locked snapshot as the write.
          changeEntries.set(field, {
            old: locked[field],
            new: next,
          });
        }
      }
      const changes: Record<string, { old: unknown; new: unknown }> =
        Object.fromEntries(changeEntries);

      const auditEvents = [
        {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.RATE_TABLE,
          resourceId: body.id,
          changes,
        },
      ];
      for (const row of previousDefaults) {
        if (row.id === body.id) {
          continue;
        }
        auditEvents.push({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.RATE_TABLE,
          resourceId: row.id,
          changes: {
            isDefault: { old: true, new: false },
          },
        });
      }

      await recordAuditEvent(tx, auditEvents);
      return { status: "updated" as const };
    }),
  );

  switch (outcome.status) {
    case "rate-not-found":
      return Result.err(
        new HandlerError({
          status: 404,
          code: "rate_table_not_found",
          message: "Rate table not found",
        }),
      );
    case "no-other-default":
      return Result.err(
        new HandlerError({
          status: 400,
          code: "rate_table_default_required",
          message: "Cannot unset default: no other default rate table exists",
        }),
      );
    case "rate-out-of-range":
      return Result.err(
        new HandlerError({
          status: 400,
          code: "rate_table_rate_out_of_range",
          message:
            "A rate in this table cannot be restated in the new currency; " +
            "reduce it or re-enter the rates in that currency first",
        }),
      );
    case "updated":
      return Result.ok({ id: body.id });
    default:
      outcome satisfies never;
      return panic("Unknown rate table update outcome");
  }
};

const updateRateTable = createSafeHandler(
  {
    contract: "patch",
    description:
      "Rename a rate table, change its currency, or make it the matter's " +
      "default, which clears the flag on the previous default. Unsetting the " +
      "flag on the only default table is refused, so a matter that has a " +
      "default keeps one; a matter whose tables were all created without the " +
      "flag has none, and rate resolution handles that. Rates already " +
      "recorded on time entries are not rewritten.",
    permissions: { rate: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: rateRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    body: updateRateTableBodySchema,
  },
  async function* ({ safeDb, session, workspaceId, body, recordAuditEvent }) {
    return yield* updateRateTableForOwner({
      safeDb,
      organizationId: session.activeOrganizationId,
      owner: { scope: "matter", workspaceId },
      body,
      recordAuditEvent,
    });
  },
);

export default updateRateTable;

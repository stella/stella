import { panic, Result } from "better-result";
import { and, eq, gte, isNull, lte, ne, or } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { currencyCodeSchema } from "@stll/api-contract/currency-code";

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
import {
  minorUnitAmountSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import { pickDefined } from "@/api/lib/pick-defined";

import { lockLegacyRateEntryTable } from "../rate-table-lock";

export const updateRateEntryBodySchema = v.object({
  id: resourceIdSchema("rateEntry"),
  currency: currencyCodeSchema,
  hourlyRate: v.optional(minorUnitAmountSchema(0)),
  effectiveFrom: v.optional(apiDateSchema),
  effectiveTo: v.optional(v.nullable(apiDateSchema)),
});

const rateEntryParamsSchema = workspaceParams({
  rateTableId: resourceIdSchema("rateTable"),
});

type UpdateRateEntryOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  params: { rateTableId: SafeId<"rateTable"> };
  body: v.InferOutput<typeof updateRateEntryBodySchema>;
  recordAuditEvent: AuditRecorder;
};

/** One line update for any owner; the matter and rate-card handlers share it. */
export const updateRateEntryForOwner = async function* ({
  safeDb,
  organizationId,
  owner,
  params,
  body,
  recordAuditEvent,
}: UpdateRateEntryOptions) {
  const updates = {
    ...pickDefined(body, ["effectiveFrom", "effectiveTo"]),
    ...(body.hourlyRate !== undefined
      ? { hourlyRate: cents(body.hourlyRate) }
      : {}),
  };

  const datesChanged =
    body.effectiveFrom !== undefined || body.effectiveTo !== undefined;

  const outcome = yield* Result.await(
    safeDb(async (tx) => {
      await lockRateTableOwner(tx, organizationId, owner);
      // Previous builds create entries under this lock alone.
      await lockLegacyRateEntryTable(tx, params.rateTableId);
      const [table] = await tx
        .select({ currency: rateTables.currency })
        .from(rateTables)
        .where(
          and(
            eq(rateTables.id, params.rateTableId),
            rateTableOwnerCondition(organizationId, owner),
          ),
        )
        .limit(1);
      if (!table) {
        return { status: "table-not-found" as const };
      }
      if (table.currency !== body.currency) {
        return { status: "currency-changed" as const };
      }

      const lockedRows = await tx
        .select({
          userId: rateEntries.userId,
          role: rateEntries.role,
          activityCodeId: rateEntries.activityCodeId,
          hourlyRate: rateEntries.hourlyRate,
          effectiveFrom: rateEntries.effectiveFrom,
          effectiveTo: rateEntries.effectiveTo,
        })
        .from(rateEntries)
        .where(
          and(
            eq(rateEntries.id, body.id),
            eq(rateEntries.rateTableId, params.rateTableId),
          ),
        );
      const locked = lockedRows.at(0);
      if (!locked) {
        return { status: "entry-not-found" as const };
      }

      if (Object.keys(updates).length === 0) {
        return { status: "updated" as const };
      }

      if (datesChanged) {
        const resolvedFrom = body.effectiveFrom ?? locked.effectiveFrom;
        const resolvedTo =
          body.effectiveTo !== undefined
            ? body.effectiveTo
            : locked.effectiveTo;

        if (resolvedTo && resolvedTo < resolvedFrom) {
          return { status: "invalid-range" as const };
        }

        const userCondition = locked.userId
          ? eq(rateEntries.userId, locked.userId)
          : isNull(rateEntries.userId);

        const overlapFromCondition = resolvedTo
          ? lte(rateEntries.effectiveFrom, resolvedTo)
          : undefined;

        const overlapToCondition = or(
          isNull(rateEntries.effectiveTo),
          gte(rateEntries.effectiveTo, resolvedFrom),
        );

        const overlapConditions = [
          eq(rateEntries.rateTableId, params.rateTableId),
          userCondition,
          locked.role === null
            ? isNull(rateEntries.role)
            : eq(rateEntries.role, locked.role),
          locked.activityCodeId === null
            ? isNull(rateEntries.activityCodeId)
            : eq(rateEntries.activityCodeId, locked.activityCodeId),
          ne(rateEntries.id, body.id),
          overlapToCondition,
        ];
        if (overlapFromCondition) {
          overlapConditions.push(overlapFromCondition);
        }

        const overlapRows = await tx
          .select({ id: rateEntries.id })
          .from(rateEntries)
          .where(and(...overlapConditions))
          .limit(1);
        const overlap = overlapRows.at(0);

        if (overlap) {
          return { status: "overlap" as const };
        }
      }

      await tx
        .update(rateEntries)
        .set(updates)
        .where(
          and(
            eq(rateEntries.id, body.id),
            eq(rateEntries.rateTableId, params.rateTableId),
          ),
        );

      const changeEntries = new Map<string, { old: unknown; new: unknown }>();
      for (const field of [
        "effectiveFrom",
        "effectiveTo",
        "hourlyRate",
      ] as const) {
        const next = updates[field];
        if (next !== undefined) {
          changeEntries.set(field, { old: locked[field] ?? null, new: next });
        }
      }
      const changes: Record<string, { old: unknown; new: unknown }> =
        Object.fromEntries(changeEntries);

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.RATE_ENTRY,
        resourceId: body.id,
        changes,
      });

      return { status: "updated" as const };
    }),
  );

  switch (outcome.status) {
    case "table-not-found":
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Rate table not found",
        }),
      );
    case "currency-changed":
      return Result.err(
        new HandlerError({
          status: 409,
          code: "rate_table_currency_changed",
          hint: "List the rate tables again, then retry with the table's current currency.",
          message: "Rate table currency changed; reload and try again",
        }),
      );
    case "entry-not-found":
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Rate entry not found",
        }),
      );
    case "invalid-range":
      return Result.err(
        new HandlerError({
          status: 400,
          code: "rate_entry_invalid_range",
          message: "effectiveTo must be >= effectiveFrom",
        }),
      );
    case "overlap":
      return Result.err(
        new HandlerError({
          status: 400,
          code: "rate_entry_overlap",
          message:
            "Date range overlaps with an existing entry for this person, role, or table default",
        }),
      );
    case "updated":
      return Result.ok({ id: body.id });
    default: {
      outcome satisfies never;
      return panic("Unknown rate-entry update outcome");
    }
  }
};

const updateRateEntry = createSafeHandler(
  {
    contract: "patch",
    description:
      "Change one rate line's hourly rate or effective dates in a rate " +
      "table, naming the table currency its minor units use. Changing the dates re-checks for overlap against the other " +
      "lines for the same person, role, or table default and is refused on a conflict; the selector a line " +
      "applies to cannot be changed here. A stale currency is refused; list the tables and retry with the table's current currency.",
    permissions: { rate: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: rateRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    params: rateEntryParamsSchema,
    body: updateRateEntryBodySchema,
  },
  async function* ({
    safeDb,
    session,
    workspaceId,
    params,
    body,
    recordAuditEvent,
  }) {
    return yield* updateRateEntryForOwner({
      safeDb,
      organizationId: session.activeOrganizationId,
      owner: { scope: "matter", workspaceId },
      params,
      body,
      recordAuditEvent,
    });
  },
);

export default updateRateEntry;

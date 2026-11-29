import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { currencyCodeSchema } from "@stll/api-contract/currency-code";

import { abortableTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import { rateTables } from "@/api/db/schema";
import { rateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  lockRateTableOwner,
  rateTableOwnerColumns,
  rateTableOwnerCondition,
} from "@/api/lib/billing/rate-table-owner";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { displayNameSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

export const createRateTableBodyEntries = {
  name: displayNameSchema(),
  currency: currencyCodeSchema,
  isDefault: v.optional(v.boolean()),
};

const createRateTableBodySchema = v.object(createRateTableBodyEntries);

export type CreateRateTableHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  body: v.InferOutput<typeof createRateTableBodySchema>;
  recordAuditEvent: AuditRecorder;
};

// Shared rate-table creation reused by the matter and rate-card handlers and
// the review organization seed, so all lock, cap and audit the same way.
export const createRateTableHandler = async function* ({
  safeDb,
  organizationId,
  owner,
  body,
  recordAuditEvent,
}: CreateRateTableHandlerProps) {
  const ownerCondition = rateTableOwnerCondition(organizationId, owner);
  const txResult = yield* Result.await(
    abortableTx(safeDb, async (tx) => {
      // Row locks cannot serialize the first table of an owner with none.
      await lockRateTableOwner(tx, organizationId, owner);
      // Every rate-table write of the owner holds the lock above, so this
      // read stays current until the insert lands.
      const lockedRows = await tx
        .select({ id: rateTables.id, isDefault: rateTables.isDefault })
        .from(rateTables)
        .where(ownerCondition);

      if (lockedRows.length >= LIMITS.rateTablesPerOwner) {
        throw new HandlerError({
          status: 400,
          message: "Rate tables limit reached for this owner",
        });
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
        // The insert cleared the owner's previous default table above, so
        // returning here would leave an owner with no default at all.
        throw new HandlerError({
          status: 500,
          message: "Failed to create rate table",
        });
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

      return { id: table.id };
    }),
  );

  return Result.ok({ id: txResult.id });
};

const createRateTable = createSafeHandler(
  {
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
    return yield* createRateTableHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      owner: { scope: "matter", workspaceId },
      body,
      recordAuditEvent,
    });
  },
);

export default createRateTable;

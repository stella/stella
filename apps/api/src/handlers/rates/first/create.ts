import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { rateTables, workspaces } from "@/api/db/schema";
import { rateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { rateTableOwnerCondition } from "@/api/lib/billing/rate-table-owner";
import { userIdSchema } from "@/api/lib/custom-schema";
import {
  lockWorkspaceLifecycle,
  withAggregateLock,
} from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { createRateTableBodyEntries, createRateTableInTx } from "../create";
import {
  createRateEntryBodySchema,
  createRateEntryInTx,
} from "../entries/create";

const createFirstRate = createSafeHandler(
  {
    effect: "write",
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["rateTableWorkspace"],
    },
    contract: "patch",
    idempotency: { type: "replay" },
    description:
      "Create a matter's first rate table and one person's hourly rate in its currency, effective from the given date. The amount is in minor currency units. If a table already exists, read the current rates before continuing.",
    permissions: { rate: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: rateRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    body: v.strictObject({
      name: createRateTableBodyEntries.name,
      currency: createRateTableBodyEntries.currency,
      userId: userIdSchema,
      hourlyRate: createRateEntryBodySchema.entries.hourlyRate,
      effectiveFrom: createRateEntryBodySchema.entries.effectiveFrom,
    }),
  },
  async function* ({ safeDb, session, workspaceId, body, recordAuditEvent }) {
    const outcome = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        await lockWorkspaceLifecycle(tx, workspaceId);
        const held = await withAggregateLock({
          aggregate: "rateTableWorkspace",
          id: { workspaceId },
          tx,
        });
        if (held.status !== "locked") {
          panic("Blocking rate-table lock was not acquired");
        }
        const organizationId = session.activeOrganizationId;
        const owner = { scope: "matter", workspaceId } as const;
        const [existing] = await tx
          .select({ id: rateTables.id })
          .from(workspaces)
          .leftJoin(rateTables, rateTableOwnerCondition(organizationId, owner))
          .where(
            and(
              eq(workspaces.organizationId, organizationId),
              eq(workspaces.id, workspaceId),
            ),
          )
          .limit(1);
        if (!existing) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "not_found",
              message: "Matter not found",
              hint: "Select a matter you can open and try again.",
            }),
          );
        }
        if (existing.id !== null) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: "conflict",
              message: "This matter already has a rate table",
              hint: "Call rates.list and review the current default table before adding a rate with rates.entries.create.",
            }),
          );
        }
        const shared = { tx, organizationId, owner, recordAuditEvent };
        const { name, ...line } = body;
        const table = await createRateTableInTx({
          ...shared,
          body: { name, currency: body.currency },
        });
        if (table.isErr()) {
          return Result.err(table.error);
        }
        const rateTableId = table.value.id;
        const entry = await createRateEntryInTx({
          ...shared,
          params: { rateTableId },
          body: line,
        });
        if (entry.isErr()) {
          return Result.err(entry.error);
        }
        return Result.ok({ rateTableId, rateEntryId: entry.value.id });
      }),
    );
    return Result.ok(outcome);
  },
);
export default createFirstRate;

import { panic, Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import {
  loadRateCardOwner,
  rateCardEntryParamsSchema,
} from "@/api/handlers/rates/cards/owner";
import {
  deleteRateEntryBodySchema,
  deleteRateEntryInTx,
} from "@/api/handlers/rates/entries/delete";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Delete one person, role, or fallback rate line from a firm or client " +
    "rate card, leaving the card and its other lines in place. Use " +
    "rates.cards.delete to remove the whole card.",
  permissions: { rate: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: rateCardRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["rateCardOrganization"],
  },
  params: rateCardEntryParamsSchema,
  body: deleteRateEntryBodySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const outcome = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const held = await withAggregateLock({
          aggregate: "rateCardOrganization",
          id: { organizationId },
          tx,
        });
        if (held.status !== "locked") {
          return panic("Blocking rate-card lock was not acquired");
        }
        const owner = await loadRateCardOwner({
          tx,
          organizationId,
          rateTableId: params.rateTableId,
        });
        if (owner.isErr()) {
          return owner;
        }
        return await deleteRateEntryInTx({
          tx,
          organizationId,
          owner: owner.value,
          params,
          body,
          recordAuditEvent,
        });
      }),
    );
    return Result.ok(outcome);
  },
);

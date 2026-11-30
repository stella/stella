import { panic, Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import {
  loadRateCardOwner,
  rateCardEntryParamsSchema,
} from "@/api/handlers/rates/cards/owner";
import {
  updateRateEntryBodySchema,
  updateRateEntryInTx,
} from "@/api/handlers/rates/entries/update";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Change one rate line's hourly rate or effective dates on a firm or " +
    "client rate card, naming the card currency its minor units use. New " +
    "dates are re-checked for overlap against the other lines for the same " +
    "selector; the selector itself cannot be changed here. A stale currency " +
    "is refused; call rates.cards.list and retry.",
  permissions: { rate: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: rateCardRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["rateCardOrganization"],
  },
  params: rateCardEntryParamsSchema,
  body: updateRateEntryBodySchema,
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
        return await updateRateEntryInTx({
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

import { panic, Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import { loadRateCardOwner } from "@/api/handlers/rates/cards/owner";
import {
  updateRateTableBodySchema,
  updateRateTableInTx,
} from "@/api/handlers/rates/update";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Rename a firm or client rate card, change its currency (its rates are " +
    "restated in the new currency's minor units), or make it its owner's " +
    "default, which clears the flag on the previous default. Unsetting the " +
    "flag on the only default is refused. Rates already recorded on time " +
    "entries are not rewritten.",
  permissions: { rate: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: rateCardRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["rateCardOrganization"],
  },
  body: updateRateTableBodySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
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
          rateTableId: body.id,
        });
        if (owner.isErr()) {
          return owner;
        }
        return await updateRateTableInTx({
          tx,
          organizationId,
          owner: owner.value,
          body,
          recordAuditEvent,
        });
      }),
    );
    return Result.ok(outcome);
  },
);

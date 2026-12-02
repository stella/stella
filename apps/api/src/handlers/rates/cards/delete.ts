import { panic, Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import { loadRateCardOwner } from "@/api/handlers/rates/cards/owner";
import {
  deleteRateTableBodySchema,
  deleteRateTableInTx,
} from "@/api/handlers/rates/delete";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete one firm or client rate card and every rate line it " +
    "holds. An owner's default card is refused while the owner has other " +
    "cards; its last card can always be deleted. Time entries already " +
    "recorded keep the rate they were billed at.",
  permissions: { rate: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: rateCardRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["rateCardOrganization"],
  },
  body: deleteRateTableBodySchema,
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
        return await deleteRateTableInTx({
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

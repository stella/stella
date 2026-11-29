import { Result } from "better-result";

import { loadRateCardOwner } from "@/api/handlers/rates/cards/owner";
import {
  updateRateTableBodySchema,
  updateRateTableForOwner,
} from "@/api/handlers/rates/update";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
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
    const owner = yield* Result.await(
      loadRateCardOwner({ safeDb, organizationId, rateTableId: body.id }),
    );
    return yield* updateRateTableForOwner({
      safeDb,
      organizationId,
      owner,
      body,
      recordAuditEvent,
    });
  },
);

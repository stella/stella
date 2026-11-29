import { Result } from "better-result";

import { loadRateCardOwner } from "@/api/handlers/rates/cards/owner";
import {
  deleteRateTableBodySchema,
  deleteRateTableForOwner,
} from "@/api/handlers/rates/delete";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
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
    const owner = yield* Result.await(
      loadRateCardOwner({ safeDb, organizationId, rateTableId: body.id }),
    );
    return yield* deleteRateTableForOwner({
      safeDb,
      organizationId,
      owner,
      body,
      recordAuditEvent,
    });
  },
);

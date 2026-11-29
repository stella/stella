import { Result } from "better-result";

import {
  loadRateCardOwner,
  rateCardEntryParamsSchema,
} from "@/api/handlers/rates/cards/owner";
import {
  deleteRateEntryBodySchema,
  deleteRateEntryForOwner,
} from "@/api/handlers/rates/entries/delete";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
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
    const owner = yield* Result.await(
      loadRateCardOwner({
        safeDb,
        organizationId,
        rateTableId: params.rateTableId,
      }),
    );
    return yield* deleteRateEntryForOwner({
      safeDb,
      organizationId,
      owner,
      params,
      body,
      recordAuditEvent,
    });
  },
);

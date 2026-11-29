import { Result } from "better-result";

import {
  loadRateCardOwner,
  rateCardEntryParamsSchema,
} from "@/api/handlers/rates/cards/owner";
import {
  createRateEntryBodySchema,
  createRateEntryHandler,
} from "@/api/handlers/rates/entries/create";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";

const config = {
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Add one rate line to a firm or client rate card: an hourly rate in " +
    "integer minor currency units, naming the card currency those units use, " +
    "effective from a date and optionally until another. Pass userId for a " +
    "person-specific rate, role for an organization-role rate, or neither for " +
    "the card fallback; optionally activityCodeId, a firm activity code. " +
    "Refused when dates overlap a line for the same selector, when userId is " +
    "not an organization member, or when the card is at its line limit. A " +
    "stale currency is refused; call rates.cards.list and retry.",
  permissions: { rate: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: rateCardRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["rateCardOrganization"],
  },
  params: rateCardEntryParamsSchema,
  body: createRateEntryBodySchema,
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
    return yield* createRateEntryHandler({
      safeDb,
      organizationId,
      owner,
      params,
      body,
      recordAuditEvent,
    });
  },
  { authorize: authorizeOrganizationReplay },
);

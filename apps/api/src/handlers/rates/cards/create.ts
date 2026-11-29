import { Result } from "better-result";
import * as v from "valibot";

import {
  authorizeRateCardOwner,
  rateCardOwnerSchema,
} from "@/api/handlers/rates/cards/owner";
import {
  createRateTableBodyEntries,
  createRateTableHandler,
} from "@/api/handlers/rates/create";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";

const config = {
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Create a rate card: a named set of hourly rates in one currency owned " +
    "by the firm (owner.scope organization) or by one client (owner.scope " +
    "client with clientId). Only an owner's default card prices time: a " +
    "matter's default table wins, then its client's default card, then the " +
    "firm's. Pass isDefault to make it the owner's default; the first card " +
    "of an owner becomes the default. Add rates with rates.cards.entries.create.",
  permissions: { rate: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: rateCardRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["rateCardOrganization"],
  },
  body: v.object({ owner: rateCardOwnerSchema, ...createRateTableBodyEntries }),
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const owner = yield* Result.await(
      authorizeRateCardOwner({ safeDb, organizationId, owner: body.owner }),
    );
    return yield* createRateTableHandler({
      safeDb,
      organizationId,
      owner,
      body: {
        name: body.name,
        currency: body.currency,
        isDefault: body.isDefault,
      },
      recordAuditEvent,
    });
  },
  { authorize: authorizeOrganizationReplay },
);

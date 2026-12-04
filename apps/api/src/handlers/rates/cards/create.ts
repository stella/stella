import { panic, Result } from "better-result";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import {
  authorizeRateCardOwner,
  rateCardOwnerSchema,
} from "@/api/handlers/rates/cards/owner";
import {
  createRateTableBodyEntries,
  createRateTableInTx,
} from "@/api/handlers/rates/create";
import { rateCardRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";

const config = {
  effect: "write",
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
        const owner = await authorizeRateCardOwner({
          tx,
          organizationId,
          owner: body.owner,
        });
        if (owner.isErr()) {
          return owner;
        }
        return await createRateTableInTx({
          tx,
          organizationId,
          owner: owner.value,
          body: {
            name: body.name,
            currency: body.currency,
            isDefault: body.isDefault,
          },
          recordAuditEvent,
        });
      }),
    );
    return Result.ok(outcome);
  },
  { authorize: authorizeOrganizationReplay },
);

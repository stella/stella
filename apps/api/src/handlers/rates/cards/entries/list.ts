import { Result } from "better-result";

import {
  loadRateCardOwner,
  rateCardEntryParamsSchema,
} from "@/api/handlers/rates/cards/owner";
import {
  readRateEntriesForOwner,
  readRateEntriesQuerySchema,
} from "@/api/handlers/rates/entries/list";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { RATE_CARD_READ_PERMISSION } from "@/api/lib/billing/rate-table-owner";
import { rateEntryMoneyResponse } from "@/api/lib/billing/response-schemas";

const config = {
  effect: "unverified",
  moneyResponse: rateEntryMoneyResponse,
  contract: "patch",
  description:
    "List the rate lines of one firm or client rate card, earliest " +
    "effective-from first, with cursor pagination. Each line carries the " +
    "hourly rate in minor currency units, its effective dates, its person or " +
    "organization role selector and optional firm activity code (all null " +
    "for the card fallback).",
  permissions: RATE_CARD_READ_PERMISSION,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "billing_admin",
    consumesServices: false,
  },
  access: "read",
  params: rateCardEntryParamsSchema,
  query: readRateEntriesQuerySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, query }) {
    const organizationId = session.activeOrganizationId;
    const loaded = yield* Result.await(
      safeDb(
        async (tx) =>
          await loadRateCardOwner({
            tx,
            organizationId,
            rateTableId: params.rateTableId,
          }),
      ),
    );
    const owner = yield* loaded;
    return yield* readRateEntriesForOwner({
      safeDb,
      organizationId,
      owner,
      rateTableId: params.rateTableId,
      query,
    });
  },
);

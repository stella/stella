import { Result } from "better-result";

import {
  authorizeRateCardOwner,
  rateCardOwnerVariants,
} from "@/api/handlers/rates/cards/owner";
import {
  rateTablePageQueryEntries,
  readRateTablesForOwner,
} from "@/api/handlers/rates/list";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { RATE_CARD_READ_PERMISSION } from "@/api/lib/billing/rate-table-owner";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the firm's rate cards (scope organization) or one client's " +
    "(scope client with clientId), oldest first with cursor pagination: each " +
    "table's name, currency, default flag and line count. A time entry's rate " +
    "comes from its matter's default table, then its client's default card, " +
    "then the firm's default card; rates.resolve names which one priced it.",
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
  query: rateCardOwnerVariants(rateTablePageQueryEntries),
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    const organizationId = session.activeOrganizationId;
    const authorized = yield* Result.await(
      safeDb(
        async (tx) =>
          await authorizeRateCardOwner({ tx, organizationId, owner: query }),
      ),
    );
    const owner = yield* authorized;
    return yield* readRateTablesForOwner({
      safeDb,
      organizationId,
      owner,
      query: { limit: query.limit, cursor: query.cursor },
    });
  },
);

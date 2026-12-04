import {
  readBillingCodesForOwners,
  readBillingCodesQuerySchema,
} from "@/api/handlers/billing-codes/list";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { RATE_CARD_READ_PERMISSION } from "@/api/lib/billing/rate-table-owner";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the firm-wide task and activity billing codes, usable in every " +
    "matter beside the matter's own, ordered by sort order then code, with " +
    "cursor pagination. Filter by type and by whether the code is active.",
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
  query: readBillingCodesQuerySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    return yield* readBillingCodesForOwners({
      safeDb,
      organizationId: session.activeOrganizationId,
      owners: [{ scope: "organization" }],
      query,
    });
  },
);

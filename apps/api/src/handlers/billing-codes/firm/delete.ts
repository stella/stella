import { Result } from "better-result";

import {
  deleteBillingCodeBodySchema,
  deleteBillingCodeForOwner,
} from "@/api/handlers/billing-codes/delete";
import { firmBillingCodeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  contract: "patch",
  description:
    "Permanently delete one firm-wide billing code. Time entries already " +
    "recorded under it keep their stored code string. Refused while any " +
    "firm, client or matter rate line names it; remove those lines first.",
  permissions: { billingCode: ["delete"], organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: firmBillingCodeRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "independent",
    reason:
      "Locks the one code row it deletes; the foreign key from rate lines refuses a referenced delete.",
  },
  body: deleteBillingCodeBodySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const deleted = yield* Result.await(
      deleteBillingCodeForOwner({
        safeDb,
        organizationId: session.activeOrganizationId,
        owner: { scope: "organization" },
        body,
        recordAuditEvent,
      }),
    );
    return Result.ok(deleted);
  },
);

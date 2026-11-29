import {
  updateBillingCodeBodySchema,
  updateBillingCodeForOwner,
} from "@/api/handlers/billing-codes/update";
import { firmBillingCodeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  contract: "patch",
  description:
    "Change one firm-wide billing code's code string, label, sort order, or " +
    "active flag. Only the fields you pass are written; the code string must " +
    "stay unique among the firm's codes of its type, and deactivating a code " +
    "stops it being offered without rewriting entries already recorded.",
  permissions: { billingCode: ["update"], organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: firmBillingCodeRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "independent",
    reason:
      "Writes one code row by id; the unique firm code key, not an aggregate, keeps its literal unique.",
  },
  body: updateBillingCodeBodySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    return yield* updateBillingCodeForOwner({
      safeDb,
      organizationId: session.activeOrganizationId,
      owner: { scope: "organization" },
      body,
      recordAuditEvent,
    });
  },
);

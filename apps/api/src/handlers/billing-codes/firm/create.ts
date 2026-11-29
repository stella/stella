import {
  createBillingCodeBodySchema,
  createBillingCodeForOwner,
} from "@/api/handlers/billing-codes/create";
import { firmBillingCodeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";

const config = {
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Add one firm-wide task or activity billing code, offered in every " +
    "matter beside the matter's own codes and usable by firm, client and " +
    "matter rate lines. The code string is unique among the firm's codes of " +
    "its type; a duplicate is refused, and the firm has a fixed cap on how " +
    "many codes it may hold.",
  permissions: { billingCode: ["create"], organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: firmBillingCodeRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["rateCardOrganization"],
  },
  body: createBillingCodeBodySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    return yield* createBillingCodeForOwner({
      safeDb,
      organizationId: session.activeOrganizationId,
      owner: { scope: "organization" },
      body,
      recordAuditEvent,
    });
  },
  { authorize: authorizeOrganizationReplay },
);

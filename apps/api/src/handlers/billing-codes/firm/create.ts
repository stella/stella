import { panic, Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import {
  billingCodeWriteFailure,
  createBillingCodeBodySchema,
  createBillingCodeInTx,
} from "@/api/handlers/billing-codes/create";
import { firmBillingCodeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Add one firm-wide task or activity billing code, offered in every " +
    "matter beside the matter's own codes and usable by firm, client and " +
    "matter rate lines. The code string is unique among the firm's codes of " +
    "its type; a duplicate is refused, and the firm has a fixed cap on how " +
    "many codes it may hold.",
  permissions: { billingCode: ["create"], organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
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
    const organizationId = session.activeOrganizationId;
    const outcome = yield* billingCodeWriteFailure(
      await resultTx(safeDb, async (tx) => {
        const held = await withAggregateLock({
          aggregate: "rateCardOrganization",
          id: { organizationId },
          tx,
        });
        if (held.status !== "locked") {
          return panic("Blocking rate-card lock was not acquired");
        }
        return await createBillingCodeInTx({
          tx,
          organizationId,
          owner: { scope: "organization" },
          body,
          recordAuditEvent,
        });
      }),
    );
    return Result.ok(outcome);
  },
  { authorize: authorizeOrganizationReplay },
);

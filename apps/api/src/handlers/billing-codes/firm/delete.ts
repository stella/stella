import { panic, Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import {
  billingCodeDeleteFailure,
  deleteBillingCodeBodySchema,
  deleteBillingCodeInTx,
} from "@/api/handlers/billing-codes/delete";
import { firmBillingCodeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete one firm-wide billing code. Time entries already " +
    "recorded under it keep their stored code string. Refused while any " +
    "firm, client or matter rate line names it; remove those lines first.",
  permissions: { billingCode: ["delete"], organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: firmBillingCodeRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["rateCardOrganization"],
  },
  body: deleteBillingCodeBodySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const outcome = yield* billingCodeDeleteFailure(
      await resultTx(safeDb, async (tx) => {
        const held = await withAggregateLock({
          aggregate: "rateCardOrganization",
          id: { organizationId },
          tx,
        });
        if (held.status !== "locked") {
          return panic("Blocking rate-card lock was not acquired");
        }
        return await deleteBillingCodeInTx({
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
);

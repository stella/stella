import { panic, Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import { billingCodeWriteFailure } from "@/api/handlers/billing-codes/create";
import {
  updateBillingCodeBodySchema,
  updateBillingCodeInTx,
} from "@/api/handlers/billing-codes/update";
import { firmBillingCodeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Change one firm-wide billing code's label, sort order or active flag, " +
    "or a task code's code string. Only the fields you pass are written; the " +
    "code string must stay unique among the firm's codes of its type, and " +
    "deactivating a code stops it being offered without rewriting entries " +
    "already recorded. A firm-wide activity code keeps its code string: add " +
    "a new code with that string instead.",
  permissions: { billingCode: ["update"], organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: firmBillingCodeRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["rateCardOrganization"],
  },
  body: updateBillingCodeBodySchema,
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
        return await updateBillingCodeInTx({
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

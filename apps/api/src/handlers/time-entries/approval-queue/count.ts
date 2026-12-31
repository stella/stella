import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import {
  approvalQueueScope,
  countApprovalQueue,
} from "@/api/lib/billing/approval-queue";

const countPendingApprovals = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "Count the submitted time entries awaiting the signed-in user's approval, up to 1000. Feeds the navigation badge.",
    permissions: { timeEntry: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    mcp: { type: "internal", reason: "ui_navigation_state" },
    access: "read",
    query: v.strictObject({}),
  },
  async function* ({ safeDb, user, memberRole, session }) {
    const organizationId = session.activeOrganizationId;
    const pendingCount = yield* Result.await(
      safeDb(
        async (tx) =>
          await countApprovalQueue(tx, {
            scope: approvalQueueScope({
              organizationId,
              userId: user.id,
              memberRole,
            }),
            organizationId,
          }),
      ),
    );
    return Result.ok({ pendingCount });
  },
);

export default countPendingApprovals;

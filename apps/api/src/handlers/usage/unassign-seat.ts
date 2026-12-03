import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { usageSeatAssignments } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { userIdSchema } from "@/api/lib/custom-schema";
import { lockAssignmentCapacity } from "@/api/lib/usage/assignment-capacity";

/**
 * Release a member's per-user included limit. Idempotent: releasing
 * an unassigned member is a no-op success, so retries and races with
 * member removal stay quiet.
 */

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "hosted_billing" },
  body: v.object({ userId: userIdSchema }),
} satisfies HandlerConfig;

const unassignSeat = createSafeRootHandler(
  config,
  async function* ({ body, session, safeDb, recordAuditEvent }) {
    yield* Result.await(
      safeDb(async (tx) => {
        // Serialize with designation so a racing capacity check cannot
        // count a row that this release is about to remove.
        await lockAssignmentCapacity(tx, session.activeOrganizationId);

        const deleted = await tx
          .delete(usageSeatAssignments)
          .where(
            and(
              eq(
                usageSeatAssignments.organizationId,
                session.activeOrganizationId,
              ),
              eq(usageSeatAssignments.userId, body.userId),
            ),
          )
          .returning({ id: usageSeatAssignments.id });
        if (deleted.at(0) === undefined) {
          return;
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: session.activeOrganizationId,
          metadata: {
            field: "usageAssignment",
            userId: body.userId,
          },
        });
      }),
    );
    return Result.ok({ assigned: false });
  },
);

export default unassignSeat;

import { Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";

import { settlementAccounts } from "@/api/db/schema";
import { settlementAccountRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { settlementAccountParams } from "@/api/handlers/seller-profiles/accounts/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { lockSellerProfileSettlementAccounts } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Archive an operating settlement account so it cannot be selected on new drafts. " +
    "Issued invoices keep their snapshotted settlement coordinates.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  realtime: settlementAccountRealtimeUpdates,
  params: settlementAccountParams,
  aggregateMutation: {
    type: "independent",
    reason:
      "Locks the seller profile row in one transaction to archive one settlement account, clear its default flag, and record its audit event.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session, recordAuditEvent }) {
    const archived = yield* Result.await(
      safeDb(async (tx) => {
        await lockSellerProfileSettlementAccounts(tx, params.sellerProfileId);
        const rows = await tx
          .update(settlementAccounts)
          .set({
            archivedAt: new Date(),
            isDefault: false,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(settlementAccounts.id, params.settlementAccountId),
              eq(settlementAccounts.sellerProfileId, params.sellerProfileId),
              eq(
                settlementAccounts.organizationId,
                session.activeOrganizationId,
              ),
              isNull(settlementAccounts.archivedAt),
            ),
          )
          .returning({ id: settlementAccounts.id });
        const row = rows.at(0);
        if (row) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.SETTLEMENT_ACCOUNT,
            resourceId: row.id,
            workspaceId: null,
            metadata: {
              change: "archived",
              sellerProfileId: params.sellerProfileId,
            },
          });
        }
        return row ?? null;
      }),
    );
    if (!archived) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "settlement_account_not_found",
          message: "Settlement account not found",
        }),
      );
    }
    return Result.ok({ id: archived.id, archived: true });
  },
);

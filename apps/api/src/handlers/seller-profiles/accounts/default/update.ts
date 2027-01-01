import { panic, Result } from "better-result";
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
    "Make one active operating settlement account the default for its seller profile and currency.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  realtime: settlementAccountRealtimeUpdates,
  params: settlementAccountParams,
  aggregateMutation: {
    type: "independent",
    reason:
      "Locks the seller profile row in one transaction to rotate the default settlement account for one currency and record its audit event.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session, recordAuditEvent }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        await lockSellerProfileSettlementAccounts(tx, params.sellerProfileId);
        const [target] = await tx
          .select({
            id: settlementAccounts.id,
            currency: settlementAccounts.currency,
            isDefault: settlementAccounts.isDefault,
          })
          .from(settlementAccounts)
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
          .limit(1);
        if (!target) {
          return null;
        }
        if (target.isDefault) {
          return target;
        }
        const currentRows = await tx
          .update(settlementAccounts)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(
            and(
              eq(settlementAccounts.sellerProfileId, params.sellerProfileId),
              eq(settlementAccounts.currency, target.currency),
              eq(settlementAccounts.isDefault, true),
              isNull(settlementAccounts.archivedAt),
            ),
          )
          .returning({ id: settlementAccounts.id });
        const updatedRows = await tx
          .update(settlementAccounts)
          .set({ isDefault: true, updatedAt: new Date() })
          .where(eq(settlementAccounts.id, target.id))
          .returning({ id: settlementAccounts.id });
        const updated =
          updatedRows.at(0) ??
          panic("Failed to set default settlement account");
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.SETTLEMENT_ACCOUNT,
          resourceId: updated.id,
          workspaceId: null,
          metadata: {
            change: "set_default",
            sellerProfileId: params.sellerProfileId,
            currency: target.currency,
            previousDefaultId: currentRows.at(0)?.id ?? null,
          },
        });
        return updated;
      }),
    );
    if (!result) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "settlement_account_not_found",
          message: "Settlement account not found",
        }),
      );
    }
    return Result.ok({ id: result.id, isDefault: true });
  },
);

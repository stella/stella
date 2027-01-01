import { panic, Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";

import { parseSettlementAccountCoordinates } from "@stll/invoicing";

import { sellerProfiles, settlementAccounts } from "@/api/db/schema";
import { settlementAccountRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { createSettlementAccountBody } from "@/api/handlers/seller-profiles/accounts/schema";
import { sellerProfileParams } from "@/api/handlers/seller-profiles/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { columnsFromCoordinates } from "@/api/lib/billing/settlement-accounts";
import { lockSellerProfileSettlementAccounts } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationPermissionReplay } from "@/api/lib/idempotency/organization-replay-authorization";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Create an operating settlement account for an active issuer profile. " +
    "The first active account for a currency becomes the default for that currency.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  realtime: settlementAccountRealtimeUpdates,
  params: sellerProfileParams,
  body: createSettlementAccountBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "Locks the seller profile row in one transaction to serialize default-per-currency settlement account creation and audit logging.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ body, params, safeDb, session, recordAuditEvent }) {
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        await lockSellerProfileSettlementAccounts(tx, params.sellerProfileId);
        const [seller] = await tx
          .select({
            id: sellerProfiles.id,
            country: sellerProfiles.country,
          })
          .from(sellerProfiles)
          .where(
            and(
              eq(sellerProfiles.id, params.sellerProfileId),
              eq(sellerProfiles.organizationId, session.activeOrganizationId),
              isNull(sellerProfiles.archivedAt),
            ),
          )
          .limit(1);
        if (!seller) {
          return { status: "not_found" as const };
        }

        const parsedCoords = parseSettlementAccountCoordinates(
          body.scheme === "iban" ? { ...body, iban: body.iban ?? "" } : body,
          { country: seller.country },
        );
        if (parsedCoords.isErr()) {
          return {
            status: "invalid" as const,
            message: parsedCoords.error.message,
          };
        }
        const coordCols = columnsFromCoordinates(parsedCoords.value);

        const [existingDefault] = await tx
          .select({ id: settlementAccounts.id })
          .from(settlementAccounts)
          .where(
            and(
              eq(settlementAccounts.sellerProfileId, params.sellerProfileId),
              eq(settlementAccounts.currency, body.currency),
              eq(settlementAccounts.isDefault, true),
              isNull(settlementAccounts.archivedAt),
            ),
          )
          .limit(1);

        const makeDefault =
          body.isDefault === true || existingDefault === undefined;
        if (makeDefault && existingDefault !== undefined) {
          await tx
            .update(settlementAccounts)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(eq(settlementAccounts.id, existingDefault.id));
        }

        const rows = await tx
          .insert(settlementAccounts)
          .values({
            organizationId: session.activeOrganizationId,
            sellerProfileId: params.sellerProfileId,
            label: body.label,
            currency: body.currency,
            bankName: body.bankName?.trim() || null,
            isDefault: makeDefault,
            ...coordCols,
          })
          .returning({
            id: settlementAccounts.id,
            isDefault: settlementAccounts.isDefault,
          });
        const row = rows.at(0) ?? panic("Failed to create settlement account");
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.SETTLEMENT_ACCOUNT,
          resourceId: row.id,
          workspaceId: null,
          metadata: {
            sellerProfileId: params.sellerProfileId,
            currency: body.currency,
            scheme: coordCols.scheme,
            isDefault: row.isDefault,
          },
        });
        return { status: "created" as const, row };
      }),
    );
    if (outcome.status === "not_found") {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "seller_profile_not_found",
          message: "Seller profile not found",
        }),
      );
    }
    if (outcome.status === "invalid") {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_settlement_account",
          message: outcome.message,
        }),
      );
    }
    return Result.ok(outcome.row);
  },
  {
    authorize: async (ctx) =>
      await authorizeOrganizationPermissionReplay(ctx, config.permissions),
  },
);

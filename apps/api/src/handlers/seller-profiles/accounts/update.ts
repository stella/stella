import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  parseSettlementAccountCoordinates,
  type SettlementAccountCoordinates,
} from "@stll/invoicing";

import { sellerProfiles, settlementAccounts } from "@/api/db/schema";
import { settlementAccountRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  settlementAccountParams,
  updateSettlementAccountBody,
} from "@/api/handlers/seller-profiles/accounts/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { columnsFromCoordinates } from "@/api/lib/billing/settlement-accounts";
import { lockActiveSettlementAccount } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Update an active operating settlement account for an issuer profile. " +
    "Editing an account never alters coordinates already snapshotted onto issued invoices.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  realtime: settlementAccountRealtimeUpdates,
  params: settlementAccountParams,
  body: updateSettlementAccountBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "Locks and updates one active settlement account row and its audit event in a single transaction without mutating invoices.",
  },
} satisfies HandlerConfig;

type ExistingSettlementAccount = NonNullable<
  Awaited<ReturnType<typeof lockActiveSettlementAccount>>
>;

const buildCandidateCoordinates = (
  existing: ExistingSettlementAccount,
  body: {
    iban?: string | undefined;
    bic?: string | null | undefined;
    accountNumber?: string | null | undefined;
    sortCode?: string | undefined;
    routingNumber?: string | undefined;
    accountType?: "checking" | "savings" | undefined;
  },
):
  | { status: "ok"; coordinates: SettlementAccountCoordinates }
  | { status: "invalid"; message: string } => {
  switch (existing.scheme) {
    case "iban":
      if (
        body.sortCode !== undefined ||
        body.routingNumber !== undefined ||
        body.accountType !== undefined
      ) {
        return {
          status: "invalid",
          message:
            "IBAN settlement accounts do not accept sortCode, routingNumber, or accountType",
        };
      }
      return {
        status: "ok",
        coordinates: {
          scheme: "iban",
          iban: body.iban ?? existing.iban ?? "",
          bic: body.bic === undefined ? existing.bic : body.bic,
          accountNumber:
            body.accountNumber === undefined
              ? existing.accountNumber
              : body.accountNumber,
        },
      };
    case "uk_domestic":
      if (
        body.iban !== undefined ||
        body.routingNumber !== undefined ||
        body.accountType !== undefined
      ) {
        return {
          status: "invalid",
          message:
            "UK domestic settlement accounts do not accept iban, routingNumber, or accountType",
        };
      }
      return {
        status: "ok",
        coordinates: {
          scheme: "uk_domestic",
          sortCode: body.sortCode ?? existing.sortCode ?? "",
          accountNumber: body.accountNumber ?? existing.accountNumber ?? "",
          bic: body.bic === undefined ? existing.bic : body.bic,
        },
      };
    case "us_domestic":
      if (body.iban !== undefined || body.sortCode !== undefined) {
        return {
          status: "invalid",
          message:
            "US domestic settlement accounts do not accept iban or sortCode",
        };
      }
      return {
        status: "ok",
        coordinates: {
          scheme: "us_domestic",
          routingNumber: body.routingNumber ?? existing.routingNumber ?? "",
          accountNumber: body.accountNumber ?? existing.accountNumber ?? "",
          accountType: body.accountType ?? existing.accountType ?? "checking",
          bic: body.bic === undefined ? existing.bic : body.bic,
        },
      };
    default: {
      existing.scheme satisfies never;
      return panic("Unknown settlement account scheme");
    }
  }
};

export default createSafeRootHandler(
  config,
  async function* ({ body, params, safeDb, session, recordAuditEvent }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const existing = await lockActiveSettlementAccount(tx, {
          organizationId: session.activeOrganizationId,
          sellerProfileId: params.sellerProfileId,
          settlementAccountId: params.settlementAccountId,
        });
        if (!existing) {
          return { status: "not_found" as const };
        }

        const candidate = buildCandidateCoordinates(existing, body);
        if (candidate.status === "invalid") {
          return candidate;
        }

        const [seller] = await tx
          .select({ country: sellerProfiles.country })
          .from(sellerProfiles)
          .where(
            and(
              eq(sellerProfiles.id, params.sellerProfileId),
              eq(sellerProfiles.organizationId, session.activeOrganizationId),
            ),
          )
          .limit(1);

        const parsed = parseSettlementAccountCoordinates(
          candidate.coordinates,
          { country: seller?.country },
        );
        if (parsed.isErr()) {
          return {
            status: "invalid" as const,
            message: parsed.error.message,
          };
        }

        const coordCols = columnsFromCoordinates(parsed.value);
        const nextLabel = body.label ?? existing.label;
        let nextBankName: string | null = existing.bankName;
        if (body.bankName === null) {
          nextBankName = null;
        } else if (body.bankName !== undefined) {
          nextBankName = body.bankName.trim() || null;
        }

        const [updated] = await tx
          .update(settlementAccounts)
          .set({
            label: nextLabel,
            bankName: nextBankName,
            ...coordCols,
            updatedAt: new Date(),
          })
          .where(eq(settlementAccounts.id, existing.id))
          .returning({ id: settlementAccounts.id });
        if (!updated) {
          return { status: "not_found" as const };
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.SETTLEMENT_ACCOUNT,
          resourceId: updated.id,
          workspaceId: null,
          metadata: {
            sellerProfileId: params.sellerProfileId,
            changedFields: Object.keys(body),
          },
        });
        return { status: "updated" as const, id: updated.id };
      }),
    );

    if (result.status === "not_found") {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "settlement_account_not_found",
          message: "Settlement account not found",
        }),
      );
    }
    if (result.status === "invalid") {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_settlement_account",
          message: result.message,
        }),
      );
    }
    return Result.ok({ id: result.id });
  },
);

import { panic } from "better-result";
import { and, eq, isNull } from "drizzle-orm";

import type {
  SettlementAccountCoordinates,
  SettlementAccountScheme,
  UsBankAccountType,
} from "@stll/invoicing";

import { settlementAccounts } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

export type SettlementSnapshot = {
  settlementScheme: SettlementAccountScheme | null;
  settlementIban: string | null;
  settlementBic: string | null;
  settlementAccountNumber: string | null;
  settlementSortCode: string | null;
  settlementRoutingNumber: string | null;
  settlementAccountType: UsBankAccountType | null;
  settlementBankName: string | null;
};

export const EMPTY_SETTLEMENT_SNAPSHOT: SettlementSnapshot = {
  settlementScheme: null,
  settlementIban: null,
  settlementBic: null,
  settlementAccountNumber: null,
  settlementSortCode: null,
  settlementRoutingNumber: null,
  settlementAccountType: null,
  settlementBankName: null,
};

export const SETTLEMENT_ACCOUNT_COORDINATE_COLUMNS = {
  id: settlementAccounts.id,
  sellerProfileId: settlementAccounts.sellerProfileId,
  label: settlementAccounts.label,
  currency: settlementAccounts.currency,
  scheme: settlementAccounts.scheme,
  iban: settlementAccounts.iban,
  bic: settlementAccounts.bic,
  accountNumber: settlementAccounts.accountNumber,
  sortCode: settlementAccounts.sortCode,
  routingNumber: settlementAccounts.routingNumber,
  accountType: settlementAccounts.accountType,
  bankName: settlementAccounts.bankName,
  isDefault: settlementAccounts.isDefault,
} as const;

type SettlementAccountCoordinateRow = {
  scheme: SettlementAccountScheme;
  iban: string | null;
  bic: string | null;
  accountNumber: string | null;
  sortCode: string | null;
  routingNumber: string | null;
  accountType: UsBankAccountType | null;
  bankName: string | null;
};

export const snapshotFromSettlementAccount = (
  account: SettlementAccountCoordinateRow,
): SettlementSnapshot => ({
  settlementScheme: account.scheme,
  settlementIban: account.iban,
  settlementBic: account.bic,
  settlementAccountNumber: account.accountNumber,
  settlementSortCode: account.sortCode,
  settlementRoutingNumber: account.routingNumber,
  settlementAccountType: account.accountType,
  settlementBankName: account.bankName,
});

export const coordinatesFromSettlementSnapshot = (
  snapshot: SettlementSnapshot,
): SettlementAccountCoordinates | null => {
  if (snapshot.settlementScheme === null) {
    return null;
  }
  switch (snapshot.settlementScheme) {
    case "iban":
      return snapshot.settlementIban === null
        ? null
        : {
            scheme: "iban",
            iban: snapshot.settlementIban,
            bic: snapshot.settlementBic,
            accountNumber: snapshot.settlementAccountNumber,
          };
    case "uk_domestic":
      return snapshot.settlementSortCode === null ||
        snapshot.settlementAccountNumber === null
        ? null
        : {
            scheme: "uk_domestic",
            sortCode: snapshot.settlementSortCode,
            accountNumber: snapshot.settlementAccountNumber,
            bic: snapshot.settlementBic,
          };
    case "us_domestic":
      return snapshot.settlementRoutingNumber === null ||
        snapshot.settlementAccountNumber === null ||
        snapshot.settlementAccountType === null
        ? null
        : {
            scheme: "us_domestic",
            routingNumber: snapshot.settlementRoutingNumber,
            accountNumber: snapshot.settlementAccountNumber,
            accountType: snapshot.settlementAccountType,
            bic: snapshot.settlementBic,
          };
    default: {
      snapshot.settlementScheme satisfies never;
      return panic("Unknown settlement account scheme");
    }
  }
};

export const columnsFromCoordinates = (
  coordinates: SettlementAccountCoordinates,
): {
  scheme: SettlementAccountScheme;
  iban: string | null;
  bic: string | null;
  accountNumber: string | null;
  sortCode: string | null;
  routingNumber: string | null;
  accountType: UsBankAccountType | null;
} => {
  switch (coordinates.scheme) {
    case "iban":
      return {
        scheme: "iban",
        iban: coordinates.iban,
        bic: coordinates.bic ?? null,
        accountNumber: coordinates.accountNumber ?? null,
        sortCode: null,
        routingNumber: null,
        accountType: null,
      };
    case "uk_domestic":
      return {
        scheme: "uk_domestic",
        iban: null,
        bic: coordinates.bic ?? null,
        accountNumber: coordinates.accountNumber,
        sortCode: coordinates.sortCode,
        routingNumber: null,
        accountType: null,
      };
    case "us_domestic":
      return {
        scheme: "us_domestic",
        iban: null,
        bic: coordinates.bic ?? null,
        accountNumber: coordinates.accountNumber,
        sortCode: null,
        routingNumber: coordinates.routingNumber,
        accountType: coordinates.accountType,
      };
    default: {
      coordinates satisfies never;
      return panic("Unknown settlement account scheme");
    }
  }
};

/**
 * Resolves the operating settlement account for a draft invoice: explicit
 * selection first (must belong to the invoice's seller profile), otherwise the
 * active default account for `(sellerProfileId, currency)`.
 */
export const resolveDraftSettlementAccount = async (
  tx: Transaction,
  {
    organizationId,
    sellerProfileId,
    settlementAccountId,
    currency,
  }: {
    organizationId: SafeId<"organization">;
    sellerProfileId: SafeId<"sellerProfile"> | null;
    settlementAccountId: SafeId<"settlementAccount"> | null;
    currency: string;
  },
) => {
  if (sellerProfileId === null) {
    return null;
  }
  if (settlementAccountId !== null) {
    const selected = await tx
      .select(SETTLEMENT_ACCOUNT_COORDINATE_COLUMNS)
      .from(settlementAccounts)
      .where(
        and(
          eq(settlementAccounts.id, settlementAccountId),
          eq(settlementAccounts.organizationId, organizationId),
          eq(settlementAccounts.sellerProfileId, sellerProfileId),
        ),
      )
      .limit(1);
    return selected.at(0) ?? null;
  }
  const fallbackDefault = await tx
    .select(SETTLEMENT_ACCOUNT_COORDINATE_COLUMNS)
    .from(settlementAccounts)
    .where(
      and(
        eq(settlementAccounts.organizationId, organizationId),
        eq(settlementAccounts.sellerProfileId, sellerProfileId),
        eq(settlementAccounts.currency, currency),
        eq(settlementAccounts.isDefault, true),
        isNull(settlementAccounts.archivedAt),
      ),
    )
    .limit(1);
  return fallbackDefault.at(0) ?? null;
};

/**
 * Resolves the settlement snapshot for an invoice: issued (or previously
 * finalized) invoices always read their snapshotted `settlement_*` columns;
 * unissued drafts resolve from their selected or default `settlement_accounts`
 * row. Never falls back to live `seller_profiles` columns.
 */
export const readEffectiveInvoiceSettlement = async (
  tx: Transaction,
  invoice: SettlementSnapshot & {
    organizationId: SafeId<"organization">;
    sellerProfileId: SafeId<"sellerProfile"> | null;
    settlementAccountId: SafeId<"settlementAccount"> | null;
    currency: string;
    status: string;
    finalizedAt?: Date | null;
  },
): Promise<SettlementSnapshot> => {
  if (
    invoice.status !== "draft" ||
    (invoice.finalizedAt !== null && invoice.finalizedAt !== undefined)
  ) {
    return {
      settlementScheme: invoice.settlementScheme,
      settlementIban: invoice.settlementIban,
      settlementBic: invoice.settlementBic,
      settlementAccountNumber: invoice.settlementAccountNumber,
      settlementSortCode: invoice.settlementSortCode,
      settlementRoutingNumber: invoice.settlementRoutingNumber,
      settlementAccountType: invoice.settlementAccountType,
      settlementBankName: invoice.settlementBankName,
    };
  }
  const account = await resolveDraftSettlementAccount(tx, {
    organizationId: invoice.organizationId,
    sellerProfileId: invoice.sellerProfileId,
    settlementAccountId: invoice.settlementAccountId,
    currency: invoice.currency,
  });
  return account === null
    ? EMPTY_SETTLEMENT_SNAPSHOT
    : snapshotFromSettlementAccount(account);
};

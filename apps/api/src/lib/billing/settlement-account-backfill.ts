import { randomUUIDv7 } from "bun";
import * as v from "valibot";

import {
  czSkDomesticToIban,
  normalizeCzSkCountry,
  normalizeIban,
} from "@stll/invoicing";

import { setDedicatedStatementTimeout } from "@/api/db/dedicated-connection-timeouts";
import type { OnlineRepair } from "@/api/db/online-migration-connection";
import { lockInvoiceRepairBatch } from "@/api/lib/db/aggregate-lock";
import {
  READ_COMMITTED_BEGIN,
  runRawTransaction,
} from "@/api/lib/db/raw-transaction";
import { abortTransaction } from "@/api/lib/db/transaction-abort";

const SETTLEMENT_ACCOUNTS_MIGRATION = "20270101080151_settlement_accounts";

/**
 * Online backfills behind migration 20270101080151_settlement_accounts:
 *
 * 1. Create a default operating `settlement_accounts` row for every
 *    `(seller_profile_id, currency)` pair across `seller_profiles.default_currency`
 *    and every distinct currency used on the seller's `invoices` (issued or draft),
 *    whenever the seller carries a valid legacy `iban` or a convertible CZ/SK
 *    domestic `account_number` and lacks an active default for that currency.
 *    Scans with a keyset cursor (`sp.id > lastId`) so rows with unparseable
 *    legacy coordinates are skipped cleanly without re-selection.
 * 2. Backfill snapshotted settlement coordinates onto pre-cutover issued
 *    `invoices` (`(status <> 'draft' OR finalized_at IS NOT NULL) AND
 *    settlement_snapshotted_at IS NULL`) using a keyset cursor (`i.id > lastId`).
 *    Rows whose seller carries an unparseable non-empty legacy IBAN are skipped
 *    without stamping `settlement_snapshotted_at` so invalid-IBAN refusals stay
 *    intact; rows with valid, CZ/SK-convertible, or absent bank details are
 *    stamped so the backfill terminates and post-cutover invoices are never altered.
 */

const BATCH_SIZE = 500;
const BATCH_STATEMENT_TIMEOUT_MS = 60_000;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

const SELLER_CONVERTIBLE_CANDIDATE_PREDICATE = `
  (
    (sp.iban IS NOT NULL AND btrim(sp.iban) <> '')
    OR (
      sp.account_number IS NOT NULL
      AND btrim(sp.account_number) <> ''
      AND upper(btrim(coalesce(sp.country, ''))) IN ('CZ', 'SK')
    )
  )
`;

const SELLER_TARGET_CURRENCIES_SUBQUERY = `
  SELECT sp.default_currency AS currency
  UNION
  SELECT i.currency
  FROM public.invoices i
  WHERE i.seller_profile_id = sp.id
    AND i.organization_id = sp.organization_id
`;

const SELLER_MISSING_CURRENCY_DEFAULT_PREDICATE = `
  EXISTS (
    SELECT 1
    FROM (
      ${SELLER_TARGET_CURRENCIES_SUBQUERY}
    ) target_currency
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.settlement_accounts sa
      WHERE sa.seller_profile_id = sp.id
        AND sa.currency = target_currency.currency
        AND sa.is_default = true
        AND sa.archived_at IS NULL
    )
  )
`;

const UNBACKFILLED_ISSUED_INVOICES_PREDICATE = `
  (i.status <> 'draft' OR i.finalized_at IS NOT NULL)
  AND i.settlement_snapshotted_at IS NULL
`;

const resolveLegacySellerIban = (row: {
  country: string | null;
  iban: string | null;
  account_number: string | null;
}): { iban: string; accountNumber: string | null } | null => {
  const trimmedIban = row.iban?.trim() ?? "";
  if (trimmedIban !== "") {
    const normalized = normalizeIban(trimmedIban);
    if (normalized === null) {
      return null;
    }
    return {
      iban: normalized,
      accountNumber: row.account_number?.trim() || null,
    };
  }
  const trimmedAccount = row.account_number?.trim() ?? "";
  const czSkCountry = normalizeCzSkCountry(row.country);
  if (trimmedAccount !== "" && czSkCountry !== null) {
    const converted = czSkDomesticToIban(trimmedAccount, czSkCountry);
    if (converted.isOk()) {
      return {
        iban: converted.value,
        accountNumber: trimmedAccount,
      };
    }
  }
  return null;
};

const sellerCandidateSchema = v.object({
  id: v.string(),
  country: v.nullable(v.string()),
  iban: v.nullable(v.string()),
  account_number: v.nullable(v.string()),
});

const sellerRowSchema = v.object({
  id: v.string(),
  organization_id: v.string(),
  country: v.nullable(v.string()),
  iban: v.nullable(v.string()),
  bic: v.nullable(v.string()),
  account_number: v.nullable(v.string()),
  missing_currencies: v.array(v.string()),
});

const repairSellerSettlementBatch = async (
  connection: Parameters<OnlineRepair["repair"]>[0],
  cursor: string,
) => {
  const outcome = await runRawTransaction(
    connection,
    READ_COMMITTED_BEGIN,
    async () => {
      await setDedicatedStatementTimeout(
        connection.execute,
        BATCH_STATEMENT_TIMEOUT_MS,
      );
      const rawRows = await connection.query(
        `
          SELECT
            sp.id,
            sp.organization_id,
            sp.country,
            sp.iban,
            sp.bic,
            sp.account_number,
            ARRAY(
              SELECT target_currency.currency
              FROM (
                ${SELLER_TARGET_CURRENCIES_SUBQUERY}
              ) target_currency
              WHERE NOT EXISTS (
                SELECT 1
                FROM public.settlement_accounts sa
                WHERE sa.seller_profile_id = sp.id
                  AND sa.currency = target_currency.currency
                  AND sa.is_default = true
                  AND sa.archived_at IS NULL
              )
              ORDER BY target_currency.currency
            ) AS missing_currencies
          FROM public.seller_profiles sp
          WHERE sp.id > $1::uuid
            AND ${SELLER_CONVERTIBLE_CANDIDATE_PREDICATE}
            AND ${SELLER_MISSING_CURRENCY_DEFAULT_PREDICATE}
          ORDER BY sp.id
          LIMIT $2
        `,
        [cursor, BATCH_SIZE],
      );
      const rows = v.parse(v.array(sellerRowSchema), rawRows);
      for (const row of rows) {
        const resolved = resolveLegacySellerIban(row);
        if (resolved === null) {
          continue;
        }
        const bic = row.bic ? row.bic.trim().toUpperCase() || null : null;
        for (const currency of row.missing_currencies) {
          await connection.query(
            `
              INSERT INTO public.settlement_accounts (
                id,
                organization_id,
                seller_profile_id,
                label,
                currency,
                scheme,
                iban,
                bic,
                account_number,
                is_default
              )
              VALUES ($1, $2, $3, $4, $5, 'iban', $6, $7, $8, true)
              ON CONFLICT DO NOTHING
            `,
            [
              randomUUIDv7(),
              row.organization_id,
              row.id,
              "Operating account",
              currency,
              resolved.iban,
              bic,
              resolved.accountNumber,
            ],
          );
        }
      }
      return {
        end: "commit" as const,
        value: {
          count: rows.length,
          lastId: rows.at(-1)?.id ?? cursor,
        },
      };
    },
  );
  return outcome.isOk() ? outcome.value : abortTransaction(outcome.error);
};

export const SELLER_SETTLEMENT_ACCOUNTS_BACKFILL = {
  introducedBy: SETTLEMENT_ACCOUNTS_MIGRATION,
  name: "seller-settlement-accounts-backfill",
  readCompletion: async (connection) => {
    let lastId = ZERO_UUID;
    for (;;) {
      const rawRows = await connection.query(
        `
          SELECT sp.id, sp.country, sp.iban, sp.account_number
          FROM public.seller_profiles sp
          WHERE sp.id > $1::uuid
            AND ${SELLER_CONVERTIBLE_CANDIDATE_PREDICATE}
            AND ${SELLER_MISSING_CURRENCY_DEFAULT_PREDICATE}
          ORDER BY sp.id
          LIMIT $2
        `,
        [lastId, BATCH_SIZE],
      );
      const rows = v.parse(v.array(sellerCandidateSchema), rawRows);
      if (rows.length === 0) {
        return { type: "complete" } as const;
      }
      for (const row of rows) {
        if (resolveLegacySellerIban(row) !== null) {
          return {
            type: "incomplete",
            reason:
              "Seller profiles with convertible bank details lack a default settlement account for one or more currencies",
          } as const;
        }
      }
      const tail = rows.at(-1);
      if (tail === undefined || rows.length < BATCH_SIZE) {
        return { type: "complete" } as const;
      }
      lastId = tail.id;
    }
  },
  repair: async (connection) => {
    let lastId = ZERO_UUID;
    for (;;) {
      const batch = await repairSellerSettlementBatch(connection, lastId);
      if (batch.count < BATCH_SIZE) {
        return { type: "complete" } as const;
      }
      lastId = batch.lastId;
    }
  },
} satisfies OnlineRepair;

const issuedInvoiceCandidateSchema = v.object({
  id: v.string(),
  iban: v.nullable(v.string()),
});

const issuedInvoiceRowSchema = v.object({
  id: v.string(),
  country: v.nullable(v.string()),
  iban: v.nullable(v.string()),
  bic: v.nullable(v.string()),
  account_number: v.nullable(v.string()),
  settlement_account_id: v.nullable(v.string()),
});

const isConvertibleLegacyIban = (iban: string | null): boolean => {
  const trimmed = iban?.trim() ?? "";
  return trimmed === "" || normalizeIban(trimmed) !== null;
};

const repairIssuedInvoiceSettlementBatch = async (
  connection: Parameters<OnlineRepair["repair"]>[0],
  cursor: string,
) => {
  const outcome = await runRawTransaction(
    connection,
    READ_COMMITTED_BEGIN,
    async () => {
      await setDedicatedStatementTimeout(
        connection.execute,
        BATCH_STATEMENT_TIMEOUT_MS,
      );
      const locked = v.parse(
        v.array(v.object({ id: v.string() })),
        await lockInvoiceRepairBatch({
          connection,
          predicate: UNBACKFILLED_ISSUED_INVOICES_PREDICATE,
          limit: BATCH_SIZE,
          afterId: cursor,
        }),
      );
      if (locked.length === 0) {
        return {
          end: "commit" as const,
          value: { count: 0, lastId: cursor },
        };
      }
      const lockedIds = locked.map(({ id }) => id).join(",");
      const rawRows = await connection.query(
        `
          SELECT
            i.id,
            sp.country,
            sp.iban,
            sp.bic,
            sp.account_number,
            (
              SELECT sa.id
              FROM public.settlement_accounts sa
              WHERE sa.seller_profile_id = sp.id
                AND sa.currency = i.currency
                AND sa.is_default = true
                AND sa.archived_at IS NULL
              LIMIT 1
            ) AS settlement_account_id
          FROM public.invoices i
          LEFT JOIN public.seller_profiles sp
            ON sp.id = i.seller_profile_id
           AND sp.organization_id = i.organization_id
          WHERE i.id = ANY(string_to_array($1, ',')::uuid[])
            AND i.settlement_snapshotted_at IS NULL
          ORDER BY i.id
        `,
        [lockedIds],
      );
      const rows = v.parse(v.array(issuedInvoiceRowSchema), rawRows);
      for (const row of rows) {
        if (!isConvertibleLegacyIban(row.iban)) {
          continue;
        }
        const resolved = resolveLegacySellerIban(row);
        const normalizedIban = resolved?.iban ?? null;
        const accountNumber =
          resolved?.accountNumber ?? (row.account_number?.trim() || null);
        const bic = row.bic?.trim().toUpperCase() || null;
        const scheme = normalizedIban !== null ? "iban" : null;
        await connection.query(
          `
            UPDATE public.invoices
            SET
              settlement_account_id = COALESCE(settlement_account_id, $2),
              settlement_scheme = $3,
              settlement_iban = $4,
              settlement_bic = $5,
              settlement_account_number = $6,
              settlement_snapshotted_at = now()
            WHERE id = $1
              AND settlement_snapshotted_at IS NULL
          `,
          [
            row.id,
            row.settlement_account_id,
            scheme,
            normalizedIban,
            bic,
            accountNumber,
          ],
        );
      }
      return {
        end: "commit" as const,
        value: {
          count: locked.length,
          lastId: locked.at(-1)?.id ?? cursor,
        },
      };
    },
  );
  return outcome.isOk() ? outcome.value : abortTransaction(outcome.error);
};

export const ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL = {
  introducedBy: SETTLEMENT_ACCOUNTS_MIGRATION,
  name: "issued-invoice-settlement-snapshot-backfill",
  readCompletion: async (connection) => {
    let lastId = ZERO_UUID;
    for (;;) {
      const rawRows = await connection.query(
        `
          SELECT i.id, sp.iban
          FROM public.invoices i
          LEFT JOIN public.seller_profiles sp
            ON sp.id = i.seller_profile_id
           AND sp.organization_id = i.organization_id
          WHERE i.id > $1::uuid
            AND ${UNBACKFILLED_ISSUED_INVOICES_PREDICATE}
          ORDER BY i.id
          LIMIT $2
        `,
        [lastId, BATCH_SIZE],
      );
      const rows = v.parse(v.array(issuedInvoiceCandidateSchema), rawRows);
      if (rows.length === 0) {
        return { type: "complete" } as const;
      }
      for (const row of rows) {
        if (isConvertibleLegacyIban(row.iban)) {
          return {
            type: "incomplete",
            reason:
              "Pre-cutover issued invoices lack snapshotted settlement coordinates",
          } as const;
        }
      }
      const tail = rows.at(-1);
      if (tail === undefined || rows.length < BATCH_SIZE) {
        return { type: "complete" } as const;
      }
      lastId = tail.id;
    }
  },
  repair: async (connection) => {
    let lastId = ZERO_UUID;
    for (;;) {
      const batch = await repairIssuedInvoiceSettlementBatch(
        connection,
        lastId,
      );
      if (batch.count < BATCH_SIZE) {
        return { type: "complete" } as const;
      }
      lastId = batch.lastId;
    }
  },
} satisfies OnlineRepair;

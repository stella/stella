import { PGlite } from "@electric-sql/pglite";
import { describe, expect, test } from "bun:test";

import type { OnlineMigrationConnection } from "@/api/db/online-migration-connection";

import {
  ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL,
  SELLER_SETTLEMENT_ACCOUNTS_BACKFILL,
} from "./settlement-account-backfill";

const pgliteConnection = (database: PGlite) =>
  ({
    execute: async (query, params = []) => {
      await database.query(query, [...params]);
    },
    query: async (query, params = []) =>
      (await database.query(query, [...params])).rows,
    release: () => {},
  }) satisfies OnlineMigrationConnection;

const seedTables = async (database: PGlite) => {
  await database.exec(`
    CREATE TABLE public.seller_profiles (
      id uuid PRIMARY KEY,
      organization_id varchar(128) NOT NULL,
      default_currency varchar(3) NOT NULL,
      iban varchar(34),
      bic varchar(11),
      account_number varchar(64)
    );
    CREATE TABLE public.settlement_accounts (
      id uuid PRIMARY KEY,
      organization_id varchar(128) NOT NULL,
      seller_profile_id uuid NOT NULL,
      label varchar(128) NOT NULL,
      currency varchar(3) NOT NULL,
      scheme text NOT NULL,
      iban varchar(34),
      bic varchar(11),
      account_number varchar(64),
      is_default boolean NOT NULL DEFAULT false,
      archived_at timestamptz
    );
    CREATE UNIQUE INDEX settlement_accounts_seller_currency_default_uidx
      ON public.settlement_accounts (seller_profile_id, currency)
      WHERE is_default AND archived_at IS NULL;
    CREATE TABLE public.invoices (
      id uuid PRIMARY KEY,
      organization_id varchar(128) NOT NULL,
      seller_profile_id uuid,
      status text NOT NULL,
      finalized_at timestamptz,
      currency varchar(3) NOT NULL,
      settlement_account_id uuid,
      settlement_scheme text,
      settlement_iban varchar(34),
      settlement_bic varchar(11),
      settlement_account_number varchar(64),
      settlement_snapshotted_at timestamptz
    );
  `);
};

describe("settlement account online backfills", () => {
  test("seller backfill converts valid IBANs and terminates cleanly when invalid IBANs exist", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, default_currency, iban, bic, account_number) VALUES
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZK', 'CZ65 0800 0000 1920 0014 5399', 'gibaczpx', '19-2000145399/0800'),
        ('00000000-0000-0000-0000-000000000002', 'org-1', 'EUR', 'NOT-A-VALID-IBAN', NULL, NULL),
        ('00000000-0000-0000-0000-000000000003', 'org-1', 'EUR', 'DE89 3704 0044 0532 0130 00', NULL, NULL);
    `);
    const connection = pgliteConnection(database);

    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("incomplete");

    const outcome =
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection);
    expect(outcome).toEqual({ type: "complete" });
    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");

    const accounts = (
      await database.query<{
        seller_profile_id: string;
        currency: string;
        iban: string;
        bic: string | null;
        is_default: boolean;
      }>(
        "SELECT seller_profile_id, currency, iban, bic, is_default FROM public.settlement_accounts ORDER BY seller_profile_id",
      )
    ).rows;
    expect(accounts).toEqual([
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000001",
        currency: "CZK",
        iban: "CZ6508000000192000145399",
        bic: "GIBACZPX",
        is_default: true,
      },
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000003",
        currency: "EUR",
        iban: "DE89370400440532013000",
        bic: null,
        is_default: true,
      },
    ]);

    // Second run is a no-op and terminates immediately.
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
  });

  test("issued invoice backfill handles invalid/empty seller accounts and never overwrites post-cutover snapshots", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, default_currency, iban, bic, account_number) VALUES
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZK', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800'),
        ('00000000-0000-0000-0000-000000000002', 'org-1', 'EUR', 'INVALID-IBAN', NULL, NULL),
        ('00000000-0000-0000-0000-000000000003', 'org-1', 'CZK', NULL, NULL, NULL);

      INSERT INTO public.invoices (
        id, organization_id, seller_profile_id, status, finalized_at, currency,
        settlement_scheme, settlement_iban, settlement_snapshotted_at
      ) VALUES
        -- Pre-cutover issued invoice with valid seller IBAN -> backfilled
        ('00000000-0000-0000-0001-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'finalized', now(), 'CZK', NULL, NULL, NULL),
        -- Pre-cutover issued invoice with invalid seller IBAN -> skipped without stamping, terminates cleanly
        ('00000000-0000-0000-0001-000000000002', 'org-1', '00000000-0000-0000-0000-000000000002', 'sent', now(), 'EUR', NULL, NULL, NULL),
        -- Pre-cutover issued invoice with empty seller bank details -> stamped with NULL coords, terminates cleanly
        ('00000000-0000-0000-0001-000000000003', 'org-1', '00000000-0000-0000-0000-000000000003', 'paid', now(), 'CZK', NULL, NULL, NULL),
        -- Post-cutover finalized invoice intentionally finalized with NULL coords -> MUST NOT be overwritten
        ('00000000-0000-0000-0001-000000000004', 'org-1', '00000000-0000-0000-0000-000000000001', 'finalized', now(), 'CZK', NULL, NULL, '2026-12-31T00:00:00Z'),
        -- Unissued draft -> MUST NOT be touched
        ('00000000-0000-0000-0001-000000000005', 'org-1', '00000000-0000-0000-0000-000000000001', 'draft', NULL, 'CZK', NULL, NULL, NULL);
    `);
    const connection = pgliteConnection(database);

    expect(
      (
        await ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL.readCompletion(
          connection,
        )
      ).type,
    ).toBe("incomplete");

    expect(
      await ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
    expect(
      (
        await ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL.readCompletion(
          connection,
        )
      ).type,
    ).toBe("complete");

    const rows = (
      await database.query<{
        id: string;
        settlement_scheme: string | null;
        settlement_iban: string | null;
        settlement_snapshotted_at: Date | null;
      }>(
        "SELECT id, settlement_scheme, settlement_iban, settlement_snapshotted_at FROM public.invoices ORDER BY id",
      )
    ).rows;

    // 0001: backfilled from valid seller IBAN
    expect(rows[0]).toMatchObject({
      id: "00000000-0000-0000-0001-000000000001",
      settlement_scheme: "iban",
      settlement_iban: "CZ6508000000192000145399",
    });
    expect(rows[0]?.settlement_snapshotted_at).not.toBeNull();

    // 0002: invalid seller IBAN -> skipped without stamping so refusal stays visible
    expect(rows[1]).toEqual({
      id: "00000000-0000-0000-0001-000000000002",
      settlement_scheme: null,
      settlement_iban: null,
      settlement_snapshotted_at: null,
    });
    // 0003: empty seller bank details -> stamped with NULL coords so it terminates
    expect(rows[2]).toMatchObject({
      id: "00000000-0000-0000-0001-000000000003",
      settlement_scheme: null,
      settlement_iban: null,
    });
    expect(rows[2]?.settlement_snapshotted_at).not.toBeNull();

    // 0004: post-cutover finalized with NULL coords -> preserved untouched
    expect(rows[3]).toEqual({
      id: "00000000-0000-0000-0001-000000000004",
      settlement_scheme: null,
      settlement_iban: null,
      settlement_snapshotted_at: new Date("2026-12-31T00:00:00.000Z"),
    });

    // 0005: draft -> untouched
    expect(rows[4]).toEqual({
      id: "00000000-0000-0000-0001-000000000005",
      settlement_scheme: null,
      settlement_iban: null,
      settlement_snapshotted_at: null,
    });
  });
});

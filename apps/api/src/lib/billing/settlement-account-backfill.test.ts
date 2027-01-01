import { PGlite } from "@electric-sql/pglite";
import { describe, expect, test } from "bun:test";

import type { OnlineMigrationConnection } from "@/api/db/online-migration-connection";
import { assertOnlineBackfillContract } from "@/api/tests/helpers/online-backfill-contract";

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
      country varchar(2),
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
      archived_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT settlement_accounts_archived_default_check
        CHECK (archived_at IS NULL OR NOT is_default)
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
      settlement_snapshotted_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
};

describe("settlement account online backfills", () => {
  test("seller backfill converts valid IBANs and terminates cleanly when invalid IBANs exist", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, default_currency, iban)
      SELECT ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
        'org-1', 'EUR', 'NOT-A-VALID-IBAN'
      FROM generate_series(1, 500) n;

      INSERT INTO public.seller_profiles (id, organization_id, default_currency, iban, bic, account_number) VALUES
        ('00000000-0000-0000-0000-000000001001', 'org-1', 'CZK', 'CZ65 0800 0000 1920 0014 5399', 'gibaczpx', '19-2000145399/0800'),
        ('00000000-0000-0000-0000-000000001002', 'org-1', 'EUR', 'DE89 3704 0044 0532 0130 00', NULL, NULL),
        ('00000000-0000-0000-0000-000000001003', 'org-1', 'CZK', 'CZ6508000000192000145399', NULL, NULL);

      INSERT INTO public.settlement_accounts (
        id, organization_id, seller_profile_id, label, currency, scheme, iban, is_default
      ) VALUES (
        '00000000-0000-0000-0000-000000002001', 'org-1', '00000000-0000-0000-0000-000000001003',
        'Operating reserve', 'EUR', 'iban', 'DE89370400440532013000', true
      );
    `);
    const backfill = SELLER_SETTLEMENT_ACCOUNTS_BACKFILL;
    await assertOnlineBackfillContract({
      backfill,
      repair: backfill.repair,
      maxBatches: 2,
      isBatchStatement: (statement) =>
        /^SELECT\s+sp\.id\b/u.test(statement.trimStart()),
      runStatement: async (statement, params) =>
        await database.query(statement, [...params]),
      readStoredState: async () => ({
        sellers: (
          await database.query(
            "SELECT * FROM public.seller_profiles ORDER BY id",
          )
        ).rows,
        accounts: (
          await database.query(
            "SELECT * FROM public.settlement_accounts ORDER BY id",
          )
        ).rows,
      }),
      readPreservedState: async () =>
        (
          await database.query(`SELECT * FROM public.settlement_accounts
          WHERE id = '00000000-0000-0000-0000-000000002001'`)
        ).rows,
      assertRepaired: async () => {
        expect(
          (
            await database.query(
              "SELECT seller_profile_id, currency, iban, bic, is_default FROM public.settlement_accounts ORDER BY seller_profile_id",
            )
          ).rows,
        ).toEqual([
          {
            seller_profile_id: "00000000-0000-0000-0000-000000001001",
            currency: "CZK",
            iban: "CZ6508000000192000145399",
            bic: "GIBACZPX",
            is_default: true,
          },
          {
            seller_profile_id: "00000000-0000-0000-0000-000000001002",
            currency: "EUR",
            iban: "DE89370400440532013000",
            bic: null,
            is_default: true,
          },
          {
            seller_profile_id: "00000000-0000-0000-0000-000000001003",
            currency: "EUR",
            iban: "DE89370400440532013000",
            bic: null,
            is_default: true,
          },
        ]);
      },
    });
  });

  test("seller backfill creates defaults for every invoice currency including when default_currency already exists, and converts CZ/SK domestic accounts", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, country, default_currency, iban, bic, account_number) VALUES
        -- Seller 1 already has CZK default, also has EUR issued invoice and USD draft
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZ', 'CZK', 'CZ65 0800 0000 1920 0014 5399', 'gibaczpx', '19-2000145399/0800'),
        -- Seller 2 is CZ with domestic account_number only (no IBAN) + EUR draft
        ('00000000-0000-0000-0000-000000000002', 'org-1', 'CZ', 'CZK', NULL, 'kombczpp', '2970297/0100'),
        -- Seller 3 is SK with domestic account_number only (no IBAN)
        ('00000000-0000-0000-0000-000000000003', 'org-1', 'SK', 'EUR', '', NULL, '2918599669/1100'),
        -- Seller 4 is CZ with invalid mod-11 domestic account_number -> skipped cleanly
        ('00000000-0000-0000-0000-000000000004', 'org-1', 'CZ', 'CZK', NULL, NULL, '19-2000145398/0800'),
        -- Seller 5 is DE with domestic-looking account_number only -> not CZ/SK, skipped cleanly
        ('00000000-0000-0000-0000-000000000005', 'org-1', 'DE', 'EUR', NULL, NULL, '2970297/0100');

      INSERT INTO public.settlement_accounts (id, organization_id, seller_profile_id, label, currency, scheme, iban, bic, account_number, is_default, created_at) VALUES
        ('00000000-0000-0000-0002-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'Existing CZK', 'CZK', 'iban', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800', true, '2026-06-10T00:00:00Z');

      INSERT INTO public.invoices (id, organization_id, seller_profile_id, status, finalized_at, currency, created_at) VALUES
        ('00000000-0000-0000-0001-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'finalized', now(), 'EUR', '2026-06-01T00:00:00Z'),
        ('00000000-0000-0000-0001-000000000002', 'org-1', '00000000-0000-0000-0000-000000000001', 'draft', NULL, 'USD', '2026-06-05T00:00:00Z'),
        ('00000000-0000-0000-0001-000000000003', 'org-1', '00000000-0000-0000-0000-000000000002', 'draft', NULL, 'EUR', '2026-06-05T00:00:00Z');
    `);
    const connection = pgliteConnection(database);

    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("incomplete");

    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");

    const accounts = (
      await database.query<{
        seller_profile_id: string;
        currency: string;
        label: string;
        iban: string;
        bic: string | null;
        account_number: string | null;
        is_default: boolean;
      }>(
        "SELECT seller_profile_id, currency, label, iban, bic, account_number, is_default FROM public.settlement_accounts ORDER BY seller_profile_id, currency",
      )
    ).rows;
    expect(accounts).toEqual([
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000001",
        currency: "CZK",
        label: "Existing CZK",
        iban: "CZ6508000000192000145399",
        bic: "GIBACZPX",
        account_number: "19-2000145399/0800",
        is_default: true,
      },
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000001",
        currency: "EUR",
        label: "Operating account",
        iban: "CZ6508000000192000145399",
        bic: "GIBACZPX",
        account_number: "19-2000145399/0800",
        is_default: true,
      },
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000001",
        currency: "USD",
        label: "Operating account",
        iban: "CZ6508000000192000145399",
        bic: "GIBACZPX",
        account_number: "19-2000145399/0800",
        is_default: true,
      },
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000002",
        currency: "CZK",
        label: "Operating account",
        iban: "CZ3301000000000002970297",
        bic: "KOMBCZPP",
        account_number: "2970297/0100",
        is_default: true,
      },
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000002",
        currency: "EUR",
        label: "Operating account",
        iban: "CZ3301000000000002970297",
        bic: "KOMBCZPP",
        account_number: "2970297/0100",
        is_default: true,
      },
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000003",
        currency: "EUR",
        label: "Operating account",
        iban: "SK9611000000002918599669",
        bic: null,
        account_number: "2918599669/1100",
        is_default: true,
      },
    ]);

    // Idempotent second run.
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
  });

  test("seller with CZK default and EUR invoices gets two accounts (CZK and EUR)", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, country, default_currency, iban, bic, account_number) VALUES
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZ', 'CZK', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800');
      INSERT INTO public.invoices (id, organization_id, seller_profile_id, status, finalized_at, currency) VALUES
        ('00000000-0000-0000-0001-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'finalized', now(), 'EUR');
    `);
    const connection = pgliteConnection(database);

    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("incomplete");
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");

    const accounts = (
      await database.query<{
        currency: string;
        iban: string;
        is_default: boolean;
      }>(
        "SELECT currency, iban, is_default FROM public.settlement_accounts ORDER BY currency",
      )
    ).rows;
    expect(accounts).toEqual([
      {
        currency: "CZK",
        iban: "CZ6508000000192000145399",
        is_default: true,
      },
      {
        currency: "EUR",
        iban: "CZ6508000000192000145399",
        is_default: true,
      },
    ]);
  });

  test("an account the user has archived is not created again when the repair runs twice", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, country, default_currency, iban, bic, account_number) VALUES
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZ', 'CZK', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800');
      INSERT INTO public.settlement_accounts (id, organization_id, seller_profile_id, label, currency, scheme, iban, bic, account_number, is_default, archived_at) VALUES
        ('00000000-0000-0000-0002-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'Archived CZK', 'CZK', 'iban', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800', false, '2026-06-01T12:00:00Z');
      INSERT INTO public.invoices (id, organization_id, seller_profile_id, status, finalized_at, currency) VALUES
        ('00000000-0000-0000-0001-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'draft', NULL, 'EUR');
    `);
    const connection = pgliteConnection(database);

    // Once a seller archives any settlement account, neither the archived CZK
    // account nor a new EUR account is created from legacy seller_profiles.iban.
    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");

    const accounts = (
      await database.query<{
        currency: string;
        label: string;
        is_default: boolean;
        archived_at: Date | null;
      }>(
        "SELECT currency, label, is_default, archived_at FROM public.settlement_accounts ORDER BY currency",
      )
    ).rows;
    expect(accounts).toEqual([
      {
        currency: "CZK",
        label: "Archived CZK",
        is_default: false,
        archived_at: new Date("2026-06-01T12:00:00.000Z"),
      },
    ]);
  });

  test("editing or archiving a backfilled account prevents resurrecting stale legacy IBAN on later drafts", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, country, default_currency, iban, bic, account_number) VALUES
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZ', 'CZK', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800'),
        ('00000000-0000-0000-0000-000000000002', 'org-1', 'CZ', 'CZK', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800');
    `);
    const connection = pgliteConnection(database);

    // Initial backfill creates CZK accounts for both sellers.
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });

    // Seller 1 edits their CZK account IBAN from X to Y; Seller 2 archives their CZK account.
    await database.exec(`
      UPDATE public.settlement_accounts
      SET iban = 'CZ3301000000000002970297'
      WHERE seller_profile_id = '00000000-0000-0000-0000-000000000001'
        AND currency = 'CZK';

      UPDATE public.settlement_accounts
      SET is_default = false, archived_at = '2026-06-05T12:00:00Z'
      WHERE seller_profile_id = '00000000-0000-0000-0000-000000000002'
        AND currency = 'CZK';

      INSERT INTO public.invoices (id, organization_id, seller_profile_id, status, finalized_at, currency) VALUES
        ('00000000-0000-0000-0001-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'draft', NULL, 'EUR'),
        ('00000000-0000-0000-0001-000000000002', 'org-1', '00000000-0000-0000-0000-000000000002', 'draft', NULL, 'EUR');
    `);

    // Backfill stays complete and does not resurrect stale IBAN X as an EUR account.
    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");

    const accounts = (
      await database.query<{
        seller_profile_id: string;
        currency: string;
        iban: string;
        is_default: boolean;
        archived_at: Date | null;
      }>(
        "SELECT seller_profile_id, currency, iban, is_default, archived_at FROM public.settlement_accounts ORDER BY seller_profile_id, currency",
      )
    ).rows;
    expect(accounts).toEqual([
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000001",
        currency: "CZK",
        iban: "CZ3301000000000002970297",
        is_default: true,
        archived_at: null,
      },
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000002",
        currency: "CZK",
        iban: "CZ6508000000192000145399",
        is_default: false,
        archived_at: new Date("2026-06-05T12:00:00.000Z"),
      },
    ]);
  });

  test("post-cutover draft in a new currency does not regress readCompletion and BIC-only edit skips stale backfill", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, country, default_currency, iban, bic, account_number) VALUES
        -- Seller 1: normal post-cutover seller (backfilled CZK, then creates EUR draft later)
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZ', 'CZK', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800'),
        -- Seller 2: edited ONLY the BIC on their existing CZK account, with a pre-existing EUR draft
        ('00000000-0000-0000-0000-000000000002', 'org-1', 'CZ', 'CZK', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800');

      INSERT INTO public.settlement_accounts (id, organization_id, seller_profile_id, label, currency, scheme, iban, bic, account_number, is_default, created_at) VALUES
        ('00000000-0000-0000-0002-000000000002', 'org-1', '00000000-0000-0000-0000-000000000002', 'Edited BIC CZK', 'CZK', 'iban', 'CZ6508000000192000145399', 'KOMBCZPP', '19-2000145399/0800', true, '2026-06-10T00:00:00Z');

      INSERT INTO public.invoices (id, organization_id, seller_profile_id, status, finalized_at, currency, created_at) VALUES
        ('00000000-0000-0000-0001-000000000002', 'org-1', '00000000-0000-0000-0000-000000000002', 'draft', NULL, 'EUR', '2026-06-01T00:00:00Z');
    `);
    const connection = pgliteConnection(database);

    // Initial backfill creates Seller 1's CZK account; Seller 2 is skipped due to BIC divergence.
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");

    // Seller 1 creates a new EUR draft AFTER the backfill (created_at > min(sa.created_at)).
    await database.exec(`
      INSERT INTO public.invoices (id, organization_id, seller_profile_id, status, finalized_at, currency, created_at) VALUES
        ('00000000-0000-0000-0001-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'draft', NULL, 'EUR', now() + interval '1 minute');
    `);

    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });

    const accounts = (
      await database.query<{
        seller_profile_id: string;
        currency: string;
        bic: string | null;
      }>(
        "SELECT seller_profile_id, currency, bic FROM public.settlement_accounts ORDER BY seller_profile_id, currency",
      )
    ).rows;
    expect(accounts).toEqual([
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000001",
        currency: "CZK",
        bic: "GIBACZPX",
      },
      {
        seller_profile_id: "00000000-0000-0000-0000-000000000002",
        currency: "CZK",
        bic: "KOMBCZPP",
      },
    ]);
  });

  test("a seller without any bank data gets none and the repair run still terminates cleanly", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, country, default_currency, iban, bic, account_number) VALUES
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZ', 'CZK', NULL, NULL, NULL);
      INSERT INTO public.invoices (id, organization_id, seller_profile_id, status, finalized_at, currency) VALUES
        ('00000000-0000-0000-0001-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'draft', NULL, 'EUR');
    `);
    const connection = pgliteConnection(database);

    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");
    expect(
      await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection),
    ).toEqual({ type: "complete" });
    expect(
      (await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection))
        .type,
    ).toBe("complete");

    const accounts = (
      await database.query<{ id: string }>(
        "SELECT id FROM public.settlement_accounts",
      )
    ).rows;
    expect(accounts).toEqual([]);
  });

  test("issued invoice backfill handles invalid/empty seller accounts and never overwrites post-cutover snapshots", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, default_currency, iban, bic, account_number) VALUES
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZK', 'CZ6508000000192000145399', 'GIBACZPX', '19-2000145399/0800'),
        ('00000000-0000-0000-0000-000000000002', 'org-1', 'EUR', 'INVALID-IBAN', NULL, NULL),
        ('00000000-0000-0000-0000-000000000003', 'org-1', 'CZK', NULL, NULL, NULL);

      INSERT INTO public.invoices (id, organization_id, seller_profile_id, status, finalized_at, currency)
      SELECT ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
        'org-1', '00000000-0000-0000-0000-000000000002', 'sent', now(), 'EUR'
      FROM generate_series(1, 500) n;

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
    const backfill = ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL;
    await assertOnlineBackfillContract({
      backfill,
      repair: backfill.repair,
      maxBatches: 2,
      isBatchStatement: (statement) =>
        statement.trimStart().startsWith("SELECT i.id"),
      runStatement: async (statement, params) =>
        await database.query(statement, [...params]),
      readStoredState: async () =>
        (await database.query("SELECT * FROM public.invoices ORDER BY id"))
          .rows,
      readPreservedState: async () =>
        (
          await database.query(`SELECT * FROM public.invoices
          WHERE seller_profile_id = '00000000-0000-0000-0000-000000000002'
          OR id IN ('00000000-0000-0000-0001-000000000004', '00000000-0000-0000-0001-000000000005')
          ORDER BY id`)
        ).rows,
      assertRepaired: async () => {
        const rows = (
          await database.query<{
            id: string;
            settlement_scheme: string | null;
            settlement_iban: string | null;
            stamped: boolean;
          }>(
            `SELECT id, settlement_scheme, settlement_iban, settlement_snapshotted_at IS NOT NULL AS stamped
              FROM public.invoices
              WHERE id IN ('00000000-0000-0000-0001-000000000001', '00000000-0000-0000-0001-000000000003')
              ORDER BY id`,
          )
        ).rows;
        expect(rows).toEqual([
          {
            id: "00000000-0000-0000-0001-000000000001",
            settlement_scheme: "iban",
            settlement_iban: "CZ6508000000192000145399",
            stamped: true,
          },
          {
            id: "00000000-0000-0000-0001-000000000003",
            settlement_scheme: null,
            settlement_iban: null,
            stamped: true,
          },
        ]);
      },
    });
  });

  test("issued invoices get their account when the invoice backfill runs first", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, default_currency, iban) VALUES
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZK', 'CZ6508000000192000145399');

      INSERT INTO public.invoices (id, organization_id, seller_profile_id, status, finalized_at, currency, created_at) VALUES
        ('00000000-0000-0000-0000-000000000101', 'org-1', '00000000-0000-0000-0000-000000000001', 'finalized', '2026-10-01T00:00:00Z', 'CZK', '2026-10-01T00:00:00Z'),
        ('00000000-0000-0000-0000-000000000102', 'org-1', '00000000-0000-0000-0000-000000000001', 'finalized', '2026-10-02T00:00:00Z', 'EUR', '2026-10-02T00:00:00Z');
    `);
    const connection = pgliteConnection(database);
    for (const backfill of [
      ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL,
      SELLER_SETTLEMENT_ACCOUNTS_BACKFILL,
    ]) {
      expect(await backfill.repair(connection)).toEqual({ type: "complete" });
    }
    for (const backfill of [
      SELLER_SETTLEMENT_ACCOUNTS_BACKFILL,
      ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL,
    ]) {
      expect((await backfill.readCompletion(connection)).type).toBe("complete");
    }
    expect(
      (
        await database.query(`
          SELECT i.currency AS invoice_currency, sa.currency AS account_currency
          FROM public.invoices i
          LEFT JOIN public.settlement_accounts sa ON sa.id = i.settlement_account_id
          ORDER BY i.id
        `)
      ).rows,
    ).toEqual([
      { invoice_currency: "CZK", account_currency: "CZK" },
      { invoice_currency: "EUR", account_currency: "EUR" },
    ]);
  });

  test("issued invoice backfill preserves domestic-only invoices without deriving a new IBAN", async () => {
    await using database = new PGlite();
    await seedTables(database);
    await database.exec(`
      INSERT INTO public.seller_profiles (id, organization_id, country, default_currency, iban, bic, account_number) VALUES
        ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZ', 'CZK', NULL, 'KOMBCZPP', '2970297/0100');
      INSERT INTO public.invoices (
        id, organization_id, seller_profile_id, status, finalized_at, currency
      ) VALUES
        ('00000000-0000-0000-0001-000000000001', 'org-1', '00000000-0000-0000-0000-000000000001', 'finalized', now(), 'CZK');
    `);
    const connection = pgliteConnection(database);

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
        settlement_scheme: string | null;
        settlement_iban: string | null;
        settlement_account_number: string | null;
        settlement_snapshotted_at: Date | null;
      }>(
        "SELECT settlement_scheme, settlement_iban, settlement_account_number, settlement_snapshotted_at FROM public.invoices",
      )
    ).rows;
    expect(rows[0]).toMatchObject({
      settlement_scheme: null,
      settlement_iban: null,
      settlement_account_number: "2970297/0100",
    });
    expect(rows[0]?.settlement_snapshotted_at).not.toBeNull();
  });
});

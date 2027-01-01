/**
 * A repair that needs another one runs after it, whatever keeps the first one
 * back. Drains the two registered settlement repairs, whose order decides what
 * they store: the second copies each seller's account, which the first creates,
 * onto the seller's issued invoices, and never returns to an invoice.
 */
import { PGlite } from "@electric-sql/pglite";
import { SQL } from "bun";
import { describe, expect, test } from "bun:test";

import { defaultConfig } from "@stll/db-load-gate/health";

import {
  ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL,
  SELLER_SETTLEMENT_ACCOUNTS_BACKFILL,
} from "@/api/lib/billing/settlement-account-backfill";

import { readOnlineIndexConfig } from "../env-online-index";
import { indexesOnlyColumns } from "../lib/db/required-migration-index";
import { PG_ERROR } from "../lib/pg-error";
import { createTestPglite } from "../tests/pglite-test-db";
import { readReadyOnlineCatalog } from "../tests/ready-online-catalog";
import { BackfillHeldError } from "./backfill-runtime";
import type {
  OnlineMigrationConnection,
  OnlineRepair,
} from "./online-migration-connection";
import {
  runNextPendingOnlineUnit,
  runOnlineMigrations,
} from "./online-migrations";
import { drainPendingOnlineUnits } from "./pending-online-drain";
import type { PendingOnlineBlockedUnit } from "./pending-online-drain";
import { createPendingOnlineStops } from "./pending-online-stops";

const SELLER = SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.name;
const INVOICE = ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL.name;

const NOW = "2026-10-01T12:00:00.000Z";

const TABLES_SQL = `
  CREATE TABLE database_backfill_states (
    name text PRIMARY KEY, cursor text, batch jsonb NOT NULL,
    updated_at timestamptz DEFAULT now() NOT NULL);
  CREATE TABLE seller_profiles (
    id uuid PRIMARY KEY, organization_id text NOT NULL, country text,
    default_currency text NOT NULL, iban text, bic text, account_number text);
  CREATE TABLE settlement_accounts (
    id uuid PRIMARY KEY, organization_id text NOT NULL,
    seller_profile_id uuid NOT NULL, label text NOT NULL,
    currency text NOT NULL, scheme text NOT NULL, iban text, bic text,
    account_number text, is_default boolean NOT NULL DEFAULT false,
    archived_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE invoices (
    id uuid PRIMARY KEY, organization_id text NOT NULL,
    seller_profile_id uuid, status text NOT NULL, finalized_at timestamptz,
    currency text NOT NULL, settlement_account_id uuid, settlement_scheme text,
    settlement_iban text, settlement_bic text, settlement_account_number text,
    settlement_snapshotted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now());
  INSERT INTO seller_profiles
    (id, organization_id, country, default_currency, iban) VALUES
    ('00000000-0000-0000-0000-000000000001', 'org-1', 'CZ', 'CZK',
     'CZ6508000000192000145399');
  INSERT INTO invoices
    (id, organization_id, seller_profile_id, status, finalized_at, currency)
    VALUES
    ('00000000-0000-0000-0001-000000000001', 'org-1',
     '00000000-0000-0000-0000-000000000001', 'finalized', now(), 'CZK');
`;

/** What keeps the seller repair back, each time it would run. */
type Obstacle =
  | "none"
  | "not_started"
  | "held"
  | "unread"
  | "stopped_every_time"
  | "unreadable";

const databaseError = (code: string, message: string) =>
  new SQL.PostgresError(message, {
    code: "ERR_POSTGRES_SERVER_ERROR",
    errno: code,
    detail: "",
    hint: "",
    severity: "ERROR",
  });

/** The two repairs over one database, the seller repair behind `obstacle`. */
const settlement = async (obstacle: Obstacle) => {
  const database = new PGlite();
  await database.exec(TABLES_SQL);
  const reserve = async (): Promise<OnlineMigrationConnection> =>
    await Promise.resolve({
      execute: async (statement, parameters = []) => {
        await database.query(statement, [...parameters]);
      },
      query: async (statement, parameters = []) =>
        readReadyOnlineCatalog(
          statement,
          parameters,
          "99999999999999_later_release",
        ) ?? (await database.query(statement, [...parameters])).rows,
      release: () => {},
    });
  /** The repairs that really ran, in order. */
  const order: string[] = [];
  /** Obstacles met; all but the lasting ones are met once. */
  let met = 0;
  const isMet = (kind: Obstacle, lasting = false) => {
    if (obstacle !== kind || (met > 0 && !lasting)) {
      return false;
    }
    met += 1;
    return true;
  };
  const seller = {
    ...SELLER_SETTLEMENT_ACCOUNTS_BACKFILL,
    readCompletion: async (connection) => {
      if (isMet("unread")) {
        throw databaseError(
          PG_ERROR.QUERY_CANCELED,
          "canceling statement due to statement timeout",
        );
      }
      if (isMet("unreadable", true)) {
        throw databaseError(PG_ERROR.LOCK_NOT_AVAILABLE, "fixture lock wait");
      }
      const completion =
        await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.readCompletion(connection);
      // The repair keeps no checkpoint of its own to be held at.
      return completion.type === "incomplete" && obstacle === "held" && met > 0
        ? {
            type: "pending",
            reason: completion.reason,
            cursor: null,
            holdUntil: null,
            heldSince: null,
          }
        : completion;
    },
    repair: async (connection) => {
      if (isMet("held")) {
        throw new BackfillHeldError({
          message: "Backfill fixture deferred (held)",
          holdUntil: null,
          heldSince: null,
          heldBy: [],
        });
      }
      const isNotStarted = isMet("not_started");
      if (isNotStarted || isMet("stopped_every_time", true)) {
        return {
          type: "deferred",
          step: "gate",
          attempt: isNotStarted ? "not_started" : "stopped",
          retryAfterMs: 60_000,
        };
      }
      order.push(SELLER);
      return await SELLER_SETTLEMENT_ACCOUNTS_BACKFILL.repair(connection);
    },
  } satisfies OnlineRepair;
  const invoice = {
    ...ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL,
    repair: async (connection) => {
      order.push(INVOICE);
      return await ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL.repair(
        connection,
      );
    },
  } satisfies OnlineRepair;
  const options = {
    repairs: [seller, invoice],
    indexGate: {
      // Holds the one read past its budget, which makes the repair unread.
      ebs: {
        type: "reader",
        read: async () =>
          await Promise.resolve({
            indicator: "ebs_balance",
            kind: "unknown",
            value: null,
            threshold: 70,
            observedAt: null,
            reason: "Injected unavailable metric",
          } as const),
      },
      clock: () => Date.parse(NOW),
      log: () => undefined,
      config: {
        ...readOnlineIndexConfig({}),
        health: { ...defaultConfig, busyWindows: [] },
      },
    },
    reserveObserver: reserve,
    timing: { clock: () => 0, emit: () => {} },
    log: () => {},
  } as const;
  const drain = async () => {
    let clock = 0;
    const named: PendingOnlineBlockedUnit[] = [];
    await drainPendingOnlineUnits({
      runUnit: async (skip) =>
        await runNextPendingOnlineUnit({ reserve }, { ...options, skip }),
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
        await Promise.resolve();
      },
      busyWindows: [],
      stops: createPendingOnlineStops({ pool: { reserve } }),
      onSetAside: (unit) => {
        named.push(unit);
      },
      ownerStopped: async () => await Promise.resolve(undefined),
      emit: () => undefined,
    });
    return named.map(({ step, outcome }) => ({
      name: step.name,
      type: outcome.type,
      needs: outcome.type === "waits_for_unit" ? outcome.needs : undefined,
    }));
  };
  return {
    order,
    met: () => met,
    drain,
    migrate: async () => await runOnlineMigrations({ reserve }, options),
    /** What the invoice stores of its seller's account. */
    stored: async () =>
      (
        await database.query(`
          SELECT i.settlement_snapshotted_at IS NOT NULL AS snapshotted,
                 i.settlement_iban AS iban,
                 a.iban AS "accountIban", a.currency AS "accountCurrency"
            FROM invoices i
            LEFT JOIN settlement_accounts a ON a.id = i.settlement_account_id`)
      ).rows,
    [Symbol.asyncDispose]: async () => await database.close(),
  };
};

const WITH_ACCOUNT = [
  {
    snapshotted: true,
    iban: "CZ6508000000192000145399",
    accountIban: "CZ6508000000192000145399",
    accountCurrency: "CZK",
  },
];
const UNTOUCHED = [
  {
    snapshotted: false,
    iban: null,
    accountIban: null,
    accountCurrency: null,
  },
];

describe("a repair that needs another one", () => {
  for (const obstacle of ["none", "not_started", "held", "unread"] as const) {
    test(`runs after it in a drain, when that one is first ${obstacle}`, async () => {
      await using repairs = await settlement(obstacle);
      expect(await repairs.drain()).toEqual([]);
      expect(repairs.met()).toBe(obstacle === "none" ? 0 : 1);
      expect(repairs.order).toEqual([SELLER, INVOICE]);
      expect(await repairs.stored()).toEqual(WITH_ACCOUNT);
    });
  }

  for (const { obstacle, type } of [
    { obstacle: "stopped_every_time", type: "starts_spent" },
    { obstacle: "unreadable", type: "unread" },
  ] as const) {
    test(`is not started and is named when that one is set aside, ${obstacle}`, async () => {
      await using repairs = await settlement(obstacle);
      expect(await repairs.drain()).toEqual([
        { name: SELLER, type, needs: undefined },
        { name: INVOICE, type: "waits_for_unit", needs: `repair:${SELLER}` },
      ]);
      expect(repairs.order).toEqual([]);
      expect(await repairs.stored()).toEqual(UNTOUCHED);
    });
  }

  test("is left to the next migrate run when that one is held in this one", async () => {
    await using repairs = await settlement("held");
    expect(await repairs.migrate()).toMatchObject({
      type: "deferred",
      step: INVOICE,
      attempt: "not_started",
    });
    expect(repairs.order).toEqual([]);
    expect(await repairs.stored()).toEqual(UNTOUCHED);
    expect(await repairs.migrate()).toEqual({ type: "complete" });
    expect(repairs.order).toEqual([SELLER, INVOICE]);
    expect(await repairs.stored()).toEqual(WITH_ACCOUNT);
  });
});

test("an index has only columns for keys exactly when Postgres stores no expression for it", async () => {
  const database = await createTestPglite();
  try {
    const { rows } = await database.query<{
      name: string;
      definition: string;
      hasExpression: boolean;
    }>(`
      SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS definition,
             i.indexprs IS NOT NULL AS "hasExpression"
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relnamespace = 'public'::regnamespace`);
    const withExpression = rows.filter(({ hasExpression }) => hasExpression);
    expect(withExpression.length).toBeGreaterThan(0);
    expect(rows.length).toBeGreaterThan(withExpression.length);
    expect(
      rows.filter(
        ({ definition, hasExpression }) =>
          indexesOnlyColumns(
            definition.slice(definition.indexOf(" ON ") + 1),
          ) === hasExpression,
      ),
    ).toEqual([]);
  } finally {
    await database.close();
  }
});

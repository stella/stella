/**
 * A repair that needs another one runs after it, whatever keeps the first one
 * back. Drains the two registered settlement repairs, whose order decides what
 * they store: the second copies each seller's account, which the first creates,
 * onto the seller's issued invoices, and never returns to an invoice.
 */
import { PGlite } from "@electric-sql/pglite";
import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { defaultConfig } from "@stll/db-load-gate/health";
import { assertProperty } from "@stll/property-testing";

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
import { OnlineConstraintViolatedError } from "./online-ddl";
import type {
  OnlineMigrationConnection,
  OnlineMigrationPool,
  OnlineRepair,
  OnlineRepairCompletion,
  OnlineRepairNeeds,
} from "./online-migration-connection";
import { ONLINE_LIFECYCLE } from "./online-migration-entry";
import {
  ONLINE_MIGRATION_REPAIRS,
  pendingOnlineUnitKey,
  runNextPendingOnlineUnit,
  runOnlineMigrations,
} from "./online-migrations";
import type { OnlineRepairLogRecord } from "./online-migrations";
import { ONLINE_SCOPE, onlineStepLifecycle } from "./online-step-lifecycle";
import { drainPendingOnlineUnits } from "./pending-online-drain";
import type { PendingOnlineBlockedUnit } from "./pending-online-drain";
import { createPendingOnlineStops } from "./pending-online-stops";
import type { PendingOnlineStops } from "./pending-online-stops";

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
  const independentName = "independent-trailing-repair";
  let independentDone = false;
  const independent = {
    introducedBy: ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL.introducedBy,
    name: independentName,
    needsIndexes: [],
    needsRepairs: { none: "Fixture independent repair after the pair." },
    readCompletion: async () =>
      await Promise.resolve(
        independentDone
          ? ({ type: "complete" } as const)
          : ({ type: "incomplete", reason: "fixture independent" } as const),
      ),
    repair: async () => {
      order.push(independentName);
      independentDone = true;
      return await Promise.resolve({ type: "complete" } as const);
    },
  } satisfies OnlineRepair;
  const loggedPending: { repair: string; reason: string }[] = [];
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
    log: (record: OnlineRepairLogRecord) => {
      if (record.event === "online_repair_pending") {
        loggedPending.push({
          repair: record.repair,
          reason: record.completion.reason,
        });
      }
    },
  } as const;
  const drain = async () => {
    let clock = 0;
    const named: PendingOnlineBlockedUnit[] = [];
    await drainPendingOnlineUnits({
      runUnit: async (skip, proven) =>
        await runNextPendingOnlineUnit(
          { reserve },
          { ...options, skip, proven },
        ),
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
    independentName,
    loggedPending,
    met: () => met,
    drain,
    migrate: async ({ withIndependent = false } = {}) =>
      await runOnlineMigrations(
        { reserve },
        withIndependent
          ? { ...options, repairs: [seller, invoice, independent] }
          : options,
      ),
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

  test("logs pending and lets independent repairs run in migrate when its need is held", async () => {
    await using repairs = await settlement("held");
    expect(await repairs.migrate({ withIndependent: true })).toEqual({
      type: "complete",
    });
    expect(repairs.order).toEqual([repairs.independentName]);
    expect(repairs.loggedPending).toEqual([
      { repair: SELLER, reason: expect.any(String) },
      { repair: INVOICE, reason: expect.stringContaining(SELLER) },
    ]);
    expect(await repairs.stored()).toEqual(UNTOUCHED);
    expect(await repairs.migrate({ withIndependent: true })).toEqual({
      type: "complete",
    });
    expect(repairs.order).toEqual([repairs.independentName, SELLER, INVOICE]);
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

describe("repair dependency graphs", () => {
  const MAX_GRAPH_NODES = 6;
  const MAX_DRAIN_CALLS = 500;
  const pendingPool = ONLINE_MIGRATION_REPAIRS.filter(
    ({ name }) =>
      onlineStepLifecycle("repair", name) === ONLINE_LIFECYCLE.pending,
  ).slice(0, MAX_GRAPH_NODES);
  const finalizedPool = ONLINE_MIGRATION_REPAIRS.filter(
    ({ name }) =>
      onlineStepLifecycle("repair", name) === ONLINE_LIFECYCLE.finalized,
  ).slice(0, MAX_GRAPH_NODES);
  if (
    pendingPool.length < MAX_GRAPH_NODES ||
    finalizedPool.length < MAX_GRAPH_NODES
  ) {
    throw new TypeError("Expected enough pending and finalized repairs");
  }

  type NodeState =
    | "complete"
    | "incomplete"
    | "held"
    | "unread"
    | "failed"
    | "blocked"
    | "starts_spent"
    | "unreadable"
    | "owner_stopped";

  type NodeSpec = {
    lifecycle: "pending" | "finalized";
    state: NodeState;
    /** Edges to earlier nodes (`j < index`). */
    edges: readonly boolean[];
  };

  type BuiltNode = {
    name: string;
    lifecycle: "pending" | "finalized";
    state: NodeState;
    needs: readonly string[];
  };

  const STOPPED_SIGNAL = {
    indicator: "population_backlog",
    kind: "stop",
    value: 8193,
    threshold: 8192,
    observedAt: NOW,
    reason: "Fixture stopped owner",
  } as const;

  const OWNER_STOPPED = {
    type: "owner_stopped",
    reason: "Fixture signal owner is stopped",
    indicator: "population_backlog",
    value: 8193,
    threshold: 8192,
    schedulerJob: "fixture.owner",
  } as const;

  const readyPool = (): OnlineMigrationPool => ({
    reserve: async () =>
      await Promise.resolve({
        execute: async () => {
          await Promise.resolve();
        },
        query: async (statement, parameters = []) => {
          if (statement.includes("pg_try_advisory_lock")) {
            return [{ acquired: true }];
          }
          if (statement.includes("current_setting")) {
            return [{ timeout: "0" }];
          }
          return (
            readReadyOnlineCatalog(
              statement,
              parameters,
              "99999999999999_later_release",
            ) ?? []
          );
        },
        release: () => {},
      }),
  });

  const memoryStops = (): PendingOnlineStops => {
    const counts = new Map<string, number>();
    return {
      counted: async () => await Promise.resolve([...counts.keys()]),
      record: async (unit) => {
        const key = pendingOnlineUnitKey(unit);
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return await Promise.resolve(count);
      },
      clear: async (key) => {
        counts.delete(key);
        await Promise.resolve();
      },
    };
  };

  const buildNodes = (specs: readonly NodeSpec[]): BuiltNode[] => {
    const nodes: BuiltNode[] = [];
    for (const [index, spec] of specs.entries()) {
      const base =
        spec.lifecycle === "pending"
          ? pendingPool[index]
          : finalizedPool[index];
      if (base === undefined) {
        throw new TypeError("Fixture pool exhausted");
      }
      const needs = nodes
        .filter(
          (earlier, earlierIndex) =>
            spec.edges[earlierIndex] === true &&
            (spec.lifecycle === "pending" || earlier.lifecycle === "finalized"),
        )
        .map(({ name }) => name);
      nodes.push({
        name: base.name,
        lifecycle: spec.lifecycle,
        state: spec.state,
        needs,
      });
    }
    return nodes;
  };

  const ancestorsOf = (nodes: readonly BuiltNode[], name: string) => {
    const byName = new Map(nodes.map((node) => [node.name, node]));
    const visited = new Set<string>();
    const queue = [...(byName.get(name)?.needs ?? [])];
    for (const next of queue) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(...(byName.get(next)?.needs ?? []));
      }
    }
    return visited;
  };

  const instantiateGraph = (nodes: readonly BuiltNode[]) => {
    const completed = new Set(
      nodes.filter(({ state }) => state === "complete").map(({ name }) => name),
    );
    const ranOrder: string[] = [];
    const orderViolations: string[] = [];
    const completeRan: string[] = [];
    const baseByName = new Map(
      [...pendingPool, ...finalizedPool].map((repair) => [repair.name, repair]),
    );
    const repairs: OnlineRepair[] = nodes.map(({ name, state, needs }) => {
      const base = baseByName.get(name);
      if (base === undefined) {
        throw new TypeError(`Unknown fixture repair ${name}`);
      }
      let unreadMet = 0;
      let heldMet = 0;
      const checkOrder = () => {
        if (state === "complete") {
          completeRan.push(name);
        }
        const unmet = needs.filter((need) => !completed.has(need));
        if (unmet.length > 0) {
          orderViolations.push(`${name} ran before ${unmet.join(", ")}`);
        }
      };
      const [firstNeed, ...restNeeds] = needs;
      const needsRepairs: OnlineRepairNeeds | undefined =
        firstNeed === undefined ? undefined : [firstNeed, ...restNeeds];
      return {
        introducedBy: base.introducedBy,
        name: base.name,
        needsIndexes: [],
        ...(needsRepairs === undefined ? {} : { needsRepairs }),
        readCompletion: async (): Promise<OnlineRepairCompletion> => {
          if (completed.has(name)) {
            return await Promise.resolve({ type: "complete" });
          }
          if (state === "unreadable") {
            throw databaseError(
              PG_ERROR.LOCK_NOT_AVAILABLE,
              `fixture unreadable ${name}`,
            );
          }
          if (state === "unread" && unreadMet === 0) {
            unreadMet += 1;
            throw databaseError(
              PG_ERROR.QUERY_CANCELED,
              "canceling statement due to statement timeout",
            );
          }
          if ((state === "held" || state === "owner_stopped") && heldMet > 0) {
            return await Promise.resolve({
              type: "pending",
              reason: `fixture held ${name}`,
              cursor: null,
              holdUntil: null,
              heldSince: null,
            });
          }
          return await Promise.resolve({
            type: "incomplete",
            reason: `fixture incomplete ${name}`,
          });
        },
        repair: async () => {
          checkOrder();
          ranOrder.push(name);
          switch (state) {
            case "complete":
            case "incomplete":
            case "unread":
              completed.add(name);
              return await Promise.resolve({ type: "complete" } as const);
            case "held":
              if (heldMet === 0) {
                heldMet += 1;
                throw new BackfillHeldError({
                  message: `fixture held ${name}`,
                  holdUntil: null,
                  heldSince: null,
                  heldBy: [],
                });
              }
              completed.add(name);
              return await Promise.resolve({ type: "complete" } as const);
            case "owner_stopped":
              heldMet += 1;
              throw new BackfillHeldError({
                message: `fixture owner stopped ${name}`,
                holdUntil: null,
                heldSince: null,
                heldBy: [STOPPED_SIGNAL],
              });
            case "starts_spent":
              return await Promise.resolve({
                type: "deferred",
                step: name,
                attempt: "stopped",
                retryAfterMs: 60_000,
              } as const);
            case "blocked":
              throw new OnlineConstraintViolatedError({
                message: `fixture blocked ${name}`,
                tableName: "fixture",
                constraintName: name,
                blockingKey: null,
                cause: undefined,
              });
            case "failed":
              throw new Error(`fixture failure:${name}`);
            case "unreadable":
              throw new Error(`unreadable should not run:${name}`);
            default:
              state satisfies never;
              throw new Error("Unexpected state");
          }
        },
      } satisfies OnlineRepair;
    });

    const pool = readyPool();
    const indexGate = {
      ebs: {
        type: "reader" as const,
        read: async () =>
          await Promise.resolve({
            indicator: "ebs_balance" as const,
            kind: "unknown" as const,
            value: null,
            threshold: 70,
            observedAt: null,
            reason: "Injected unavailable metric",
          }),
      },
      clock: () => Date.parse(NOW),
      log: () => undefined,
      config: {
        ...readOnlineIndexConfig({}),
        health: { ...defaultConfig, busyWindows: [] },
      },
    };
    return {
      pool,
      repairs,
      indexGate,
      completed,
      ranOrder,
      orderViolations,
      completeRan,
    };
  };

  const nodeStateArb = fc.constantFrom<NodeState>(
    "complete",
    "incomplete",
    "held",
    "unread",
    "failed",
    "blocked",
    "starts_spent",
    "unreadable",
    "owner_stopped",
  );

  const graphArb = fc
    .array(
      fc.record({
        lifecycle: fc.constantFrom<"pending" | "finalized">(
          "pending",
          "finalized",
        ),
        state: nodeStateArb,
        edges: fc.array(fc.boolean(), {
          minLength: MAX_GRAPH_NODES,
          maxLength: MAX_GRAPH_NODES,
        }),
      }),
      { minLength: 1, maxLength: MAX_GRAPH_NODES },
    )
    .map(buildNodes);

  const runDrainGraph = async (nodes: readonly BuiltNode[]) => {
    const run = instantiateGraph(nodes);
    let clock = 0;
    let calls = 0;
    const { blocked } = await drainPendingOnlineUnits({
      runUnit: async (skip, proven) => {
        calls += 1;
        if (calls > MAX_DRAIN_CALLS) {
          throw new Error(`Drain exceeded ${MAX_DRAIN_CALLS} calls (loop)`);
        }
        return await runNextPendingOnlineUnit(run.pool, {
          repairs: run.repairs,
          indexGate: run.indexGate,
          reserveObserver: async () => await run.pool.reserve(),
          timing: { clock: () => 0, emit: () => {} },
          log: () => {},
          skip,
          proven,
        });
      },
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
        await Promise.resolve();
      },
      busyWindows: [],
      stops: memoryStops(),
      onSetAside: () => {},
      ownerStopped: async (held) =>
        await Promise.resolve(
          held.heldBy?.some(
            ({ indicator }) => indicator === STOPPED_SIGNAL.indicator,
          ) === true
            ? OWNER_STOPPED
            : undefined,
        ),
      emit: () => {},
    });
    return { run, blocked, calls };
  };

  test("drains a repair that names two earlier repairs, then an independent one", async () => {
    const [a, b, c, d] = pendingPool.map(({ name }) => name);
    if (!a || !b || !c || !d) {
      throw new TypeError("Expected four pending repairs");
    }
    const { run, blocked, calls } = await runDrainGraph([
      { name: a, lifecycle: "pending", state: "incomplete", needs: [] },
      { name: b, lifecycle: "pending", state: "incomplete", needs: [] },
      { name: c, lifecycle: "pending", state: "incomplete", needs: [a, b] },
      { name: d, lifecycle: "pending", state: "incomplete", needs: [] },
    ]);
    expect(blocked).toEqual([]);
    expect(run.orderViolations).toEqual([]);
    expect(run.ranOrder).toEqual([a, b, c, d]);
    expect(calls).toBeLessThan(10);
  });

  test("drains a repair that names three earlier repairs when one is held once", async () => {
    const [a, b, c, d, e] = pendingPool.map(({ name }) => name);
    if (!a || !b || !c || !d || !e) {
      throw new TypeError("Expected five pending repairs");
    }
    const { run, blocked } = await runDrainGraph([
      { name: a, lifecycle: "pending", state: "complete", needs: [] },
      { name: b, lifecycle: "pending", state: "held", needs: [] },
      { name: c, lifecycle: "pending", state: "incomplete", needs: [] },
      { name: d, lifecycle: "pending", state: "incomplete", needs: [a, b, c] },
      { name: e, lifecycle: "pending", state: "incomplete", needs: [] },
    ]);
    expect(blocked).toEqual([]);
    expect(run.orderViolations).toEqual([]);
    expect(run.completeRan).toEqual([]);
    // Independent `e` runs while `b` is held; `d` runs only once `b` finishes.
    expect(run.ranOrder).toEqual([b, c, e, b, d]);
  });

  test("drains a chain of repairs in order, whether the head is held once or set aside", async () => {
    const [a, b, c, d] = pendingPool.map(({ name }) => name);
    if (!a || !b || !c || !d) {
      throw new TypeError("Expected four pending repairs");
    }
    const heldChain = await runDrainGraph([
      { name: a, lifecycle: "pending", state: "held", needs: [] },
      { name: b, lifecycle: "pending", state: "incomplete", needs: [a] },
      { name: c, lifecycle: "pending", state: "incomplete", needs: [b] },
      { name: d, lifecycle: "pending", state: "incomplete", needs: [] },
    ]);
    expect(heldChain.blocked).toEqual([]);
    expect(heldChain.run.orderViolations).toEqual([]);
    expect(heldChain.run.ranOrder).toEqual([a, d, a, b, c]);

    const blockedChain = await runDrainGraph([
      { name: a, lifecycle: "pending", state: "blocked", needs: [] },
      { name: b, lifecycle: "pending", state: "incomplete", needs: [a] },
      { name: c, lifecycle: "pending", state: "incomplete", needs: [b] },
      { name: d, lifecycle: "pending", state: "incomplete", needs: [] },
    ]);
    expect(blockedChain.run.orderViolations).toEqual([]);
    expect(blockedChain.run.ranOrder).toEqual([a, d]);
    expect(
      blockedChain.blocked.map(({ step, outcome }) => ({
        name: step.name,
        type: outcome.type,
        needs: outcome.type === "waits_for_unit" ? outcome.needs : undefined,
      })),
    ).toEqual([
      { name: a, type: "blocked", needs: undefined },
      { name: b, type: "waits_for_unit", needs: `repair:${a}` },
      { name: c, type: "waits_for_unit", needs: `repair:${b}` },
    ]);
  });

  test("a drain waits for an unfinished finalized repair that a pending repair names", async () => {
    const [finalized] = finalizedPool.map(({ name }) => name);
    const [dependent, independent] = pendingPool.map(({ name }) => name);
    if (!finalized || !dependent || !independent) {
      throw new TypeError("Expected one finalized and two pending repairs");
    }

    // 1. `migrate --online=finalized` leaves the finalized repair held; the
    //    drain then completes it before running the pending one that needs it.
    const nodes: BuiltNode[] = [
      { name: finalized, lifecycle: "finalized", state: "held", needs: [] },
      {
        name: dependent,
        lifecycle: "pending",
        state: "incomplete",
        needs: [finalized],
      },
      {
        name: independent,
        lifecycle: "pending",
        state: "incomplete",
        needs: [],
      },
    ];
    const run = instantiateGraph(nodes);
    expect(
      await runOnlineMigrations(run.pool, {
        scope: ONLINE_SCOPE.finalized,
        repairs: run.repairs,
        indexGate: run.indexGate,
        reserveObserver: async () => await run.pool.reserve(),
        timing: { clock: () => 0, emit: () => {} },
        log: () => {},
      }),
    ).toEqual({ type: "complete" });
    expect(run.ranOrder).toEqual([finalized]);
    expect(run.completed.has(finalized)).toBe(false);

    let clock = 0;
    const drained = await drainPendingOnlineUnits({
      runUnit: async (skip, proven) =>
        await runNextPendingOnlineUnit(run.pool, {
          repairs: run.repairs,
          indexGate: run.indexGate,
          reserveObserver: async () => await run.pool.reserve(),
          timing: { clock: () => 0, emit: () => {} },
          log: () => {},
          skip,
          proven,
        }),
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
        await Promise.resolve();
      },
      busyWindows: [],
      stops: memoryStops(),
      onSetAside: () => {},
      ownerStopped: async () => await Promise.resolve(undefined),
      emit: () => {},
    });
    expect(drained.blocked).toEqual([]);
    expect(run.orderViolations).toEqual([]);
    expect(run.ranOrder).toEqual([
      finalized,
      finalized,
      dependent,
      independent,
    ]);

    // 2. When the finalized repair is blocked, the pending one never runs and
    //    is set aside naming it while independent pending repairs finish.
    const blockedFinalized = await runDrainGraph([
      { name: finalized, lifecycle: "finalized", state: "blocked", needs: [] },
      {
        name: dependent,
        lifecycle: "pending",
        state: "incomplete",
        needs: [finalized],
      },
      {
        name: independent,
        lifecycle: "pending",
        state: "incomplete",
        needs: [],
      },
    ]);
    expect(blockedFinalized.run.orderViolations).toEqual([]);
    expect(blockedFinalized.run.ranOrder).toEqual([finalized, independent]);
    expect(
      blockedFinalized.blocked.map(({ step, outcome }) => ({
        name: step.name,
        type: outcome.type,
        needs: outcome.type === "waits_for_unit" ? outcome.needs : undefined,
      })),
    ).toEqual([
      { name: finalized, type: "blocked", needs: undefined },
      {
        name: dependent,
        type: "waits_for_unit",
        needs: `repair:${finalized}`,
      },
    ]);

    // 3. When the finalized repair is already complete, it is never walked.
    const completeFinalized = await runDrainGraph([
      { name: finalized, lifecycle: "finalized", state: "complete", needs: [] },
      {
        name: dependent,
        lifecycle: "pending",
        state: "incomplete",
        needs: [finalized],
      },
    ]);
    expect(completeFinalized.blocked).toEqual([]);
    expect(completeFinalized.run.completeRan).toEqual([]);
    expect(completeFinalized.run.ranOrder).toEqual([dependent]);
  });

  test("drain and migrate always end, respect dependencies, and account for every repair", async () => {
    await assertProperty(
      "drain and migrate always end over acyclic repair graphs without running a repair before its needs are complete",
      fc.property(graphArb, async (nodes) => {
        const byName = new Map(nodes.map((node) => [node.name, node]));

        // 1. Migrate (`scope: "all"`).
        {
          const run = instantiateGraph(nodes);
          const loggedPending = new Map<string, string>();
          let outcome:
            Awaited<ReturnType<typeof runOnlineMigrations>> | undefined;
          let thrown: unknown;
          try {
            outcome = await runOnlineMigrations(run.pool, {
              repairs: run.repairs,
              indexGate: run.indexGate,
              reserveObserver: async () => await run.pool.reserve(),
              timing: { clock: () => 0, emit: () => {} },
              log: (record: OnlineRepairLogRecord) => {
                if (record.event === "online_repair_pending") {
                  loggedPending.set(record.repair, record.completion.reason);
                }
              },
            });
          } catch (error) {
            thrown = error;
          }
          expect(run.orderViolations).toEqual([]);
          expect(run.completeRan).toEqual([]);

          const stoppedAtName =
            outcome?.type === "deferred" ? outcome.step : undefined;
          if (outcome?.type === "deferred") {
            const deferredNode = byName.get(outcome.step);
            expect(deferredNode).toBeDefined();
            // A held need must never defer the migrate run.
            if (deferredNode !== undefined) {
              expect(["unread", "starts_spent"]).toContain(deferredNode.state);
            }
          } else if (thrown === undefined) {
            expect(outcome).toEqual({ type: "complete" });
          }

          for (const node of nodes) {
            if (node.name === stoppedAtName) {
              break;
            }
            if (
              thrown !== undefined &&
              !run.completed.has(node.name) &&
              !loggedPending.has(node.name)
            ) {
              expect(["failed", "blocked", "unreadable"]).toContain(node.state);
              break;
            }
            const isComplete = run.completed.has(node.name);
            const pendingReason = loggedPending.get(node.name);
            expect(isComplete !== (pendingReason !== undefined)).toBe(true);
            if (pendingReason !== undefined) {
              if (!run.ranOrder.includes(node.name)) {
                const heldNeed = node.needs.find(
                  (need) => loggedPending.has(need) && !run.completed.has(need),
                );
                expect(heldNeed).toBeDefined();
                expect(pendingReason).toContain(heldNeed ?? "");
              } else {
                expect(["held", "owner_stopped"]).toContain(node.state);
              }
            }
          }
        }

        // 2. Drain (`drainPendingOnlineUnits` + `runNextPendingOnlineUnit`).
        {
          const run = instantiateGraph(nodes);
          let clock = 0;
          let calls = 0;
          let blocked: readonly PendingOnlineBlockedUnit[] = [];
          let thrown: unknown;
          try {
            const result = await drainPendingOnlineUnits({
              runUnit: async (skip, proven) => {
                calls += 1;
                if (calls > MAX_DRAIN_CALLS) {
                  throw new Error(
                    `Drain exceeded ${MAX_DRAIN_CALLS} calls (loop)`,
                  );
                }
                return await runNextPendingOnlineUnit(run.pool, {
                  repairs: run.repairs,
                  indexGate: run.indexGate,
                  reserveObserver: async () => await run.pool.reserve(),
                  timing: { clock: () => 0, emit: () => {} },
                  log: () => {},
                  skip,
                  proven,
                });
              },
              now: () => clock,
              sleep: async (milliseconds) => {
                clock += milliseconds;
                await Promise.resolve();
              },
              busyWindows: [],
              stops: memoryStops(),
              onSetAside: () => {},
              ownerStopped: async (held) =>
                await Promise.resolve(
                  held.heldBy?.some(
                    ({ indicator }) => indicator === STOPPED_SIGNAL.indicator,
                  ) === true
                    ? OWNER_STOPPED
                    : undefined,
                ),
              emit: () => {},
            });
            blocked = result.blocked;
          } catch (error) {
            thrown = error;
          }
          expect(run.orderViolations).toEqual([]);
          expect(run.completeRan).toEqual([]);

          if (thrown !== undefined) {
            const message = thrown instanceof Error ? thrown.message : "";
            expect(message).toContain("fixture failure:");
            const failedName = message.split("fixture failure:")[1];
            const failedNode = byName.get(failedName ?? "");
            expect(failedNode?.state).toBe("failed");
            for (const need of failedNode?.needs ?? []) {
              expect(run.completed.has(need)).toBe(true);
            }
          } else {
            const blockedMap = new Map(
              blocked.map((unit) => [unit.step.name, unit.outcome]),
            );
            expect(blockedMap.size).toBe(blocked.length);
            for (const node of nodes) {
              if (node.lifecycle !== "pending") {
                continue;
              }
              const isComplete = run.completed.has(node.name);
              const blockedOutcome = blockedMap.get(node.name);
              expect(isComplete !== (blockedOutcome !== undefined)).toBe(true);
              if (blockedOutcome?.type === "waits_for_unit") {
                expect(run.ranOrder).not.toContain(node.name);
                const waitedName = blockedOutcome.needs.replace(
                  /^repair:/u,
                  "",
                );
                expect(ancestorsOf(nodes, node.name).has(waitedName)).toBe(
                  true,
                );
                expect(run.completed.has(waitedName)).toBe(false);
                expect(blockedMap.has(waitedName)).toBe(true);
              }
            }
          }
        }
      }),
      { numRuns: 150 },
    );
  });
});

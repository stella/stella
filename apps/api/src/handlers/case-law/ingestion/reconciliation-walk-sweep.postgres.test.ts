/**
 * The expiry sweep against a second session, on two real connections. Under
 * read committed the sweep's query reads a walk at its snapshot and locks
 * only the walk's source, so a walk another session marks or resumes in
 * between reaches the sweep's delete as it no longer is. Each schedule holds
 * the query between its snapshot and its lock until the other session has
 * committed, and states whether the walk stays.
 *
 * Every time is in 2001, before any other row's expiry, so a sweep here
 * finds only this file's walks.
 */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, type SQL, sql } from "drizzle-orm";

import { caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

import {
  beginReconciliationWalk,
  discardExpiredReconciliationWalk,
  markReconciliationWalkHeld,
  readReconciliationWalk,
  resumeReconciliationWalk,
} from "./reconciliation-walk-store";

const databaseUrl = process.env["DATABASE_URL"];
const enabled =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" && Boolean(databaseUrl);

const OBSERVED_AT = new Date("2001-01-01T00:00:00Z");
const EXPIRES_AT = new Date("2001-01-02T00:00:00Z");
const HELD_SINCE = new Date("2001-01-01T23:58:00Z");
const SWEPT_AT = new Date("2001-01-02T00:01:00Z");

const GATE = sql`hashtext('case-law-walk-sweep-test'), 1`;

/**
 * The sweep's transaction, whose first read also waits for the gate. The
 * wait is a condition of the query itself, so the query has its snapshot
 * while it waits, and locks its rows only after.
 */
const readingThroughGate = (tx: Transaction): Transaction => {
  let gated = false;
  return new Proxy(tx, {
    get: (target, key) => {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]): unknown => {
        const result: unknown = Reflect.apply(value, target, args);
        if (key !== "select" || gated) {
          return result;
        }
        gated = true;
        if (typeof result !== "object" || result === null) {
          return panic("Expected a select builder");
        }
        const from: unknown = Reflect.get(result, "from");
        if (typeof from !== "function") {
          return panic("Expected the builder's from");
        }
        Reflect.set(result, "from", (...tables: unknown[]): unknown => {
          const query: unknown = Reflect.apply(from, result, tables);
          if (typeof query !== "object" || query === null) {
            return panic("Expected a query");
          }
          const where: unknown = Reflect.get(query, "where");
          if (typeof where !== "function") {
            return panic("Expected the query's where");
          }
          Reflect.set(query, "where", (condition: SQL): unknown => {
            const gatedQuery: unknown = Reflect.apply(where, query, [
              and(
                condition,
                sql`pg_advisory_xact_lock_shared(${GATE})::text IS NOT NULL`,
              ),
            ]);
            return gatedQuery;
          });
          return query;
        });
        return result;
      };
    },
  });
};

type WalkId = SafeId<"caseLawReconciliationWalk">;

type OtherSession = {
  name: string;
  /** What the other session commits while the sweep's query waits. */
  write: (tx: Transaction, walkId: WalkId) => Promise<void>;
  stays: boolean;
};

const markHeld = async (tx: Transaction, walkId: WalkId) => {
  expect(
    await markReconciliationWalkHeld(async (fn) => await fn(tx), {
      walkId,
      heldSince: HELD_SINCE,
    }),
  ).toEqual(HELD_SINCE);
};

const OTHER_SESSIONS: readonly OtherSession[] = [
  {
    name: "marks the walk held",
    write: markHeld,
    stays: true,
  },
  {
    name: "marks the walk held and resumes it",
    write: async (tx, walkId) => {
      await markHeld(tx, walkId);
      const expiresAt = await resumeReconciliationWalk(
        async (fn) => await fn(tx),
        { walkId, resumedAt: SWEPT_AT },
      );
      // Two minutes of life left at the hold, given back from the resume.
      expect(expiresAt).toEqual(new Date("2001-01-02T00:03:00Z"));
    },
    stays: true,
  },
  {
    // The gate alone keeps no walk.
    name: "leaves the walk alone",
    write: async () => await Promise.resolve(),
    stays: false,
  },
];

describe.skipIf(!enabled)("the expiry sweep beside another session", () => {
  test.each([...OTHER_SESSIONS])(
    "a walk the sweep read as expired, when the other session $name",
    async ({ write, stays }) => {
      const url = databaseUrl ?? panic("Expected a database");
      await withGatedTestClients(url, async ({ openClient }) => {
        const { db } = openClient();
        const sourceId = createSafeId<"caseLawSource">();
        const current = async () =>
          await readReconciliationWalk(
            async (fn) => await db.transaction(fn),
            sourceId,
          );
        const walkId = async () =>
          (await current())?.id ?? panic("Expected the walk");
        await db.insert(caseLawSources).values({
          id: sourceId,
          adapterKey: `walk-sweep-${sourceId}`,
          name: "walk sweep fixture",
          config: {},
        });
        try {
          await withInterleaving({
            databaseUrl: url,
            schedules: [
              ["b.closeGate", "a.sweep", "b.write", "b.commit", "a.commit"],
            ],
            a: {
              steps: [
                {
                  name: "sweep",
                  run: async (tx) =>
                    await discardExpiredReconciliationWalk(
                      async (fn) => await fn(readingThroughGate(tx)),
                      SWEPT_AT,
                      { holdStartedAt: null },
                    ),
                },
              ],
            },
            b: {
              steps: [
                {
                  name: "closeGate",
                  run: async (tx) =>
                    await tx.execute(
                      sql`SELECT pg_advisory_xact_lock(${GATE})`,
                    ),
                },
                {
                  name: "write",
                  run: async (tx) => await write(tx, await walkId()),
                },
              ],
            },
            reset: async () => {
              await beginReconciliationWalk(
                async (fn) => await db.transaction(fn),
                {
                  sourceId,
                  slice: "2001-01-01",
                  reason: "tip",
                  readerRevision: "walk-sweep-fixture",
                  observedAt: OBSERVED_AT,
                  expiresAt: EXPIRES_AT,
                },
              );
            },
            readState: current,
            invariant: ({ blocked, outcomes, sessions, state }) => {
              expect(sessions.a.pid).not.toBe(sessions.b.pid);
              // The sweep's query had its snapshot when the write committed.
              expect(blocked).toEqual(["a.sweep"]);
              expect(outcomes).toEqual({
                a: { status: "committed" },
                b: { status: "committed" },
              });
              expect(state !== undefined).toBe(stays);
            },
          });
        } finally {
          await db
            .delete(caseLawSources)
            .where(eq(caseLawSources.id, sourceId));
        }
      });
    },
  );
});

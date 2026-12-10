/**
 * The case-law lock key owner against a real PostgreSQL: where its keys land,
 * and the order a set is taken in. Ordering by key text breaks down once two
 * texts share a lock; the control below finds such a pair for the two-integer
 * `hashtext` keys and shows the deadlock it causes, and the owner tests show
 * a set is taken in encoded order whatever order its keys arrive in.
 */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import {
  CASE_LAW_LOCK_NAMESPACE,
  lockCaseLawKeys,
  tryLockCaseLawKey,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import {
  type InterleavingToken,
  withInterleaving,
} from "@/api/tests/helpers/transaction-interleaving";

const databaseUrl = process.env["DATABASE_URL"];
const enabled =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" && Boolean(databaseUrl);

type HeldKey = { key: bigint; objsubid: string; granted: boolean };

const byKey = (left: { key: bigint }, right: { key: bigint }) =>
  left.key < right.key ? -1 : 1;

/** One backend's advisory locks, waiting ones included, as int8 keys. */
const advisoryLocksOf = async (
  tx: Transaction,
  pid: SQL | number,
): Promise<HeldKey[]> =>
  executedRows(
    await tx.execute(sql`
      SELECT classid::text AS classid, objid::text AS objid,
             objsubid::text AS objsubid, granted
        FROM pg_catalog.pg_locks
       WHERE pid = ${pid} AND locktype = 'advisory'`),
  )
    .map((row) =>
      isRecord(row) &&
      typeof row["classid"] === "string" &&
      typeof row["objid"] === "string" &&
      typeof row["objsubid"] === "string" &&
      typeof row["granted"] === "boolean"
        ? {
            // pg_locks splits an int8 key: high half in classid, low in objid.
            key: BigInt(row["classid"]) * 2n ** 32n + BigInt(row["objid"]),
            objsubid: row["objsubid"],
            granted: row["granted"],
          }
        : panic("pg_locks returned a malformed advisory lock row"),
    )
    .toSorted(byKey);

const backendPid = async (tx: Transaction): Promise<number> => {
  const row = executedRows(
    await tx.execute(sql`SELECT pg_catalog.pg_backend_pid() AS pid`),
  ).at(0);
  return isRecord(row) && typeof row["pid"] === "number"
    ? row["pid"]
    : panic("pg_backend_pid returned no pid");
};

if (!databaseUrl || !enabled) {
  describe.skip("case-law lock keys (postgres)", () => {
    test("requires the gated PostgreSQL runner", () => {});
  });
} else {
  describe("case-law lock keys (postgres)", () => {
    const { db } = openGatedTestDatabase(databaseUrl);
    const run = `case-law-lock-keys:${Bun.randomUUIDv7()}`;

    /** The int8 key the owner takes for one key text of a scheme. */
    const encodedKey = async (
      namespace: keyof typeof CASE_LAW_LOCK_NAMESPACE,
      key: string,
    ): Promise<bigint> =>
      await db.transaction(async (tx) => {
        await lockCaseLawKeys({ tx, namespace, keys: [key] });
        const held = await advisoryLocksOf(
          tx,
          sql`pg_catalog.pg_backend_pid()`,
        );
        expect(held).toHaveLength(1);
        const [lock] = held;
        expect(lock?.objsubid).toBe("1");
        return lock?.key ?? panic("The key lock was not held");
      });

    test("a scheme's keys carry its namespace in the top byte; repeated keys lock once", async () => {
      const key = `${run}:namespace`;
      for (const namespace of ["sourceIdentity", "fallbackIdentity"] as const) {
        expect((await encodedKey(namespace, key)) / 2n ** 56n).toBe(
          BigInt(CASE_LAW_LOCK_NAMESPACE[namespace]),
        );
      }
      // pg_locks shows a re-entered lock once, so count the lock calls the
      // statement made: one row per call.
      const { calls, held } = await db.transaction(async (tx) => {
        let lockCalls: number | undefined;
        await lockCaseLawKeys({
          tx: {
            execute: async (statement: SQL) => {
              const result = await tx.execute(statement);
              lockCalls = executedRows(result).length;
              return result;
            },
          },
          namespace: "sourceIdentity",
          keys: [key, `${key}:other`, key],
        });
        return {
          calls: lockCalls,
          held: await advisoryLocksOf(tx, sql`pg_catalog.pg_backend_pid()`),
        };
      });
      expect(calls).toBe(2);
      expect(held).toHaveLength(2);
    });

    /**
     * Two distinct key texts whose `hashtext` is equal: 300 000 candidates
     * hold about ten such pairs, and the candidates are fixed, so the pair
     * is too.
     */
    const hashtextCollision = async (): Promise<[string, string]> => {
      const row = executedRows(
        await db.execute(sql`
          SELECT min(candidate) AS first, max(candidate) AS second
            FROM (SELECT 'lock-key-collision:' || n AS candidate
                    FROM generate_series(1, 300000) AS n) AS candidates
           GROUP BY hashtext(candidate)
          HAVING count(*) = 2
           ORDER BY min(candidate)
           LIMIT 1`),
      ).at(0);
      if (
        !isRecord(row) ||
        typeof row["first"] !== "string" ||
        typeof row["second"] !== "string"
      ) {
        return panic("No hashtext collision among the candidates");
      }
      // Code-unit order, as the callers sorted their key sets.
      const { first, second } = row;
      return first < second ? [first, second] : [second, first];
    };

    // timeout: One control schedule of two transactions that deadlock, after a 300 000-row collision search.
    test("control: text-ordered keys that share a hashtext lock deadlock", async () => {
      const [low, high] = await hashtextCollision();
      // Between the colliding pair in text order, so both sets are sorted.
      const middle = `${low}-middle`;
      expect(low < middle && middle < high).toBe(true);
      const scheme = Number.parseInt(Bun.randomUUIDv7().slice(-7), 16);
      const lockOne = (key: string) => async (tx: Transaction) =>
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${scheme}::integer, hashtext(${key}))`,
        );
      const results = await withInterleaving({
        databaseUrl,
        reset: async () => undefined,
        a: {
          steps: [
            { name: "first", run: lockOne(low) },
            { name: "second", run: lockOne(middle) },
          ],
        },
        b: {
          steps: [
            { name: "first", run: lockOne(middle) },
            { name: "second", run: lockOne(high) },
          ],
        },
        schedules: [
          [
            "a.first",
            "b.first",
            "a.second",
            "b.second",
            "a.commit",
            "b.commit",
          ] satisfies InterleavingToken[],
        ],
        readState: async () => undefined,
        invariant: (result) => {
          expect(
            new Set(Object.values(result.outcomes).map(({ status }) => status)),
          ).toEqual(new Set(["committed", "deadlock"]));
        },
        timeoutMs: 20_000,
      });
      expect(results).toHaveLength(1);
    }, 60_000);

    // timeout: Six schedules of two lock transactions, after a 300 000-row collision search.
    // The texts no longer share a key under the owner's encoding; the order
    // of keys within one statement is covered by the encoded-order test.
    test("the owner takes the control's key texts without deadlock in every interleaving", async () => {
      const [low, high] = await hashtextCollision();
      const middle = `${low}-middle`;
      const lockSet = (keys: readonly string[]) => async (tx: Transaction) =>
        await lockCaseLawKeys({ tx, namespace: "sourceIdentity", keys });
      const results = await withInterleaving({
        databaseUrl,
        reset: async () => undefined,
        a: { steps: [{ name: "lock", run: lockSet([low, middle]) }] },
        b: { steps: [{ name: "lock", run: lockSet([middle, high]) }] },
        readState: async () => undefined,
        invariant: (result) => {
          expect(result.outcomes.a.status).toBe("committed");
          expect(result.outcomes.b.status).toBe("committed");
        },
        timeoutMs: 20_000,
      });
      expect(results).toHaveLength(6);
      expect(results.some(({ blocked }) => blocked.length > 0)).toBe(true);
    }, 60_000);

    // timeout: One schedule where the set waits on a held key until its holder commits.
    test("a set is taken in encoded order whatever order its keys arrive in", async () => {
      const candidates = Array.from(
        { length: 6 },
        (_, index) => `${run}:order:${index}`,
      );
      const encoded = await Promise.all(
        candidates.map(async (key) => ({
          key,
          lock: await encodedKey("sourceIdentity", key),
        })),
      );
      const sorted = encoded.toSorted((left, right) =>
        left.lock < right.lock ? -1 : 1,
      );
      const lowest = sorted.at(0) ?? panic("Lowest candidate missing");
      const middle = sorted.at(1) ?? panic("Middle candidate missing");
      const highest = sorted.at(2) ?? panic("Highest candidate missing");
      let pid: number | undefined;
      let whileWaiting: HeldKey[] = [];
      let afterwards: HeldKey[] = [];
      const results = await withInterleaving({
        databaseUrl,
        reset: async () => undefined,
        a: {
          steps: [
            {
              name: "pid",
              run: async (tx) => {
                pid = await backendPid(tx);
              },
            },
            {
              name: "lock",
              run: async (tx) =>
                await lockCaseLawKeys({
                  tx,
                  namespace: "sourceIdentity",
                  keys: [highest.key, lowest.key, middle.key, lowest.key],
                }),
            },
            {
              name: "held",
              run: async (tx) => {
                afterwards = await advisoryLocksOf(
                  tx,
                  sql`pg_catalog.pg_backend_pid()`,
                );
              },
            },
          ],
        },
        b: {
          steps: [
            {
              name: "hold",
              run: async (tx) =>
                await lockCaseLawKeys({
                  tx,
                  namespace: "sourceIdentity",
                  keys: [middle.key],
                }),
            },
            {
              name: "probe",
              run: async (tx) => {
                whileWaiting = await advisoryLocksOf(
                  tx,
                  pid ?? panic("Actor a recorded no pid"),
                );
              },
            },
          ],
        },
        schedules: [
          [
            "a.pid",
            "b.hold",
            "a.lock",
            "b.probe",
            "b.commit",
            "a.held",
            "a.commit",
          ] satisfies InterleavingToken[],
        ],
        readState: async () => undefined,
        invariant: (result) => {
          expect(result.blocked).toContain("a.lock");
          expect(result.outcomes.a.status).toBe("committed");
          expect(result.outcomes.b.status).toBe("committed");
        },
        timeoutMs: 20_000,
      });
      expect(results).toHaveLength(1);
      // The highest key arrived first, yet only the lowest is held while the
      // middle one waits.
      expect(whileWaiting).toEqual([
        { key: lowest.lock, objsubid: "1", granted: true },
        { key: middle.lock, objsubid: "1", granted: false },
      ]);
      expect(afterwards.map(({ key }) => key)).toEqual([
        lowest.lock,
        middle.lock,
        highest.lock,
      ]);
    }, 60_000);

    // timeout: One schedule of two short transactions on one key.
    test("a held key declines a second try", async () => {
      const key = `${run}:try`;
      const attempts: Record<"a" | "b", boolean | undefined> = {
        a: undefined,
        b: undefined,
      };
      const tryKey = (actor: "a" | "b") => async (tx: Transaction) => {
        attempts[actor] = await tryLockCaseLawKey({
          tx,
          namespace: "documentFetch",
          key,
        });
      };
      await withInterleaving({
        databaseUrl,
        reset: async () => undefined,
        a: { steps: [{ name: "try", run: tryKey("a") }] },
        b: { steps: [{ name: "try", run: tryKey("b") }] },
        schedules: [
          [
            "a.try",
            "b.try",
            "a.commit",
            "b.commit",
          ] satisfies InterleavingToken[],
        ],
        readState: async () => undefined,
        invariant: () => undefined,
        timeoutMs: 20_000,
      });
      expect(attempts).toEqual({ a: true, b: false });
    }, 60_000);
  });
}

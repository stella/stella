/**
 * The decision retirement backfill loses nothing: it marks only decisions an
 * alias names that carry no mark, with the alias's registration time, through
 * the retirement guard, leaves every other column and every other decision
 * exactly as stored, and changes nothing when run again.
 */

import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql, type SQLChunk, TransactionRollbackError } from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";

import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
  type TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import { READ_COMMITTED_BEGIN } from "../lib/db/read-committed-unit";
import { createCaseLawDecisionRetirementBackfill } from "./case-law-decision-retirement-backfill";

let database: TestDatabase;
beforeAll(async () => {
  database = await getTestDb();
});
afterAll(async () => {
  await releaseTestDb();
});

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const SOURCE = "00000000-0000-4000-8000-0000000000d1";
const CANONICAL = "00000000-0000-4000-8000-0000000000d2";
/** Aliased before the mark existed, so no trigger marked them. */
const UNMARKED = [
  "00000000-0000-4000-8000-0000000000d3",
  "00000000-0000-4000-8000-0000000000d4",
  "00000000-0000-4000-8000-0000000000d5",
];
/** Aliased after the migration: the trigger marked it. */
const MARKED = "00000000-0000-4000-8000-0000000000d6";
/** Named by no alias. */
const LIVE = "00000000-0000-4000-8000-0000000000d7";
const REGISTERED_AT = "2026-11-02T10:00:00.000Z";

// Repairs own transactions; savepoints preserve their commit/rollback
// semantics while the surrounding test rolls the fixture back.
const translateTransactionControl = (query: string) => {
  switch (query) {
    case "BEGIN":
    case READ_COMMITTED_BEGIN:
      return "SAVEPOINT decision_retirement_backfill";
    case "COMMIT":
      return "RELEASE SAVEPOINT decision_retirement_backfill";
    case "ROLLBACK":
      return "ROLLBACK TO SAVEPOINT decision_retirement_backfill";
    default:
      return query;
  }
};

type Connection = {
  query: (query: string, params?: readonly unknown[]) => Promise<unknown[]>;
  execute: (query: string, params?: readonly unknown[]) => Promise<void>;
  release: () => undefined;
};

const onlineConnection = (transaction: TestDatabaseTransaction): Connection => {
  const run = async (query: string, params: readonly unknown[]) => {
    const statement = translateTransactionControl(query);
    const chunks: SQLChunk[] = [];
    for (const [index, segment] of statement.split(/\$(\d+)/gu).entries()) {
      chunks.push(
        index % 2 === 0
          ? sql.raw(segment)
          : sql`${params[Number(segment) - 1]}`,
      );
    }
    return (await transaction.execute(sql.join(chunks))).rows;
  };
  return {
    query: async (query, params = []) => await run(query, params),
    execute: async (query, params = []) => {
      await run(query, params);
    },
    release: () => undefined,
  };
};

const insertDecisions = async (
  transaction: TestDatabaseTransaction,
  ids: readonly string[],
) => {
  for (const id of ids) {
    await transaction.execute(
      sql`INSERT INTO case_law_decisions
            (id, source_id, country, language, court, case_number, content_hash)
          VALUES (${id}, ${SOURCE}, 'CZE', 'cs', 'Court', ${id}, md5(${id}))`,
    );
  }
};

const alias = async (transaction: TestDatabaseTransaction, retired: string) => {
  await transaction.execute(
    sql`INSERT INTO case_law_decision_aliases (retired_decision_id, canonical_decision_id, created_at)
        VALUES (${retired}, ${CANONICAL}, ${REGISTERED_AT}::timestamptz)`,
  );
};

const withFixture = async (
  work: (transaction: TestDatabaseTransaction) => Promise<void>,
) => {
  const result = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (transaction) => {
        await transaction.execute(sql`RESET ROLE`);
        await transaction.execute(
          sql`TRUNCATE database_backfill_states CASCADE`,
        );
        await transaction.execute(
          sql`INSERT INTO case_law_sources (id, adapter_key, name)
              VALUES (${SOURCE}, 'decision-retirement-backfill', 'Source')`,
        );
        await insertDecisions(transaction, [
          CANONICAL,
          ...UNMARKED,
          MARKED,
          LIVE,
        ]);
        // The state an upgrade finds: aliases written before the triggers.
        await transaction.execute(
          sql`ALTER TABLE case_law_decision_aliases DISABLE TRIGGER case_law_decision_alias_retire`,
        );
        for (const id of UNMARKED) {
          await alias(transaction, id);
        }
        await transaction.execute(
          sql`ALTER TABLE case_law_decision_aliases ENABLE TRIGGER case_law_decision_alias_retire`,
        );
        await alias(transaction, MARKED);
        await work(transaction);
        transaction.rollback();
      }),
    catch: (error) => error,
  });
  if (result.isErr() && !(result.error instanceof TransactionRollbackError)) {
    throw result.error;
  }
};

type DecisionSnapshot = {
  id: string;
  retiredAt: string | null;
  published: boolean | null;
  rest: string;
};

/**
 * Every fixture decision: its mark, the publication flag its trigger derives
 * from the mark, and every other column.
 */
const snapshot = async (transaction: TestDatabaseTransaction) =>
  (
    await transaction.execute(
      sql`SELECT id::text AS id,
            to_char(retired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "retiredAt",
            published,
            (to_jsonb(decision) - 'retired_at' - 'published')::text AS rest
          FROM case_law_decisions decision
          WHERE source_id = ${SOURCE}
          ORDER BY id`,
    )
  ).rows.map((row) => asTestRaw<DecisionSnapshot>(row));

const backfill = (batchSize = 2) =>
  createCaseLawDecisionRetirementBackfill({
    readVerdict: async () => NORMAL,
    sleep: async () => {},
    log: () => undefined,
    batchSize,
  });

test("aliased decisions get their mark from the alias, and nothing else changes", async () => {
  await withFixture(async (transaction) => {
    const before = await snapshot(transaction);
    // The fixture reaches the fault: the aliased rows carry no mark, and
    // more of them than one batch holds.
    expect(
      before
        .filter(({ id }) => UNMARKED.includes(id))
        .map((row) => row.retiredAt),
    ).toEqual([null, null, null]);
    const markedAt = before.find(({ id }) => id === MARKED)?.retiredAt;
    expect(markedAt).not.toBeNull();
    expect(markedAt).not.toBe(REGISTERED_AT);

    const connection = onlineConnection(transaction);
    expect((await backfill().readCompletion(connection)).type).toBe(
      "incomplete",
    );
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(await backfill().readCompletion(connection)).toEqual({
      type: "complete",
    });

    const after = await snapshot(transaction);
    expect(after).toEqual(
      before.map((row) =>
        UNMARKED.includes(row.id)
          ? { ...row, retiredAt: REGISTERED_AT, published: false }
          : row,
      ),
    );

    // Run again: nothing is owed, so nothing changes.
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(await snapshot(transaction)).toEqual(after);
  });
});

test("a decision aliased without its mark after a completed pass is owed again", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    await transaction.execute(
      sql`ALTER TABLE case_law_decision_aliases DISABLE TRIGGER case_law_decision_alias_retire`,
    );
    await alias(transaction, LIVE);
    await transaction.execute(
      sql`ALTER TABLE case_law_decision_aliases ENABLE TRIGGER case_law_decision_alias_retire`,
    );
    expect((await backfill().readCompletion(connection)).type).not.toBe(
      "complete",
    );
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(
      (await snapshot(transaction)).find(({ id }) => id === LIVE)?.retiredAt,
    ).toBe(REGISTERED_AT);
  });
});

/**
 * The listing-only backfill loses nothing: it sets only `listing_only` and,
 * through its trigger, `published`, to the values the triggers derive for
 * every later write, only on decisions stored before either column (or
 * between the two migrations: `listing_only` set, `published` NULL), leaves
 * every other column exactly as stored (including `updated_at`), and changes
 * nothing when run again.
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
import { createCaseLawListingOnlyBackfill } from "./case-law-listing-only-backfill";

let database: TestDatabase;
beforeAll(async () => {
  database = await getTestDb();
});
afterAll(async () => {
  await releaseTestDb();
});

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const SOURCE = "00000000-0000-4000-8000-0000000000d1";

type Fixture = {
  name: string;
  metadata: string;
  redacted?: true;
  listingOnly: boolean;
  published: boolean;
};

/** Stored shapes and the values the columns must end with. */
const FIXTURES: readonly Fixture[] = [
  {
    name: "listing only",
    metadata: '{"_stellaPartialObservation":{"isListingOnly":true}}',
    listingOnly: true,
    published: false,
  },
  {
    name: "listing only as text",
    metadata: '{"_stellaPartialObservation":{"isListingOnly":"true"}}',
    listingOnly: true,
    published: false,
  },
  {
    name: "marked false",
    metadata: '{"_stellaPartialObservation":{"isListingOnly":false}}',
    listingOnly: false,
    published: true,
  },
  {
    name: "marked null",
    metadata: '{"_stellaPartialObservation":{"isListingOnly":null}}',
    listingOnly: false,
    published: true,
  },
  {
    name: "marker not an object",
    metadata: '{"_stellaPartialObservation":"listing"}',
    listingOnly: false,
    published: true,
  },
  {
    name: "no marker",
    metadata: '{"court":"x"}',
    listingOnly: false,
    published: true,
  },
  { name: "empty", metadata: "{}", listingOnly: false, published: true },
  {
    name: "redacted",
    metadata: "{}",
    redacted: true,
    listingOnly: false,
    published: false,
  },
];

/** Stored between the two migrations: `listing_only` held, `published` not. */
const BETWEEN = "between";

// Repairs own transactions; savepoints preserve their commit/rollback
// semantics while the surrounding test rolls the fixture back.
const translateTransactionControl = (query: string) => {
  switch (query) {
    case "BEGIN":
    case READ_COMMITTED_BEGIN:
      return "SAVEPOINT listing_only_backfill";
    case "COMMIT":
      return "RELEASE SAVEPOINT listing_only_backfill";
    case "ROLLBACK":
      return "ROLLBACK TO SAVEPOINT listing_only_backfill";
    default:
      return query;
  }
};

const onlineConnection = (transaction: TestDatabaseTransaction) => {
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
    query: async (query: string, params: readonly unknown[] = []) =>
      await run(query, params),
    execute: async (query: string, params: readonly unknown[] = []) => {
      await run(query, params);
    },
    release: () => undefined,
  };
};

const insertDecision = async (
  transaction: TestDatabaseTransaction,
  {
    name,
    metadata,
    redacted,
  }: { name: string; metadata: string; redacted?: true },
) => {
  await transaction.execute(
    sql`INSERT INTO case_law_decisions
          (id, source_id, country, language, court, case_number, content_hash, metadata, redacted_at, updated_at)
        VALUES (gen_random_uuid(), ${SOURCE}, 'CZE', 'cs', 'Court', ${name},
          -- A redacted decision holds no payload.
          ${redacted === true ? sql`NULL` : sql`md5(${name})`}, ${metadata}::text::jsonb,
          ${redacted === true ? sql`'2026-01-02T00:00:00Z'::timestamptz` : sql`NULL`},
          '2026-01-01T00:00:00Z')`,
  );
};

/**
 * Decisions as releases before the columns stored them: none of the fixtures
 * holds either value, and one more holds `listing_only` but not `published`.
 */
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
              VALUES (${SOURCE}, 'listing-only-backfill', 'Source')`,
        );
        for (const fixture of FIXTURES) {
          await insertDecision(transaction, fixture);
        }
        await insertDecision(transaction, {
          name: BETWEEN,
          metadata: '{"_stellaPartialObservation":{"isListingOnly":true}}',
        });
        // Every other trigger has run, as on a stored row; only the columns
        // are left as the migrations found them. No trigger fires on these
        // writes.
        await transaction.execute(
          sql`SET LOCAL session_replication_role = replica`,
        );
        await transaction.execute(
          sql`UPDATE case_law_decisions SET published = NULL WHERE source_id = ${SOURCE}`,
        );
        await transaction.execute(
          sql`UPDATE case_law_decisions SET listing_only = NULL
              WHERE source_id = ${SOURCE} AND case_number <> ${BETWEEN}`,
        );
        await transaction.execute(
          sql`SET LOCAL session_replication_role = origin`,
        );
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
  name: string;
  listingOnly: boolean | null;
  derived: boolean;
  published: boolean | null;
  publishedDerived: boolean;
  rest: string;
};

/** Every fixture decision: the columns, their derivations, every other column. */
const snapshot = async (transaction: TestDatabaseTransaction) =>
  (
    await transaction.execute(
      sql`SELECT case_number AS name,
            listing_only AS "listingOnly",
            case_law_listing_only(metadata) AS derived,
            published,
            case_law_published(redacted_at, case_law_listing_only(metadata), retired_at)
              AS "publishedDerived",
            (to_jsonb(decision) - 'listing_only' - 'published')::text AS rest
          FROM case_law_decisions decision
          WHERE source_id = ${SOURCE}
          ORDER BY case_number`,
    )
  ).rows.map((row) => asTestRaw<DecisionSnapshot>(row));

const backfill = (batchSize = 2) =>
  createCaseLawListingOnlyBackfill({
    readVerdict: async () => NORMAL,
    sleep: async () => {},
    log: () => undefined,
    batchSize,
  });

test("stored decisions get the derived value, and nothing else changes", async () => {
  await withFixture(async (transaction) => {
    const before = await snapshot(transaction);
    // The fixture reaches the fault: every stored decision lacks a value.
    expect(before).toHaveLength(FIXTURES.length + 1);
    expect(before.every(({ published }) => published === null)).toBeTrue();
    expect(
      before.filter(({ listingOnly }) => listingOnly !== null),
    ).toMatchObject([{ name: BETWEEN, listingOnly: true }]);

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
      before.map((row) => ({
        ...row,
        listingOnly: row.derived,
        published: row.publishedDerived,
      })),
    );
    expect(
      Object.fromEntries(
        after.map(({ name, listingOnly, published }) => [
          name,
          { listingOnly, published },
        ]),
      ),
    ).toEqual(
      Object.fromEntries([
        ...FIXTURES.map(({ name, listingOnly, published }) => [
          name,
          { listingOnly, published },
        ]),
        [BETWEEN, { listingOnly: true, published: false }],
      ]),
    );

    // Run again: nothing is owed, so nothing changes.
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(await snapshot(transaction)).toEqual(after);
  });
});

test("a decision written after a completed pass is derived by its trigger", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    await insertDecision(transaction, {
      name: "late",
      metadata: '{"_stellaPartialObservation":{"isListingOnly":true}}',
    });
    expect(await backfill().readCompletion(connection)).toEqual({
      type: "complete",
    });
    const late = (await snapshot(transaction)).find(
      ({ name }) => name === "late",
    );
    expect(late?.listingOnly).toBeTrue();
    expect(late?.published).toBeFalse();
  });
});

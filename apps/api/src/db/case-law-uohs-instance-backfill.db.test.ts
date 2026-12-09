/**
 * The ÚOHS instance backfill loses nothing: it types only listing-only ÚOHS
 * decisions whose stored record states one instance and that carry none,
 * adds only the pipeline-owned instance key, reads the entries as the
 * adapter reads them, leaves every other decision exactly as stored, and
 * changes nothing when run again.
 */

import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql, type SQLChunk, TransactionRollbackError } from "drizzle-orm";

import { DECISION_INSTANCE_METADATA_KEY } from "@stll/api-contract/decision-instance";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { Verdict } from "@stll/db-load-gate/health";

import {
  czUohsInstanceOf,
  czUohsStatedInstanceSql,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs-instance";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
  type TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import { READ_COMMITTED_BEGIN } from "../lib/db/read-committed-unit";
import { createCaseLawUohsInstanceBackfill } from "./case-law-uohs-instance-backfill";
import { pendingRowWalkCheckpointName } from "./pending-row-backfill";

let database: TestDatabase;
beforeAll(async () => {
  database = await getTestDb();
});
afterAll(async () => {
  await releaseTestDb();
});

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const FIRST = "https://uohs.gov.cz/cs/ciselniky/instance/1.html";
const SECOND = "https://uohs.gov.cz/cs/ciselniky/instance/2.html";
const OTHER_SOURCE = "00000000-0000-4000-8000-0000000000c1";
const LISTING_ONLY = { isListingOnly: true };

type Fixture = {
  name: string;
  source: "uohs" | "other";
  instance: unknown;
  listingOnly: boolean;
  /** An instance key already written, which the backfill must keep. */
  written?: string;
  /** The instance the backfill writes, or null when the row is not owed. */
  typed: string | null;
};

const FIXTURES: readonly Fixture[] = [
  {
    name: "first",
    source: "uohs",
    instance: [FIRST],
    listingOnly: true,
    typed: "first",
  },
  {
    name: "second",
    source: "uohs",
    instance: [SECOND],
    listingOnly: true,
    typed: "second",
  },
  {
    name: "second twice",
    source: "uohs",
    instance: [SECOND, SECOND],
    listingOnly: true,
    typed: "second",
  },
  {
    name: "third first",
    source: "uohs",
    instance: [FIRST],
    listingOnly: true,
    typed: "first",
  },
  // Stated, but the replay rebuilds a decision with its text.
  {
    name: "with text",
    source: "uohs",
    instance: [FIRST],
    listingOnly: false,
    typed: null,
  },
  {
    name: "conflicting",
    source: "uohs",
    instance: [FIRST, SECOND],
    listingOnly: true,
    typed: null,
  },
  {
    name: "unknown entry",
    source: "uohs",
    instance: ["https://uohs.gov.cz/cs/ciselniky/instance/3.html"],
    listingOnly: true,
    typed: null,
  },
  {
    name: "none stated",
    source: "uohs",
    instance: [],
    listingOnly: true,
    typed: null,
  },
  {
    name: "not a list",
    source: "uohs",
    instance: FIRST,
    listingOnly: true,
    typed: null,
  },
  {
    name: "already typed",
    source: "uohs",
    instance: [SECOND],
    listingOnly: true,
    written: "first",
    typed: null,
  },
  {
    name: "another source",
    source: "other",
    instance: [FIRST],
    listingOnly: true,
    typed: null,
  },
];

// Repairs own transactions; savepoints preserve their commit/rollback
// semantics while the surrounding test rolls the fixture back.
const translateTransactionControl = (query: string) => {
  switch (query) {
    case "BEGIN":
    case READ_COMMITTED_BEGIN:
      return "SAVEPOINT uohs_instance_backfill";
    case "COMMIT":
      return "RELEASE SAVEPOINT uohs_instance_backfill";
    case "ROLLBACK":
      return "ROLLBACK TO SAVEPOINT uohs_instance_backfill";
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

const insertDecision = async (
  transaction: TestDatabaseTransaction,
  sourceId: string,
  fixture: Fixture,
) => {
  const metadata = {
    instance: fixture.instance,
    fileNumber: fixture.name,
    ...(fixture.listingOnly ? { _stellaPartialObservation: LISTING_ONLY } : {}),
    ...(fixture.written === undefined
      ? {}
      : { [DECISION_INSTANCE_METADATA_KEY]: fixture.written }),
  };
  await transaction.execute(
    sql`INSERT INTO case_law_decisions
          (id, source_id, country, language, court, case_number, content_hash, metadata)
        VALUES (gen_random_uuid(), ${sourceId}, 'CZE', 'cs', 'ÚOHS', ${fixture.name},
          md5(${fixture.name}), ${JSON.stringify(metadata)}::text::jsonb)`,
  );
};

const withFixture = async (
  work: (
    transaction: TestDatabaseTransaction,
    uohsSource: string,
  ) => Promise<void>,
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
              VALUES (gen_random_uuid(), ${ADAPTER_KEYS.CZ_UOHS}, 'ÚOHS')
              ON CONFLICT (adapter_key) DO NOTHING`,
        );
        await transaction.execute(
          sql`INSERT INTO case_law_sources (id, adapter_key, name)
              VALUES (${OTHER_SOURCE}, 'uohs-instance-other', 'Other')`,
        );
        const [uohs] = (
          await transaction.execute(
            sql`SELECT id::text AS id FROM case_law_sources WHERE adapter_key = ${ADAPTER_KEYS.CZ_UOHS}`,
          )
        ).rows.map((row) => asTestRaw<{ id: string }>(row));
        if (uohs === undefined) {
          throw new Error("Expected the ÚOHS source");
        }
        for (const fixture of FIXTURES) {
          await insertDecision(
            transaction,
            fixture.source === "uohs" ? uohs.id : OTHER_SOURCE,
            fixture,
          );
        }
        await work(transaction, uohs.id);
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
  instance: string | null;
  metadata: string;
  rest: string;
};

/** Every fixture decision: its instance key, the rest of its metadata, every other column. */
const snapshot = async (transaction: TestDatabaseTransaction) =>
  (
    await transaction.execute(
      sql`SELECT case_number AS name,
            metadata->>${DECISION_INSTANCE_METADATA_KEY} AS instance,
            (metadata - ${DECISION_INSTANCE_METADATA_KEY})::text AS metadata,
            (to_jsonb(decision) - 'metadata' - 'content_changed_at')::text AS rest
          FROM case_law_decisions decision
          WHERE case_number IN (${sql.join(
            FIXTURES.map(({ name }) => sql`${name}`),
            sql`, `,
          )})
          ORDER BY case_number`,
    )
  ).rows.map((row) => asTestRaw<DecisionSnapshot>(row));

const backfill = (batchSize = 2) =>
  createCaseLawUohsInstanceBackfill({
    readVerdict: async () => NORMAL,
    sleep: async () => {},
    log: () => undefined,
    batchSize,
  });

test("owed ÚOHS decisions get their stated instance, and nothing else changes", async () => {
  await withFixture(async (transaction) => {
    const before = await snapshot(transaction);
    // The fixture reaches the fault: owed rows carry no instance yet.
    const owed = FIXTURES.filter(({ typed }) => typed !== null);
    expect(owed.length).toBeGreaterThan(2);
    expect(
      before.filter(({ name, instance }) =>
        owed.some((fixture) => fixture.name === name && instance === null),
      ),
    ).toHaveLength(owed.length);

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
      before.map((row) => {
        const fixture = FIXTURES.find(({ name }) => name === row.name);
        return fixture?.typed === null || fixture === undefined
          ? row
          : { ...row, instance: fixture.typed };
      }),
    );

    // Run again: nothing is owed, so nothing changes.
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(await snapshot(transaction)).toEqual(after);
  });
});

test("a decision written owed after a completed pass is owed again", async () => {
  await withFixture(async (transaction, uohsSource) => {
    const connection = onlineConnection(transaction);
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(await backfill().readCompletion(connection)).toEqual({
      type: "complete",
    });
    await insertDecision(transaction, uohsSource, {
      name: "late",
      source: "uohs",
      instance: [SECOND],
      listingOnly: true,
      typed: "second",
    });
    expect((await backfill().readCompletion(connection)).type).not.toBe(
      "complete",
    );
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    const [late] = (
      await transaction.execute(
        sql`SELECT metadata->>${DECISION_INSTANCE_METADATA_KEY} AS instance
            FROM case_law_decisions WHERE case_number = 'late'`,
      )
    ).rows.map((row) => asTestRaw<{ instance: string | null }>(row));
    expect(late?.instance).toBe("second");
  });
});

test("before a pass completes, completion probes every owed decision", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    const probes: string[] = [];
    const recording: Connection = {
      ...connection,
      query: async (query, params = []) => {
        if (query.startsWith("SELECT 1 FROM public.case_law_decisions")) {
          probes.push(query);
        }
        return await connection.query(query, params);
      },
    };
    // Owed decisions exist and no watermark bounds the probe yet, so it
    // reads them unbounded and finds the repair incomplete.
    expect((await backfill().readCompletion(recording)).type).toBe(
      "incomplete",
    );
    expect(probes).toHaveLength(1);
    expect(probes.at(0)).not.toContain("content_changed_at");
  });
});

test("the walk keeps its cursor apart from a cursor an earlier pick left", async () => {
  await withFixture(async (transaction) => {
    // An earlier release's pass, stopped past every fixture row: its bare
    // id under the repair's own name is not this walk's, which starts over.
    // The walk's own row is one that release never reads, so a rollback
    // starts that release's pass over too.
    await transaction.execute(
      sql`INSERT INTO database_backfill_states (name, cursor, batch)
          VALUES ('case-law-uohs-instance', 'ffffffff-ffff-4fff-bfff-ffffffffffff', '{}'::jsonb)`,
    );
    const owed = FIXTURES.filter(({ typed }) => typed !== null);
    const connection = onlineConnection(transaction);
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    expect(owed.length).toBeGreaterThan(2);
    const after = await snapshot(transaction);
    for (const { name, typed } of owed) {
      expect(after.find((row) => row.name === name)?.instance, name).toBe(
        typed,
      );
    }
    const rows = (
      await transaction.execute(
        sql`SELECT name, cursor FROM database_backfill_states
            WHERE name LIKE 'case-law-uohs-instance%' ORDER BY name`,
      )
    ).rows.map((row) =>
      asTestRaw<{ name: string; cursor: string | null }>(row),
    );
    expect(rows).toContainEqual({
      name: "case-law-uohs-instance",
      cursor: "ffffffff-ffff-4fff-bfff-ffffffffffff",
    });
    expect(rows).toContainEqual({
      name: pendingRowWalkCheckpointName("case-law-uohs-instance"),
      cursor: null,
    });
  });
});

test("after a completed pass, the completion probe seeks the content-changed index on its bound", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    expect(await backfill().repair(connection)).toEqual({ type: "complete" });
    const probes: string[] = [];
    const recording: Connection = {
      ...connection,
      query: async (query, params = []) => {
        if (query.startsWith("SELECT 1 FROM public.case_law_decisions")) {
          probes.push(query);
        }
        return await connection.query(query, params);
      },
    };
    expect(await backfill().readCompletion(recording)).toEqual({
      type: "complete",
    });
    const [probe] = probes;
    if (probe === undefined) {
      throw new Error("Expected the completion probe");
    }
    // Only an index path is costed, so the plan shows which index condition
    // the probe's predicate allows: a bound read inside the statement
    // (`watermark IS NULL OR changed since it`) allows none on the time.
    await transaction.execute(sql`SET LOCAL enable_seqscan = off`);
    const plan = (
      await transaction.execute(sql.raw(`EXPLAIN (COSTS OFF) ${probe}`))
    ).rows
      .map((row) => asTestRaw<{ "QUERY PLAN": string }>(row)["QUERY PLAN"])
      .join("\n");
    expect(plan).toContain("case_law_decisions_source_content_changed_idx");
    expect(plan).toMatch(/Index Cond: .*content_changed_at >= /u);
  });
});

test("SQL reads a record's entries as the adapter reads them", async () => {
  const isEntry = (entry: unknown): entry is string =>
    typeof entry === "string";
  const cases: readonly unknown[] = [
    [FIRST],
    [SECOND],
    [SECOND, SECOND],
    [FIRST, SECOND],
    [SECOND, "instance/2"],
    [],
    ["https://uohs.gov.cz/cs/ciselniky/instance/3.html"],
    ["http://uohs.gov.cz/cs/ciselniky/instance/1.html"],
    [FIRST, 1],
    [{ iri: FIRST }],
    FIRST,
    null,
  ];
  const result = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (transaction) => {
        for (const instance of cases) {
          const [row] = (
            await transaction.execute(
              sql`SELECT ${sql.raw(czUohsStatedInstanceSql("probe.metadata"))} AS instance
                  FROM (SELECT ${JSON.stringify({ instance })}::text::jsonb AS metadata) AS probe`,
            )
          ).rows.map((value) => asTestRaw<{ instance: string | null }>(value));
          // Anything but a list of strings, which the adapter's schema
          // never lets through, states no instance.
          const entries: readonly unknown[] | undefined = Array.isArray(
            instance,
          )
            ? instance
            : undefined;
          const strings = entries?.every(isEntry) ? entries : undefined;
          expect({ instance, read: row?.instance ?? null }).toEqual({
            instance,
            read:
              strings === undefined
                ? null
                : (czUohsInstanceOf({ instance: strings }) ?? null),
          });
        }
        transaction.rollback();
      }),
    catch: (error) => error,
  });
  if (result.isErr() && !(result.error instanceof TransactionRollbackError)) {
    throw result.error;
  }
});

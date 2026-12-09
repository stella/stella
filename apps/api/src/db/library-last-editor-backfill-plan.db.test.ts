/**
 * Each item the last-editor backfill probes looks up its events by a range
 * over their time: the probe seeks the item's events in
 * `audit_logs_org_resource_created_id_idx` from `updated_at` less the window
 * to `updated_at` plus it, so an item with a long history reads only the
 * events near its last change. A window written as a computed difference
 * (`abs(extract(epoch FROM ...))`) is a filter, not an index condition, and
 * reads every event the item has on every probe. The plans are checked under
 * the fixture's statistics and again with `audit_logs` scaled up.
 */

import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import { createTestPglite } from "@/api/tests/pglite-test-db";
import {
  explainRoot,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";

import { createLibraryLastEditorBackfills } from "./library-last-editor-backfill";

const DB_TEST_TIMEOUT_MS = 120_000;
const RESOURCE_INDEX = "audit_logs_org_resource_created_id_idx";
/** A test-only index on the items' time, to show the bound can seek one. */
const UPDATED_AT_INDEX = "templates_updated_at_plan_idx";
const TEMPLATES = 200;
/** Events per template, spread over a year: a long history per item. */
const EVENTS_PER_TEMPLATE = 100;
/** Synthetic table size for the scaled pass; a round number, not a measurement. */
const SCALED_AUDIT_ROWS = 100_000_000;
const ORGANIZATION = "0198e331-e578-7000-8000-00000000ab01";
const USER = "library-plan-user";

let client: PGlite;

// timeout: booting the full PGlite schema and seeding twenty thousand events
// can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    await client.query(
      "INSERT INTO organization (id, name, slug, created_at) VALUES ($1, 'Firm', $1, now())",
      [ORGANIZATION],
    );
    await client.query(
      `INSERT INTO "user" (id, name, email, email_verified) VALUES ($1, 'Editor', 'editor@example.test', true)`,
      [USER],
    );
    await client.query(
      `INSERT INTO templates (id, organization_id, name, file_name, s3_key, size_bytes, created_by, created_at, updated_at)
       SELECT item.id, $1::uuid, 'Template ' || item.i, 'template.docx', $1::text || '/templates/' || item.id::text, 1, $2::text,
              timestamptz '2025-01-01' + item.i * interval '1 hour',
              timestamptz '2026-01-01' + item.i * interval '1 hour'
         FROM (SELECT i, gen_random_uuid() AS id
                 FROM generate_series(1, ${TEMPLATES}) AS i) AS item`,
      [ORGANIZATION, USER],
    );
    await client.query(
      `INSERT INTO audit_logs (id, organization_id, user_id, action, resource_type, resource_id, performer_type, created_at)
       SELECT gen_random_uuid(), $1::uuid, $2::text, 'update', 'template', item.id::text, 'user',
              timestamptz '2025-01-01' + n * interval '3 days'
         FROM templates AS item, generate_series(1, ${EVENTS_PER_TEMPLATE}) AS n`,
      [ORGANIZATION, USER],
    );
    await client.exec("VACUUM (ANALYZE) audit_logs");
    await client.exec("VACUUM (ANALYZE) templates");
  },
  { timeout: DB_TEST_TIMEOUT_MS },
);

afterAll(async () => {
  await client.close();
});

/** The statement the templates backfill probes completion with. */
const probeStatement = async (
  seenCompleteAt = "2026-01-01T00:00:00.000000Z",
) => {
  const [templates] = createLibraryLastEditorBackfills();
  const statements: string[] = [];
  const recording = {
    query: async (text: string) => {
      statements.push(text);
      // Seen complete once, so the probe reads the items changed since; no
      // pass is open and no other checkpoint row exists.
      return text.includes("database_backfill_states") &&
        text.includes(" AS at")
        ? [{ at: seenCompleteAt }]
        : [];
    },
    execute: async () => {},
    release: () => undefined,
  };
  await (templates ?? panic("no templates backfill")).readCompletion(recording);
  // The watermark is read first; the probe is the read of the table itself.
  return (
    statements.find((statement) =>
      statement.startsWith("SELECT 1 FROM public.templates"),
    ) ?? panic("the probe ran no statement")
  );
};

/** How each read of `audit_logs` in the probe's plan reaches its rows. */
const eventReads = async () => {
  const root = explainRoot(
    await client.query(`EXPLAIN (FORMAT JSON) ${await probeStatement()}`),
  );
  return scanOccurrences(root)
    .filter(({ relation }) => relation === "audit_logs")
    .map(({ index, indexCond }) => ({
      index,
      fromWindowStart: indexCond !== null && /created_at >= /u.test(indexCond),
      toWindowEnd: indexCond !== null && /created_at <= /u.test(indexCond),
    }));
};

const SEEKS_WINDOW = [
  { index: RESOURCE_INDEX, fromWindowStart: true, toWindowEnd: true },
];

// timeout: planning on the full schema can exceed the default budget.
test(
  "a probe seeks an item's events within the window by their time",
  async () => {
    expect(await eventReads()).toEqual(SEEKS_WINDOW);
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: planning on the full schema can exceed the default budget.
test(
  "a probe bounds the items it reads by an index condition on their time",
  async () => {
    // Only an index path is costed, and a few items changed after the
    // watermark, so the plan shows whether the bound reaches an index.
    await client.exec(
      `CREATE INDEX ${UPDATED_AT_INDEX} ON templates (updated_at)`,
    );
    try {
      await client.exec("SET enable_seqscan = off");
      const root = explainRoot(
        await client.query(
          `EXPLAIN (FORMAT JSON) ${await probeStatement("2026-01-09T00:00:00.000000Z")}`,
        ),
      );
      expect(
        scanOccurrences(root)
          .filter(({ relation }) => relation === "templates")
          .map(({ index, indexCond }) => ({
            index,
            bounded: indexCond !== null && /updated_at >= /u.test(indexCond),
          })),
      ).toEqual([{ index: UPDATED_AT_INDEX, bounded: true }]);
    } finally {
      await client.exec("RESET enable_seqscan");
      await client.exec(`DROP INDEX ${UPDATED_AT_INDEX}`);
    }
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: planning on the full schema can exceed the default budget.
test(
  "a probe keeps the window seek when audit_logs is scaled up",
  async () => {
    const [row] = executedRows(
      await client.query(`
        SELECT pg_restore_relation_stats(
          'schemaname', 'public', 'relname', 'audit_logs',
          'reltuples', ${SCALED_AUDIT_ROWS}::real,
          'relpages', (${SCALED_AUDIT_ROWS}::double precision
            * relpages / reltuples)::integer
        ) AS restored
        FROM pg_class WHERE oid = 'audit_logs'::regclass
      `),
    );
    if (!isRecord(row) || row["restored"] !== true) {
      panic("could not scale the audit log's statistics");
    }
    expect(await eventReads()).toEqual(SEEKS_WINDOW);
  },
  DB_TEST_TIMEOUT_MS,
);

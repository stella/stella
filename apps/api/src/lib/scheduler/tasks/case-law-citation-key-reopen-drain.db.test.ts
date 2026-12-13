import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP } from "@stll/db-load-gate/health";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import { schedulerJobs } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import reopenableIndex from "../../../db/online-migration-entries/indexes-case-law-citations-reopenable-match-key-page-idx";
import {
  createCaseLawCitationKeyReopenDrainTask,
  DRAIN_CASE_LAW_CITATION_KEY_REOPENS_TASK,
} from "./case-law-citation-key-reopen-drain";

const JOB_ID = SCHEDULER_BACKFILL_IDS.citationKeyReopens;
const index =
  reopenableIndex.values.at(0) ??
  panic("Missing reopenable citation index entry");
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: SchedulerDb;

beforeAll(async () => {
  client = await createTestPglite();
  db = asTestRaw<SchedulerDb>(drizzle({ client }));
  await db.insert(schedulerJobs).values({
    id: JOB_ID,
    task: DRAIN_CASE_LAW_CITATION_KEY_REOPENS_TASK,
    description: "Citation key scheduler fixture",
    nextRunAt: new Date("2026-12-12T12:00:00Z"),
    schedule: { type: "interval", everyMs: 60_000 },
  });
  await client.exec(`
    CREATE FUNCTION cancel_key_reopen_page() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.claim_version < NEW.claim_version AND OLD.attempts = NEW.attempts
         AND OLD.next_attempt_at = NEW.next_attempt_at AND NEW.last_failure IS NULL THEN
        RAISE EXCEPTION 'fixture canceled page' USING ERRCODE = '57014';
      END IF;
      RETURN NEW;
    END; $$;
  `);
});

afterAll(async () => await client.close());

beforeEach(async () => {
  await client.exec(`
    DROP TRIGGER IF EXISTS cancel_key_reopen_page ON case_law_citation_key_reopens;
    DROP INDEX IF EXISTS ${index.name};
    DELETE FROM case_law_citation_key_reopens;
    DELETE FROM database_backfill_states;
    DELETE FROM system_audit_runs;
    INSERT INTO case_law_citation_key_reopens (match_key, jurisdiction)
    VALUES ('31cdo/7/2020', 'CZE');
  `);
});

const installIndex = async () =>
  await client.exec(index.createSql.replace(" CONCURRENTLY", ""));
const cancelPages = async () =>
  await client.exec(`
  CREATE TRIGGER cancel_key_reopen_page BEFORE UPDATE ON case_law_citation_key_reopens
    FOR EACH ROW EXECUTE FUNCTION cancel_key_reopen_page();
`);

const queue = async () =>
  (
    await client.query(`
  SELECT match_key, claim_version, attempts, last_failure, next_attempt_at <= now() AS due
    FROM case_law_citation_key_reopens ORDER BY id
`)
  ).rows;
const checkpoint = async () =>
  (
    await client.query<{
      batch: {
        size: number;
        heldSince: number | null;
        minSizeTimeouts: number;
      };
    }>("SELECT batch FROM database_backfill_states WHERE name = $1", [JOB_ID])
  ).rows.at(0)?.batch;

const runTask = async (verdict: "normal" | "stop", messages: string[] = []) => {
  const [job] = await db.select().from(schedulerJobs);
  if (!job) {
    return panic("Missing key reopen scheduler fixture");
  }
  const task = createCaseLawCitationKeyReopenDrainTask({
    createRuntime: (options) =>
      createScriptBackfillRuntime({
        ...onSuppliedSlot(options, {
          tryAcquire: async () => true,
          release: () => {},
        }),
        readVerdict: async () => ({ kind: verdict, signals: [] }),
      }),
  });
  return await task({
    db,
    job,
    dueAt: DueSlot.of(job),
    payload: null,
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => {},
    signal: new AbortController().signal,
    logger: {
      ...logger,
      info: (message) => {
        messages.push(message);
      },
    },
  });
};

test("the scheduler leaves an event untouched until its page index is valid", async () => {
  const messages: string[] = [];
  expect((await runTask("normal", messages))?.isOk()).toBe(true);
  expect(messages).toEqual([
    "scheduler.case_law_citation_key_reopen_index_held",
  ]);
  expect(await queue()).toEqual([
    {
      match_key: "31cdo/7/2020",
      claim_version: 0,
      attempts: 0,
      last_failure: null,
      due: true,
    },
  ]);
  expect(await checkpoint()).toMatchObject({ size: 200, heldSince: null });
  await installIndex();
  expect((await runTask("normal"))?.isOk()).toBe(true);
  expect(await queue()).toEqual([]);
});

test("the scheduler reports an index hold while an existing index is invalid", async () => {
  await installIndex();
  await client.query(
    "UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)",
    [index.name],
  );
  const messages: string[] = [];
  expect((await runTask("normal", messages))?.isOk()).toBe(true);
  expect(messages).toEqual([
    "scheduler.case_law_citation_key_reopen_index_held",
  ]);
  expect(await queue()).toEqual([
    expect.objectContaining({ claim_version: 0 }),
  ]);
});

test("the scheduler keeps an empty queue quiet while the index is missing", async () => {
  await client.exec("DELETE FROM case_law_citation_key_reopens");
  const messages: string[] = [];
  expect((await runTask("normal", messages))?.isOk()).toBe(true);
  expect(messages).toEqual([]);
});

test("a governor refusal returns the claim to its due queue", async () => {
  await installIndex();
  expect((await runTask("stop"))?.isOk()).toBe(true);
  expect(await queue()).toEqual([
    {
      match_key: "31cdo/7/2020",
      claim_version: 2,
      attempts: 0,
      last_failure: null,
      due: true,
    },
  ]);
  expect(await checkpoint()).toMatchObject({ heldSince: expect.any(Number) });
});

test("a canceled SQL page shrinks the next page without consuming its claim", async () => {
  await installIndex();
  await cancelPages();
  expect((await runTask("normal"))?.isOk()).toBe(true);
  expect(await queue()).toEqual([
    {
      match_key: "31cdo/7/2020",
      claim_version: 2,
      attempts: 0,
      last_failure: null,
      due: true,
    },
  ]);
  expect((await checkpoint())?.size).toBeLessThan(200);
});

test("quarantine at minimum page size stops the run before claiming a peer", async () => {
  expect((await runTask("normal"))?.isOk()).toBe(true);
  await client.query(
    `
    UPDATE database_backfill_states
      SET batch = batch || jsonb_build_object('size', 1, 'minSizeTimeouts', $2::int)
      WHERE name = $1
  `,
    [JOB_ID, STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP],
  );
  await client.exec(`
    INSERT INTO case_law_citation_key_reopens (match_key, jurisdiction)
    VALUES ('32cdo/5/2020', 'CZE')
  `);
  await installIndex();
  await cancelPages();
  expect((await runTask("normal"))?.isOk()).toBe(true);
  expect(await checkpoint()).toMatchObject({
    size: 1,
    minSizeTimeouts: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
    heldSince: expect.any(Number),
  });
  expect(await queue()).toEqual([
    {
      match_key: "31cdo/7/2020",
      claim_version: 2,
      attempts: 1,
      last_failure: "statement-timeout",
      due: false,
    },
    {
      match_key: "32cdo/5/2020",
      claim_version: 0,
      attempts: 0,
      last_failure: null,
      due: true,
    },
  ]);
});

test("a run canceled while it claims starts no page and hands the claim back", async () => {
  await installIndex();
  const canceled = new AbortController();
  const steps: string[] = [];
  const job =
    (await db.select().from(schedulerJobs)).at(0) ??
    panic("Missing key reopen scheduler fixture");
  // The claim's own transaction is the last thing the run did before the abort.
  const claiming = asTestRaw<SchedulerDb>({
    transaction: async (work: Parameters<SchedulerDb["transaction"]>[0]) => {
      const result = await db.transaction(work);
      canceled.abort();
      return result;
    },
  });
  const task = createCaseLawCitationKeyReopenDrainTask({
    createRuntime: () =>
      asTestRaw<ReturnType<typeof createScriptBackfillRuntime>>({
        seed: async () => {},
        close: async () => {},
        step: async () => {
          steps.push("page");
          return panic("No page may start after the run is canceled");
        },
      }),
  });
  const outcome = await task({
    db: claiming,
    job,
    dueAt: DueSlot.of(job),
    payload: null,
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => {},
    signal: canceled.signal,
    logger,
  });
  expect(outcome?.isErr()).toBe(true);
  expect(steps).toEqual([]);
  expect(await queue()).toEqual([
    {
      match_key: "31cdo/7/2020",
      claim_version: 2,
      attempts: 0,
      last_failure: null,
      due: true,
    },
  ]);
});

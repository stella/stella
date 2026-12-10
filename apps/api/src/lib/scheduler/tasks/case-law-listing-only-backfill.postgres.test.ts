/**
 * The listing-only backfill on the real engine beside a writer: a writer
 * holds row locks on owed decisions while the scheduled walk runs. The walk
 * passes over the held rows, derives every other one, then waits for the
 * held rows and derives them once the writer commits. Every owed row ends
 * derived, no other column (`updated_at` included) changes, and the job
 * records its completion once.
 */

import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";

import { caseLawDecisions, schedulerJobs } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { heldSchedulerLease } from "@/api/tests/helpers/scheduler-lease";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

import {
  BACKFILL_CASE_LAW_LISTING_ONLY_TASK,
  createCaseLawListingOnlyBackfill,
} from "./case-law-listing-only-backfill";
import {
  CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID,
  CASE_LAW_LISTING_ONLY_OWED,
  readCaseLawListingOnlyBackfillCompletion,
} from "./case-law-listing-only-backfill-job";

// timeout: three pooled clients connect and seed before the lock barrier
setDefaultTimeout(60_000);
const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const JOB_ID = CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID;
const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const LISTING_ONLY = '{"_stellaPartialObservation":{"isListingOnly":true}}';
const MARKED_FALSE = '{"_stellaPartialObservation":{"isListingOnly":false}}';
/** Stored shapes, in id order; the writer holds the second and the fifth. */
const METADATA = [
  LISTING_ONLY,
  MARKED_FALSE,
  "{}",
  LISTING_ONLY,
  '{"court":"x"}',
  MARKED_FALSE,
  LISTING_ONLY,
] as const;
const HELD = new Set([1, 4]);

type DecisionSnapshot = {
  id: string;
  listingOnly: boolean | null;
  derived: boolean;
  published: boolean | null;
  publishedDerived: boolean;
  updatedAt: string;
  rest: string;
};

describe.skipIf(!databaseUrl || !runPostgresTests)(
  "listing-only backfill beside a writer (postgres)",
  () => {
    test("held rows are derived once the writer commits, and nothing else changes", async () => {
      await withGatedTestClients(
        databaseUrl ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const operator = openClient();
          const backfill = openClient();
          const writer = openClient();
          const sourceId = createSafeId<"caseLawSource">();
          const ids = METADATA.map(() => createSafeId<"caseLawDecision">());
          const held = ids.filter((_, index) => HELD.has(index));
          const heldIds: ReadonlySet<string> = new Set(held);

          /** The fixture's decisions: the columns, their derivations, the rest. */
          const snapshot = async () =>
            (
              await operator.sql.unsafe<DecisionSnapshot[]>(
                `SELECT id,
                   listing_only AS "listingOnly",
                   case_law_listing_only(metadata) AS derived,
                   published,
                   case_law_published(redacted_at, case_law_listing_only(metadata), retired_at)
                     AS "publishedDerived",
                   updated_at::text AS "updatedAt",
                   (to_jsonb(decision) - 'listing_only' - 'published')::text AS rest
                 FROM case_law_decisions decision
                 WHERE source_id = $1
                 ORDER BY id`,
                [sourceId],
              )
            ).map((row) => ({ ...row }));
          const owedCount = async () =>
            (
              await operator.sql.unsafe<{ owed: number }[]>(
                `SELECT count(*)::int AS owed FROM case_law_decisions WHERE ${CASE_LAW_LISTING_ONLY_OWED}`,
              )
            ).at(0)?.owed ?? panic("Missing owed count");
          const completion = async () =>
            await readCaseLawListingOnlyBackfillCompletion({
              query: async (query, params = []) =>
                await operator.sql.unsafe(query, [...params]),
            });
          const job = async () =>
            (
              await operator.db
                .select()
                .from(schedulerJobs)
                .where(eq(schedulerJobs.id, JOB_ID))
            ).at(0) ?? panic("Missing fixture job");

          let now = Date.parse("2026-12-10T12:00:00Z");
          const events: { event: string; status: unknown }[] = [];
          const task = createCaseLawListingOnlyBackfill({
            pageRows: 2,
            readVerdict: async () => NORMAL,
            observeStatus: () => {},
            clock: () => now++,
          });
          const runOnce = async () => {
            const stored = await job();
            const result = await task({
              db: asTestRaw<SchedulerDb>(backfill.db),
              job: stored,
              payload: stored.payload,
              dueAt: DueSlot.of(stored),
              runId: createSafeId<"schedulerJobRun">(),
              signal: new AbortController().signal,
              logger: {
                ...logger,
                info: (event, fields) => {
                  events.push({
                    event,
                    status: fields?.["listingOnly.status"],
                  });
                },
              },
              scheduleContinuation: () => {},
            });
            expect(result?.isErr()).not.toBe(true);
          };
          /** Runs until the job retires, as the scheduler's continuations would. */
          const runToRetirement = async () => {
            for (let run = 0; run < 30; run += 1) {
              // db-await-in-loop: each run is one scheduled batch, in order.
              if ((await job()).payload?.["completed"] === true) {
                return;
              }
              await runOnce();
            }
            panic("The backfill did not retire");
          };

          await operator.sql.unsafe(
            "DELETE FROM scheduler_jobs WHERE id = $1",
            [JOB_ID],
          );
          await operator.sql.unsafe(
            "DELETE FROM database_backfill_states WHERE name = $1",
            [JOB_ID],
          );
          try {
            await operator.sql.unsafe(
              "INSERT INTO case_law_sources (id, adapter_key, name) VALUES ($1, $2, 'Listing-only fixture')",
              [sourceId, `listing-only-backfill-${sourceId}`],
            );
            for (const [index, id] of ids.entries()) {
              // db-await-in-loop: inserts in id order, so the walk meets them so.
              await operator.sql.unsafe(
                `INSERT INTO case_law_decisions
                   (id, source_id, country, language, court, case_number, content_hash, metadata, updated_at)
                 VALUES ($1, $2, 'CZE', 'cs', 'Court', $3::text, md5($3::text), $4::text::jsonb,
                   '2026-01-01T00:00:00Z')`,
                [
                  id,
                  sourceId,
                  `listing-only-${String(index)}`,
                  METADATA[index],
                ],
              );
            }
            // The rows as releases before the columns stored them: only the
            // two derivations are off, so every other trigger has run.
            await operator.db.transaction(async (tx) => {
              await tx.execute(
                sql`ALTER TABLE case_law_decisions DISABLE TRIGGER case_law_decisions_zz_listing_only`,
              );
              await tx.execute(
                sql`ALTER TABLE case_law_decisions DISABLE TRIGGER case_law_decisions_zz_listing_only_published`,
              );
              await tx.execute(
                sql`UPDATE case_law_decisions SET listing_only = NULL, published = NULL WHERE source_id = ${sourceId}`,
              );
              await tx.execute(
                sql`ALTER TABLE case_law_decisions ENABLE TRIGGER case_law_decisions_zz_listing_only`,
              );
              await tx.execute(
                sql`ALTER TABLE case_law_decisions ENABLE TRIGGER case_law_decisions_zz_listing_only_published`,
              );
            });
            await operator.db.insert(schedulerJobs).values({
              id: JOB_ID,
              task: BACKFILL_CASE_LAW_LISTING_ONLY_TASK,
              description: "Listing-only backfill fixture",
              ...heldSchedulerLease("listing-only-postgres-lease"),
              nextRunAt: new Date(0),
              schedule: { type: "interval", everyMs: 300_000 },
            });

            const before = await snapshot();
            // The fixture reaches the fault: no stored decision holds a value.
            expect(before).toHaveLength(METADATA.length);
            expect(
              before.every(
                ({ listingOnly, published }) =>
                  listingOnly === null && published === null,
              ),
            ).toBeTrue();
            expect(await completion()).toEqual({
              type: "pending",
              cursor: null,
            });

            const [backfillSession] = await backfill.sql<{ pid: number }[]>`
              SELECT pg_backend_pid() AS pid`;
            const backfillPid =
              backfillSession?.pid ?? panic("Missing backfill session");
            let drive: Promise<void> | undefined;
            // A writer holds the lock its update takes on two owed decisions
            // while the walk runs.
            await writer.db.transaction(async (tx) => {
              const [holder] = await tx
                .select({ pid: sql<number>`pg_backend_pid()` })
                .from(caseLawDecisions)
                .where(inArray(caseLawDecisions.id, held))
                .for("no key update");
              const writerPid = holder?.pid ?? panic("The writer must hold");
              drive = runToRetirement();
              // The walk passes over the held rows, reaches the end, and then
              // waits for them rather than finishing.
              await waitForBlockedPid(operator.sql, {
                waitingPid: backfillPid,
                holdingPid: writerPid,
              });
              const passed = await snapshot();
              expect(
                passed
                  .filter(({ id }) => !heldIds.has(id))
                  .every(({ listingOnly }) => listingOnly !== null),
              ).toBeTrue();
              expect(
                passed
                  .filter(({ id }) => heldIds.has(id))
                  .map(({ listingOnly, published }) => ({
                    listingOnly,
                    published,
                  })),
              ).toEqual(
                held.map(() => ({ listingOnly: null, published: null })),
              );
              expect((await job()).enabled).toBeTrue();
            });
            await (drive ?? panic("The walk must have started"));

            const after = await snapshot();
            expect(after).toEqual(
              before.map((row) => ({
                ...row,
                listingOnly: row.derived,
                published: row.publishedDerived,
              })),
            );
            expect(after.map(({ updatedAt }) => updatedAt)).toEqual(
              before.map(({ updatedAt }) => updatedAt),
            );
            expect(await owedCount()).toBe(0);
            expect(await completion()).toEqual({ type: "complete" });
            expect(await job()).toMatchObject({
              enabled: false,
              payload: { completed: true },
            });
            expect(
              events.filter(({ status }) => status === "complete"),
            ).toHaveLength(1);

            // A retired job reads nothing and records nothing again.
            const settled = events.length;
            await runOnce();
            expect(events).toHaveLength(settled);
            expect(await snapshot()).toEqual(after);
          } finally {
            await operator.sql.unsafe(
              "DELETE FROM case_law_decisions WHERE source_id = $1",
              [sourceId],
            );
            await operator.sql.unsafe(
              "DELETE FROM case_law_sources WHERE id = $1",
              [sourceId],
            );
            await operator.sql.unsafe(
              "DELETE FROM scheduler_jobs WHERE id = $1",
              [JOB_ID],
            );
            await operator.sql.unsafe(
              "DELETE FROM database_backfill_states WHERE name = $1",
              [JOB_ID],
            );
          }
        },
      );
    });
  },
);

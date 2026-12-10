import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  BackfillFailedError,
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import {
  corpusIndexGenerations,
  corpusIndexProjectionRevisions,
  databaseBackfillStates,
  schedulerJobs,
  systemAuditRuns,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { supersededCorpusIndexProjectionRevisionsDeleteSql } from "@/api/lib/legal-search/corpus-index-projection-revision";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  createSweepCorpusProjectionRevisionsTask,
  SWEEP_CORPUS_PROJECTION_REVISIONS_TASK,
  sweepSupersededCorpusProjectionRevisions,
} from "./corpus-projection-revision-sweep";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresSweepTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!runPostgresSweepTests)(
  "corpus revision sweep (postgres)",
  () => {
    test("a sparse revision heap uses ordered key scans and direct tuple deletes", async () => {
      await withGatedTestClients(
        databaseUrl ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          await db.transaction(async (tx) => {
            // Shadow both tables for this connection. Dead rows stay in the
            // temporary heap and indexes for the lifetime of the transaction.
            await tx.execute(sql`
              CREATE TEMP TABLE corpus_index_generations
              (LIKE public.corpus_index_generations INCLUDING ALL) ON COMMIT DROP
            `);
            await tx.execute(sql`
              CREATE TEMP TABLE corpus_index_projection_revisions
              (LIKE public.corpus_index_projection_revisions INCLUDING ALL) ON COMMIT DROP
            `);
            await tx.execute(sql`
              INSERT INTO corpus_index_generations
                (family, generation, cluster, manifest_digest, status)
              VALUES ('case_law', 'case_law_v840329', 'q09', repeat('a', 64), 'building')
            `);
            await tx.execute(sql`
              INSERT INTO corpus_index_projection_revisions (family, generation, transaction_id)
              SELECT 'case_law', 'case_law_v840329', n FROM generate_series(1, 20000) n
            `);
            await tx.execute(sql`
              DELETE FROM corpus_index_projection_revisions WHERE transaction_id <= 19994
            `);
            await tx.execute(sql`ANALYZE corpus_index_generations`);
            await tx.execute(sql`ANALYZE corpus_index_projection_revisions`);

            const explain = async (limit: number) =>
              (
                await tx.execute(
                  sql<{ "QUERY PLAN": string }>`
                    EXPLAIN (COSTS OFF) ${supersededCorpusIndexProjectionRevisionsDeleteSql(limit)}
                  `,
                  "objects",
                )
              )
                .map((row) => row["QUERY PLAN"])
                .join("\n");
            const revisionHeapScan =
              /(?:Seq|Bitmap Heap) Scan on (?:\w+\.)?corpus_index_projection_revisions\b/u;
            expect(await explain(8)).toMatch(revisionHeapScan);

            const swept = await sweepSupersededCorpusProjectionRevisions({
              ingestionDb: async (work) => await work(tx),
              limit: 1,
              subject: createSafeId<"schedulerJobRun">(),
              signal: new AbortController().signal,
              laneWaitMs: 1000,
            });
            expect(swept.unwrap()).toEqual({ type: "deleted", deleted: 1 });
            for (const limit of [8, 10_000]) {
              const plan = await explain(limit);
              expect(plan).not.toMatch(revisionHeapScan);
              expect(plan).toContain(
                "Index Scan using corpus_index_projection_revisions_pkey on corpus_index_projection_revisions candidate",
              );
              expect(plan).not.toMatch(
                /Index (?:Only )?Scan(?: Backward)? using [^\n]+ on corpus_index_projection_revisions revision(?!\n[^\S\n]+Index Cond:)/u,
              );
              expect(plan).toMatch(
                /Tid Scan on corpus_index_projection_revisions revision|Index Scan using corpus_index_projection_revisions_pkey on corpus_index_projection_revisions revision\n[^\S\n]+Index Cond:/u,
              );
            }
          });
        },
      );
    });

    test("the latest snapshot revision and a writer committing during DELETE both survive", async () => {
      await withGatedTestClients(
        databaseUrl ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db: writer } = openClient();
          const { db: sweeper, sql: sweepConnection } = openClient();
          const { sql: observer } = openClient();
          const target = {
            family: "case_law",
            generation: "case_law_v840327",
          } as const;
          const generation = and(
            eq(corpusIndexGenerations.family, target.family),
            eq(corpusIndexGenerations.generation, target.generation),
          );
          const readRevisions = async () =>
            (
              await sweeper
                .select({ revision: corpusIndexProjectionRevisions.revision })
                .from(corpusIndexProjectionRevisions)
                .where(
                  and(
                    eq(corpusIndexProjectionRevisions.family, target.family),
                    eq(
                      corpusIndexProjectionRevisions.generation,
                      target.generation,
                    ),
                  ),
                )
                .orderBy(asc(corpusIndexProjectionRevisions.revision))
            ).map(({ revision }) => revision);
          await writer.insert(corpusIndexGenerations).values({
            ...target,
            cluster: "q09",
            manifestDigest: "a".repeat(64),
            status: "building",
          });
          const subject = createSafeId<"schedulerJobRun">();
          try {
            await writer
              .insert(corpusIndexProjectionRevisions)
              .values({ ...target, transactionId: 1 });
            const before = await readRevisions();
            expect(before).toHaveLength(2);
            const latest = before.at(-1) ?? panic("Missing committed revision");
            const oldest = before.at(0) ?? panic("Missing superseded revision");
            const [backend] = await sweepConnection<
              { pid: number }[]
            >`SELECT pg_backend_pid() AS pid`;
            const pid = backend?.pid ?? panic("Missing sweep backend");
            const writerReady = Promise.withResolvers<undefined>();
            const releaseWriter = Promise.withResolvers<undefined>();
            const writerCommit = writer.transaction(async (tx) => {
              // Force DELETE to wait after it took its statement snapshot.
              await tx.execute(sql`
                SELECT 1 FROM ${corpusIndexProjectionRevisions}
                WHERE family = ${target.family} AND generation = ${target.generation}
                  AND revision = ${oldest}
                FOR UPDATE
              `);
              const [row] = await tx
                .insert(corpusIndexProjectionRevisions)
                .values({ ...target, transactionId: 2 })
                .returning({
                  revision: corpusIndexProjectionRevisions.revision,
                });
              const revision =
                row?.revision ?? panic("Missing appended revision");
              writerReady.resolve(undefined);
              await releaseWriter.promise;
              return revision;
            });
            try {
              await Promise.race([writerReady.promise, writerCommit]);
              const swept = sweepSupersededCorpusProjectionRevisions({
                ingestionDb: async (work) =>
                  await sweeper.transaction(async (sweepTx) => {
                    await sweepTx.execute(sql`SET LOCAL ROLE stella_ingestion`);
                    return await work(sweepTx);
                  }),
                limit: 10,
                subject,
                signal: new AbortController().signal,
                laneWaitMs: 1000,
              });
              try {
                await waitForExternalState({
                  description:
                    "revision DELETE blocked on the in-flight writer",
                  read: async () => {
                    const [row] = await observer<{ blocked: boolean }[]>`
                      SELECT cardinality(pg_blocking_pids(${pid}::int)) > 0 AS blocked
                    `;
                    return row?.blocked === true;
                  },
                });
              } finally {
                releaseWriter.resolve(undefined);
                await swept;
              }
              const appended = await writerCommit;
              expect((await swept).unwrap()).toEqual({
                type: "deleted",
                deleted: 1,
              });
              expect(await readRevisions()).toEqual([latest, appended]);
            } finally {
              releaseWriter.resolve(undefined);
              await writerCommit;
            }
          } finally {
            await writer
              .update(corpusIndexGenerations)
              .set({ status: "retired" })
              .where(generation);
            await writer.delete(corpusIndexGenerations).where(generation);
          }
        },
      );
    });

    // timeout: two real PostgreSQL statement limits plus fixture and recovery checks.
    test("delete timeouts roll back, escalate a durable streak, and reset after progress", async () => {
      await withGatedTestClients(
        databaseUrl ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          const { db: ingestion, sql: sweepConnection } = openClient();
          const { sql: observer } = openClient();
          const runId = createSafeId<"schedulerJobRun">();
          const id = `corpus-revision-sweep-${runId}`;
          const [job] = await db
            .insert(schedulerJobs)
            .values({
              id,
              description: "Corpus revision sweep fixture",
              nextRunAt: new Date("2026-10-01T12:00:00Z"),
              schedule: { type: "interval", everyMs: 60_000 },
              task: SWEEP_CORPUS_PROJECTION_REVISIONS_TASK,
            })
            .returning();
          if (!job) {
            panic("The scheduler fixture was not inserted");
          }
          const recording = installRecordingLogger();
          const continuations: Date[] = [];
          const settings = async () =>
            await sweepConnection<
              {
                pid: number;
                seqscan: string;
                bitmapscan: string;
                statement_timeout: string;
                lock_timeout: string;
              }[]
            >`
            SELECT pg_backend_pid() AS pid,
              current_setting('enable_seqscan') AS seqscan,
              current_setting('enable_bitmapscan') AS bitmapscan,
              current_setting('statement_timeout') AS statement_timeout,
              current_setting('lock_timeout') AS lock_timeout
          `;
          const revisions = async () =>
            (
              await sweepConnection<{ revision: string }[]>`
                SELECT revision FROM pg_temp.corpus_index_projection_revisions ORDER BY revision
              `
            ).map(({ revision }) => revision);
          const auditRows = async () =>
            await db
              .select({ counts: systemAuditRuns.counts })
              .from(systemAuditRuns)
              .where(eq(systemAuditRuns.subject, runId));
          const checkpoint = async () => {
            const [row] = await db
              .select({ batch: databaseBackfillStates.batch })
              .from(databaseBackfillStates)
              .where(eq(databaseBackfillStates.name, id));
            return row?.batch ?? panic("Missing sweep checkpoint");
          };
          try {
            await ingestion.execute(sql`
              CREATE TEMP TABLE corpus_index_generations
              (LIKE public.corpus_index_generations INCLUDING ALL)
            `);
            await ingestion.execute(sql`
              CREATE TEMP TABLE corpus_index_projection_revisions
              (LIKE public.corpus_index_projection_revisions INCLUDING ALL)
            `);
            await ingestion.execute(sql`
              INSERT INTO pg_temp.corpus_index_generations
                (family, generation, cluster, manifest_digest, status)
              VALUES ('case_law', 'case_law_v840330', 'q09', repeat('a', 64), 'building')
            `);
            await ingestion.execute(sql`
              INSERT INTO pg_temp.corpus_index_projection_revisions (family, generation, transaction_id)
              SELECT 'case_law', 'case_law_v840330', n FROM generate_series(1, 4) n
            `);
            await ingestion.execute(sql`
              CREATE FUNCTION pg_temp.delay_sweep_delete() RETURNS trigger
              LANGUAGE plpgsql AS $$
              BEGIN
                PERFORM pg_sleep(30);
                RETURN OLD;
              END;
              $$
            `);
            await ingestion.execute(sql`
              CREATE TRIGGER delay_sweep_delete AFTER DELETE
              ON pg_temp.corpus_index_projection_revisions FOR EACH ROW
              EXECUTE FUNCTION pg_temp.delay_sweep_delete()
            `);
            const before = await revisions();
            expect(before).toHaveLength(4);
            const baselineSettings = await settings();
            const [backend] = await sweepConnection<
              { pid: number }[]
            >`SELECT pg_backend_pid() AS pid`;
            const pid = backend?.pid ?? panic("Missing sweep backend");
            const run = async () => {
              const task = createSweepCorpusProjectionRevisionsTask({
                createRuntime: (options) =>
                  createScriptBackfillRuntime({
                    ...onSuppliedSlot(options, {
                      tryAcquire: async () => true,
                      release: () => {},
                    }),
                    name: id,
                    readVerdict: async () => ({ kind: "normal", signals: [] }),
                  }),
                getIngestionDb: () => async (work) =>
                  await ingestion.transaction(work),
              });
              return await task({
                db: asTestRaw<SchedulerDb>(db),
                job,
                dueAt: DueSlot.of(job),
                payload: null,
                runId,
                scheduleContinuation: (at) => {
                  continuations.push(at);
                },
                signal: new AbortController().signal,
                logger,
              });
            };

            // The AFTER DELETE trigger delays a statement that already made
            // changes. The server statement limit must roll them all back.
            expect((await run())?.isOk()).toBe(true);
            expect(await checkpoint()).toMatchObject({
              size: 6,
              consecutiveStatementTimeouts: 1,
            });
            expect(await revisions()).toEqual(before);
            expect(await auditRows()).toEqual([]);
            expect(await settings()).toEqual(baselineSettings);

            const canceled = run();
            try {
              await waitForExternalState({
                description: "revision DELETE in its AFTER DELETE trigger",
                timeoutMs: 3000,
                read: async () => {
                  const [row] = await observer<{ sleeping: boolean }[]>`
                    SELECT wait_event = 'PgSleep' AS sleeping
                    FROM pg_stat_activity WHERE pid = ${pid}
                  `;
                  return row?.sleeping === true;
                },
              });
              const [row] = await observer<{ canceled: boolean }[]>`
                SELECT pg_cancel_backend(${pid}) AS canceled
              `;
              expect(row?.canceled).toBe(true);
            } finally {
              await canceled;
            }
            expect((await canceled)?.isErr()).toBe(true);
            expect(recording.records.map(({ message }) => message)).toContain(
              "scheduler.corpus_projection_revision_delete_operator_canceled",
            );
            expect(await checkpoint()).toMatchObject({
              consecutiveStatementTimeouts: 1,
            });
            expect(await revisions()).toEqual(before);
            expect(await auditRows()).toEqual([]);
            expect(await settings()).toEqual(baselineSettings);

            // Exercise the real next timeout at the bound without sleeping
            // for the previous 28 real statement limits in this test.
            await db.execute(sql`
              UPDATE ${databaseBackfillStates}
              SET batch = jsonb_set(batch, '{consecutiveStatementTimeouts}', '29')
              WHERE name = ${id}
            `);
            const exhausted = await run();
            expect(exhausted?.isErr()).toBe(true);
            if (exhausted?.isErr()) {
              expect(exhausted.error.cause).toBeInstanceOf(BackfillFailedError);
            }
            expect(await checkpoint()).toMatchObject({
              consecutiveStatementTimeouts: 30,
            });
            expect(await revisions()).toEqual(before);
            expect(await auditRows()).toEqual([]);
            expect(await settings()).toEqual(baselineSettings);

            await ingestion.execute(sql`
              DROP TRIGGER delay_sweep_delete ON pg_temp.corpus_index_projection_revisions
            `);
            expect((await run())?.isOk()).toBe(true);
            expect(await checkpoint()).not.toHaveProperty(
              "consecutiveStatementTimeouts",
            );
            expect(await revisions()).toEqual(before.slice(-1));
            expect(await auditRows()).toEqual([
              { counts: { deletedRevisions: 3 } },
            ]);
            expect(await settings()).toEqual(baselineSettings);
            expect(continuations).toEqual([]);
          } finally {
            recording.restore();
            await db
              .delete(databaseBackfillStates)
              .where(eq(databaseBackfillStates.name, id));
            await db.delete(schedulerJobs).where(eq(schedulerJobs.id, id));
          }
        },
      );
    }, 25_000);
  },
);

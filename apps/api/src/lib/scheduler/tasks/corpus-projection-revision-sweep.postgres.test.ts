import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import {
  corpusIndexGenerations,
  corpusIndexProjectionRevisions,
  databaseBackfillStates,
  schedulerJobs,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { supersededCorpusIndexProjectionRevisionsDeleteSql } from "@/api/lib/legal-search/corpus-index-projection-revision";
import { logger } from "@/api/lib/observability/logger";
import { getPgErrorCode } from "@/api/lib/pg-error";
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
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled || !databaseUrl)(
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
              expect(plan).toContain(
                "Tid Scan on corpus_index_projection_revisions revision",
              );
            }
          });
        },
      );
    });

    test("a sweep leaves the latest committed revision and an in-flight append intact", async () => {
      await withGatedTestClients(
        databaseUrl ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db: writer } = openClient();
          const { db: sweeper } = openClient();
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
            const appended = await writer.transaction(async (tx) => {
              const [row] = await tx
                .insert(corpusIndexProjectionRevisions)
                .values({ ...target, transactionId: 2 })
                .returning({
                  revision: corpusIndexProjectionRevisions.revision,
                });
              const pending =
                row?.revision ?? panic("The writer did not append a revision");
              const swept = await sweepSupersededCorpusProjectionRevisions({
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
              expect(swept.unwrap().type).toBe("deleted");
              expect(await readRevisions()).toEqual([latest]);
              return pending;
            });
            expect(await readRevisions()).toEqual([latest, appended]);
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

    test("a PostgreSQL statement timeout shrinks the sweep batch and yields the scheduler run", async () => {
      await withGatedTestClients(
        databaseUrl ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          const { db: ingestion } = openClient();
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
          let canceledCode: string | undefined;
          let initialSize = 0;
          try {
            const task = createSweepCorpusProjectionRevisionsTask({
              createRuntime: (options) => {
                initialSize = options.initialSize;
                return createScriptBackfillRuntime({
                  ...options,
                  name: id,
                  readVerdict: async () => ({ kind: "normal", signals: [] }),
                  slot: { tryAcquire: async () => true, release: () => {} },
                });
              },
              getIngestionDb: () => async (work) =>
                await ingestion.transaction(async (tx) => {
                  await tx.execute(sql`SET LOCAL statement_timeout = '10ms'`);
                  try {
                    await tx.execute(sql`SELECT pg_sleep(1)`);
                  } catch (error) {
                    canceledCode = getPgErrorCode(error);
                    throw error;
                  }
                  return await work(tx);
                }),
            });
            const outcome = await task({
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

            expect(canceledCode).toBe("57014");
            expect(outcome?.isOk()).toBe(true);
            expect(recording.records.map(({ message }) => message)).toContain(
              "scheduler.corpus_projection_revision_sweep_held",
            );
            expect(continuations).toEqual([]);
            const [checkpoint] = await db
              .select({
                size: sql<number>`(${databaseBackfillStates.batch}->>'size')::int`,
              })
              .from(databaseBackfillStates)
              .where(eq(databaseBackfillStates.name, id));
            expect(checkpoint?.size).toBeLessThan(initialSize);
          } finally {
            recording.restore();
            await db
              .delete(databaseBackfillStates)
              .where(eq(databaseBackfillStates.name, id));
            await db.delete(schedulerJobs).where(eq(schedulerJobs.id, id));
          }
        },
      );
    });
  },
);

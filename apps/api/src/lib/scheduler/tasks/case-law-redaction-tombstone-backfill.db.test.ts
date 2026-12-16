/**
 * Historical redaction repair must erase every readable projection in the
 * same transaction as the canonical tombstone. Runs in the nightly Postgres
 * job; skipped elsewhere.
 */

import { panic } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";
import { rejectionOf, settledWithin, WaitTimeoutError } from "@stll/test-kit";

import {
  caseLawDecisions,
  caseLawIndexJobs,
  caseLawSearchDocuments,
  caseLawSources,
  schedulerJobs,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readCaseLawVisibilityRevisionTx } from "@/api/lib/case-law/visibility-revision";
import { lockCitationGraphGate } from "@/api/lib/db/aggregate-lock";
import { errorTag } from "@/api/lib/errors/error-tag";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { heldSchedulerLease } from "@/api/tests/helpers/scheduler-lease";

import {
  BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
  backfillCaseLawRedactionTombstones,
  createRedactionTombstoneBackfill,
  REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS,
} from "./case-law-redaction-tombstone-backfill";
import { REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE } from "./case-law-redaction-tombstone-backfill-job";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law redaction tombstone backfill", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("case-law redaction tombstone backfill", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    const suffix = Bun.randomUUIDv7();
    const schedulerJobId = `test.case-law-redaction-backfill.${suffix}`;
    const leaseToken = `test-lease-${suffix}`;
    const sourceId = createSafeId<"caseLawSource">();

    beforeAll(async () => {
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: `redaction-backfill-${suffix}`,
        enabled: false,
        name: "Redaction backfill test",
      });
      await db.insert(schedulerJobs).values({
        description: "redaction repair test",
        id: schedulerJobId,
        ...heldSchedulerLease(leaseToken),
        nextRunAt: new Date("2026-08-01T00:00:00.000Z"),
        schedule: { type: "interval", everyMs: 60_000 },
        task: BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
      });
    });

    /**
     * One run: how long after its claim it asked for the next, if it did, and
     * the failure it hands the scheduler, if it failed.
     */
    const runTask = async ({
      task = backfillCaseLawRedactionTombstones,
    } = {}) => {
      const job = await db.query.schedulerJobs.findFirst({
        where: { id: { eq: schedulerJobId } },
      });
      if (!job) {
        panic("expected scheduler job");
      }
      const dueAt = DueSlot.of(job);
      const continuations: Date[] = [];
      const outcome = await task({
        db,
        job,
        payload: job.payload,
        dueAt,

        runId: createSafeId<"schedulerJobRun">(),
        scheduleContinuation: (nextRunAt) => {
          continuations.push(nextRunAt);
        },
        signal: new AbortController().signal,
        logger,
      });
      const nextRunAt = continuations.at(-1);
      return {
        backoffMs:
          nextRunAt === undefined
            ? null
            : nextRunAt.getTime() - dueAt.claimedAtDate().getTime(),
        failure: outcome.isErr() ? errorTag(outcome.error.cause) : null,
      };
    };

    cleanUp(async () => {
      await db
        .delete(schedulerJobs)
        .where(eq(schedulerJobs.id, schedulerJobId));
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    });

    test("replays v1 rows, fences projection restoration, and reaches a fixed point", async () => {
      const [decision] = await db
        .insert(caseLawDecisions)
        .values({
          caseNumber: `redaction-backfill-${suffix}`,
          country: "CZE",
          court: "Test court",
          fulltext: "text that must no longer be searchable",
          language: "cs",
          sourceRaw: "publisher payload that must be erased",
          sourceId,
        })
        .returning({ id: caseLawDecisions.id });
      if (!decision) {
        panic("expected decision row");
      }

      await db.insert(caseLawSearchDocuments).values({
        decisionId: decision.id,
        searchableText: "stale searchable text",
        title: "Stale title",
      });
      await db.insert(caseLawIndexJobs).values({
        decisionId: decision.id,
        generation: "case_law_v1",
        operation: "redact",
        status: "succeeded",
      });
      // Model a row written before the stronger inline-raw CHECK shipped.
      // Reinstall the NOT VALID constraint immediately: it fences every new
      // write while allowing this one historical violation to exercise v3.
      await db.execute(sql`
        ALTER TABLE "case_law_decisions"
        DROP CONSTRAINT "case_law_decisions_redacted_payload_erased"
      `);
      const alreadyRedacted = await (async () => {
        try {
          const [row] = await db
            .insert(caseLawDecisions)
            .values({
              caseNumber: `redaction-inline-raw-${suffix}`,
              country: "CZE",
              court: "Test court",
              language: "cs",
              redactedAt: new Date("2026-07-31T00:00:00.000Z"),
              sourceId,
              sourceRaw: "legacy inline raw payload",
            })
            .returning({ id: caseLawDecisions.id });
          return row;
        } finally {
          await db.execute(sql`
            ALTER TABLE "case_law_decisions"
            ADD CONSTRAINT "case_law_decisions_redacted_payload_erased"
            CHECK (
              "redacted_at" IS NULL
              OR (
                "fulltext" IS NULL
                AND "sections" IS NULL
                AND "document_ast" IS NULL
                AND "content_hash" IS NULL
                AND "source_raw" IS NULL
              )
            ) NOT VALID
          `);
        }
      })();
      if (!alreadyRedacted) {
        panic("expected already-redacted decision row");
      }
      // The audit row predates its compatibility trigger in production.
      await db.execute(sql`
        ALTER TABLE "case_law_index_jobs"
        DISABLE TRIGGER "case_law_index_jobs_legacy_redaction_tombstone"
      `);
      try {
        await db.insert(caseLawIndexJobs).values({
          decisionId: alreadyRedacted.id,
          generation: "case_law_v1",
          operation: "redact",
          status: "succeeded",
        });
      } finally {
        await db.execute(sql`
          ALTER TABLE "case_law_index_jobs"
          ENABLE TRIGGER "case_law_index_jobs_legacy_redaction_tombstone"
        `);
      }

      const revision = BigInt(await readCaseLawVisibilityRevisionTx(db));
      await runTask();
      expect(BigInt(await readCaseLawVisibilityRevisionTx(db))).toBeGreaterThan(
        revision,
      );

      await db.execute(sql`
        ALTER TABLE "case_law_decisions"
        VALIDATE CONSTRAINT "case_law_decisions_redacted_payload_erased"
      `);

      expect(
        await db.query.caseLawDecisions.findFirst({
          where: { id: { eq: decision.id } },
          columns: { fulltext: true, redactedAt: true, sourceRaw: true },
        }),
      ).toMatchObject({
        fulltext: null,
        redactedAt: expect.any(Date),
        sourceRaw: null,
      });
      expect(
        await db.query.caseLawDecisions.findFirst({
          where: { id: { eq: alreadyRedacted.id } },
          columns: { redactedAt: true, sourceRaw: true },
        }),
      ).toMatchObject({
        redactedAt: new Date("2026-07-31T00:00:00.000Z"),
        sourceRaw: null,
      });
      expect(
        await db
          .select({ id: caseLawSearchDocuments.decisionId })
          .from(caseLawSearchDocuments)
          .where(eq(caseLawSearchDocuments.decisionId, decision.id)),
      ).toHaveLength(0);

      const rejectedProjection = await db
        .insert(caseLawSearchDocuments)
        .values({
          decisionId: decision.id,
          searchableText: "attempted restored text",
          title: "Attempted restored title",
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(rejectedProjection).toBeInstanceOf(Error);
      expect(
        await db
          .select({ id: caseLawSearchDocuments.decisionId })
          .from(caseLawSearchDocuments)
          .where(eq(caseLawSearchDocuments.decisionId, decision.id)),
      ).toHaveLength(0);

      const [raceDecision] = await db
        .insert(caseLawDecisions)
        .values({
          caseNumber: `redaction-race-${suffix}`,
          country: "CZE",
          court: "Test court",
          fulltext: "text from a stale projection writer",
          language: "cs",
          sourceId,
        })
        .returning({ id: caseLawDecisions.id });
      if (!raceDecision) {
        panic("expected race decision row");
      }

      let markRedactionReady: (() => void) | undefined;
      let releaseRedaction: (() => void) | undefined;
      const redactionReady = new Promise<void>((resolve) => {
        markRedactionReady = resolve;
      });
      const heldRedaction = db.transaction(async (tx) => {
        await tx
          .update(caseLawDecisions)
          .set({ fulltext: null, redactedAt: new Date() })
          .where(eq(caseLawDecisions.id, raceDecision.id));
        markRedactionReady?.();
        await new Promise<void>((resolve) => {
          releaseRedaction = resolve;
        });
      });
      await redactionReady;

      const staleWriter = db
        .insert(caseLawSearchDocuments)
        .values({
          decisionId: raceDecision.id,
          searchableText: "attempted concurrent restoration",
          title: "Attempted concurrent restoration",
        })
        .then(
          () => "written" as const,
          () => "rejected" as const,
        );
      try {
        expect(
          await rejectionOf(
            settledWithin(staleWriter, {
              description: "stale writer to bypass redaction lock",
              timeoutMs: 100, // timeout: bounded window asserting stale writer stays blocked on redaction lock
            }),
          ),
        ).toBeInstanceOf(WaitTimeoutError);
      } finally {
        releaseRedaction?.();
        await heldRedaction;
      }
      expect(await staleWriter).toBe("rejected");
      expect(
        await db
          .select({ id: caseLawSearchDocuments.decisionId })
          .from(caseLawSearchDocuments)
          .where(eq(caseLawSearchDocuments.decisionId, raceDecision.id)),
      ).toHaveLength(0);

      await runTask();

      expect(
        await db.query.schedulerJobs.findFirst({
          where: { id: { eq: schedulerJobId } },
          columns: { enabled: true },
        }),
      ).toEqual({ enabled: false });
    });

    const insertAudited = async (
      ids: readonly SafeId<"caseLawDecision">[],
      state: { fulltext: string } | { fulltext: null; redactedAt: Date },
    ) => {
      await db.insert(caseLawDecisions).values(
        ids.map((id) => ({
          id,
          caseNumber: `redaction-timeout-${id}`,
          country: "CZE",
          court: "Test court",
          language: "cs",
          sourceId,
          ...state,
        })),
      );
      await db.insert(caseLawIndexJobs).values(
        ids.map((decisionId) => ({
          decisionId,
          generation: "case_law_v1",
          operation: "redact" as const,
          status: "succeeded" as const,
        })),
      );
    };

    /**
     * Three audited decisions still to repair, the job enabled to start just
     * before them: audits further back are another test's. `between` is an id
     * between the first two, for a decision audited later.
     */
    const enableOverThree = async () => {
      const [start, first, between, held, last] = Array.from(
        { length: 5 },
        () => createSafeId<"caseLawDecision">(),
      ).toSorted(compareCodeUnit);
      if (!start || !first || !between || !held || !last) {
        panic("expected decision ids");
      }
      // The ids are minted now, so audits other suites left are further
      // back. One past them (a fixed id that sorts last) would join every
      // page here: name it rather than fail on a page it changed.
      const ahead = await db
        .selectDistinct({ id: caseLawIndexJobs.decisionId })
        .from(caseLawIndexJobs)
        .where(
          and(
            eq(caseLawIndexJobs.operation, "redact"),
            sql`${caseLawIndexJobs.decisionId} > ${start}`,
          ),
        );
      if (ahead.length > 0) {
        panic(
          `Another suite left redaction audits past this suite's ids: ${ahead.map(({ id }) => id).join(", ")}`,
        );
      }
      // The audit rows predate their compatibility trigger in production.
      await db.execute(sql`
        ALTER TABLE "case_law_index_jobs"
        DISABLE TRIGGER "case_law_index_jobs_legacy_redaction_tombstone"
      `);
      try {
        await insertAudited([first, held, last], { fulltext: "text" });
      } finally {
        await db.execute(sql`
          ALTER TABLE "case_law_index_jobs"
          ENABLE TRIGGER "case_law_index_jobs_legacy_redaction_tombstone"
        `);
      }
      await db
        .update(schedulerJobs)
        .set({ enabled: true, lastError: null, payload: { cursor: start } })
        .where(eq(schedulerJobs.id, schedulerJobId));
      return { start, first, between, held, last };
    };

    const readJob = async () =>
      (await db.query.schedulerJobs.findFirst({
        where: { id: { eq: schedulerJobId } },
        columns: { enabled: true, lastError: true, payload: true },
      })) ?? panic("expected scheduler job");

    /** Run while another transaction holds what `lock` takes. */
    const whileLocked = async (
      lock: (
        tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
      ) => Promise<unknown>,
      run: () => Promise<void>,
    ) => {
      const locked = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const holder = db.transaction(async (tx) => {
        await lock(tx);
        locked.resolve(undefined);
        await release.promise;
      });
      try {
        await Promise.race([locked.promise, holder]);
        await run();
      } finally {
        release.resolve(undefined);
        await holder;
      }
    };

    /** Run while another transaction holds the decisions' rows. */
    const whileHeld = async (
      decisionIds: readonly SafeId<"caseLawDecision">[],
      run: () => Promise<void>,
    ) =>
      await whileLocked(
        async (tx) =>
          await tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(inArray(caseLawDecisions.id, decisionIds))
            .orderBy(caseLawDecisions.id)
            .for("update"),
        run,
      );

    const redactedAmong = async (ids: readonly SafeId<"caseLawDecision">[]) =>
      (
        await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(
            and(
              inArray(caseLawDecisions.id, ids),
              isNotNull(caseLawDecisions.redactedAt),
            ),
          )
          .orderBy(caseLawDecisions.id)
      ).map(({ id }) => id);

    test("a page that times out is halved, and a decision that times out alone is parked and passed", async () => {
      const { start, first, between, held, last } = await enableOverThree();
      const payloads: unknown[] = [];
      await whileHeld([held], async () => {
        // Shorter than the page's lock timeout, so the held row times out.
        const impatient = createRedactionTombstoneBackfill({
          statementTimeoutMs: 700,
        });
        while ((await readJob()).enabled && payloads.length < 20) {
          // db-await-in-loop: each run starts from the checkpoint the last one left
          await runTask({ task: impatient });
          const { payload } = await readJob();
          payloads.push(payload);
          if (payloads.length === 3) {
            // The held decision timed out in a page of two and is next, alone.
            // An audit of a lower id now would come first in a page read anew.
            expect(payload).toMatchObject({ cursor: first, carried: [held] });
            // db-await-in-loop: written once, between two runs
            await insertAudited([between], {
              fulltext: null,
              redactedAt: new Date("2026-01-01T00:00:00Z"),
            });
          }
        }
      });

      const parked = [{ decisionId: held, reason: "statement-timeout" }];
      expect(payloads).toEqual(
        [
          { cursor: start, pageSize: 1, carried: [first], parked: [] },
          { cursor: first, pageSize: 2, carried: [], parked: [] },
          { cursor: first, pageSize: 1, carried: [held], parked: [] },
          { cursor: held, pageSize: 1, carried: [], parked },
          { cursor: last, pageSize: 2, carried: [], parked },
          // The run that finds no further audit disables the job.
          { cursor: last, pageSize: 2, carried: [], parked },
        ].map((payload) => ({ ...payload, lockTimeouts: 0 })),
      );
      expect(await redactedAmong([first, held, last])).toEqual([first, last]);
    }, 60_000); // timeout: three runs each wait out a statement timeout

    test("a page turned away by a lock waits longer each time, whole, then stops the job until it is enabled again", async () => {
      const { start, first, held, last } = await enableOverThree();
      // Each run reads the clock as it starts and as it fails, a second apart.
      const spentMs = 1000;
      let nowMs = 0;
      const task = createRedactionTombstoneBackfill({
        statementTimeoutMs: REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS,
        clock: () => {
          nowMs += spentMs;
          return nowMs;
        },
      });
      const runs: unknown[] = [];
      await whileHeld([held], async () => {
        while ((await readJob()).enabled && runs.length < 20) {
          // db-await-in-loop: each run starts from the checkpoint the last one left
          const run = await runTask({ task });
          runs.push({ ...run, ...(await readJob()) });
        }
      });
      const turnedAway = (lockTimeouts: number) => ({
        cursor: start,
        pageSize: REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE,
        carried: [first, held, last],
        parked: [],
        lockTimeouts,
      });
      expect(runs).toEqual([
        ...[2, 4, 8, 16].map((minutes, index) => ({
          backoffMs: minutes * 60_000 + spentMs,
          failure: null,
          lastError: null,
          enabled: true,
          payload: turnedAway(index + 1),
        })),
        {
          backoffMs: null,
          failure: "RedactionBackfillLockTimeout",
          // On the job with the stop itself, before the scheduler's record.
          lastError: "RedactionBackfillLockTimeout",
          enabled: false,
          payload: turnedAway(5),
        },
      ]);
      expect(await redactedAmong([first, held, last])).toEqual([]);

      await db
        .update(schedulerJobs)
        .set({ enabled: true })
        .where(eq(schedulerJobs.id, schedulerJobId));
      // Enabled again, it counts anew.
      await whileHeld([held], async () => {
        expect(await runTask({ task })).toEqual({
          backoffMs: 2 * 60_000 + spentMs,
          failure: null,
        });
      });
      expect((await readJob()).payload).toEqual(turnedAway(1));
      expect(await runTask()).toEqual({ backoffMs: null, failure: null });
      expect((await readJob()).payload).toEqual({
        ...turnedAway(0),
        cursor: last,
        carried: [],
      });
      expect(await redactedAmong([first, held, last])).toEqual([
        first,
        held,
        last,
      ]);
    }, 60_000); // timeout: six runs each wait out a lock timeout

    test("lock timeouts count until the cursor advances: a halved page keeps them, a parked decision forgets them", async () => {
      const { start, first, held, last } = await enableOverThree();
      // Waits for the held row until its lock times out.
      const patient = backfillCaseLawRedactionTombstones;
      // Shorter than the page's lock timeout, so the statement times out.
      const impatient = createRedactionTombstoneBackfill({
        statementTimeoutMs: 700,
      });
      const steps = [
        { task: patient, cursor: start, carried: 3, lockTimeouts: 1 },
        { task: patient, cursor: start, carried: 3, lockTimeouts: 2 },
        { task: impatient, cursor: start, carried: 1, lockTimeouts: 2 },
        { task: patient, cursor: start, carried: 1, lockTimeouts: 3 },
        { task: impatient, cursor: first, carried: 0, lockTimeouts: 0 },
        { task: patient, cursor: first, carried: 1, lockTimeouts: 1 },
        { task: impatient, cursor: held, carried: 0, lockTimeouts: 0 },
        // The fifth lock timeout in all, the first since the cursor advanced.
        { task: patient, cursor: held, carried: 1, lockTimeouts: 1 },
        { task: impatient, cursor: last, carried: 0, lockTimeouts: 0 },
      ];
      const runs: unknown[] = [];
      await whileHeld([first, held, last], async () => {
        for (const { task } of steps) {
          // db-await-in-loop: each run starts from the checkpoint the last one left
          const { failure } = await runTask({ task });
          const { enabled, payload } = await readJob();
          runs.push({ failure, enabled, payload });
        }
      });

      expect(runs).toMatchObject(
        steps.map(({ cursor, carried, lockTimeouts }) => ({
          failure: null,
          enabled: true,
          payload: {
            cursor,
            carried: [first, held, last]
              .filter((id) => compareCodeUnit(id, cursor) > 0)
              .slice(0, carried),
            lockTimeouts,
          },
        })),
      );
      expect((await readJob()).payload).toMatchObject({
        parked: [first, held, last].map((decisionId) => ({
          decisionId,
          reason: "statement-timeout",
        })),
      });
    }, 60_000); // timeout: nine runs each wait out a lock or statement timeout

    test("a graph that stays held leaves the page to the next run and says so", async () => {
      const { start, first, held, last } = await enableOverThree();
      const recorded = installRecordingLogger();
      try {
        await whileLocked(
          async (tx) => await lockCitationGraphGate({ tx, mode: "shared" }),
          async () => {
            expect(await runTask()).toEqual({ backoffMs: null, failure: null });
          },
        );
      } finally {
        recorded.restore();
      }
      expect(recorded.at("WARN")).toMatchObject([
        {
          message: "scheduler.case_law_redaction_tombstones_graph_held",
          attributes: { "caseLawRedactionTombstones.decisions": 3 },
        },
      ]);
      expect(await readJob()).toEqual({
        enabled: true,
        lastError: null,
        payload: { cursor: start },
      });
      expect(await redactedAmong([first, held, last])).toEqual([]);

      await runTask();
      expect(await redactedAmong([first, held, last])).toEqual([
        first,
        held,
        last,
      ]);
    }, 60_000); // timeout: a run waits for the graph as long as it may
  });
}

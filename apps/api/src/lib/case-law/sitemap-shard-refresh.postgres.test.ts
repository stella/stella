/**
 * The sitemap change log against the schema the migrations build, where its
 * triggers are installed, in the shared test database other suites write to
 * at the same time: a change is consumed only by a count that sees it, a
 * writer still open through a whole run waits for the run after its commit,
 * and overlapping runs never interleave on one month.
 *
 * Each test owns its own years of one synthetic country and reads only them.
 *
 * Runs in the Postgres job; skipped elsewhere.
 */
import { panic } from "better-result";
import type { SQL as BunSql } from "bun";
import { describe, expect, test } from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { waitFor } from "@stll/test-kit";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import {
  caseLawDecisions,
  caseLawSitemapChanges,
  caseLawSitemapShards,
  caseLawSitemapTouches,
  caseLawSources,
  databaseBackfillStates,
} from "@/api/db/schema";
import { loadGateHealthConfig } from "@/api/env-online-index";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { refreshCaseLawSitemapShards } from "@/api/lib/case-law/sitemap-shard-refresh";
import { SITEMAP_ALL_BUCKET } from "@/api/lib/case-law/sitemap-shard-sql";
import {
  foldCaseLawSitemapTouches,
  SITEMAP_TOUCH_FOLD_BATCH_LIMIT,
} from "@/api/lib/case-law/sitemap-touch-fold";
import { lockCaseLawSitemapSnapshot } from "@/api/lib/db/aggregate-lock";
import { logger } from "@/api/lib/observability/logger";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { refreshCaseLawSitemapShardsTask } from "@/api/lib/scheduler/tasks/case-law-sitemap-shard-refresh";
import { createCaseLawSitemapTouchFoldTask } from "@/api/lib/scheduler/tasks/case-law-sitemap-touch-fold";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type RefreshDb = Parameters<typeof refreshCaseLawSitemapShards>[0];

/** A synthetic country no other suite writes. */
const COUNTRY = "XSM";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law sitemap change log (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("case-law sitemap change log (postgres)", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    // SAFETY: the refresh opens its transactions through the gated handle's
    // transaction surface, the same one the root pool provides.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test database stands in for the root pool
    const refreshDb = db as unknown as RefreshDb;
    const sourceId = createSafeId<"caseLawSource">();
    const decisionIds: SafeId<"caseLawDecision">[] = [];

    cleanUp(async () => {
      await db
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId));
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      await db
        .delete(caseLawSitemapShards)
        .where(eq(caseLawSitemapShards.country, COUNTRY));
      await db
        .delete(caseLawSitemapChanges)
        .where(eq(caseLawSitemapChanges.country, COUNTRY));
    });

    const insertDecisions = async (decisionDate: string, count: number) => {
      if (decisionIds.length === 0) {
        await db.insert(caseLawSources).values({
          id: sourceId,
          adapterKey: `sitemap-changes-${sourceId}`,
          name: "Sitemap change log fixture",
          enabled: false,
        });
      }
      const ids = Array.from({ length: count }, () =>
        createSafeId<"caseLawDecision">(),
      );
      decisionIds.push(...ids);
      await db.insert(caseLawDecisions).values(
        ids.map((id) => ({
          id,
          sourceId,
          sourceDocumentId: `sitemap-changes-${id}`,
          country: COUNTRY,
          court: "Sitemap change log fixture court",
          language: "xx",
          caseNumber: `sitemap-changes-${id}`,
          decisionDate,
        })),
      );
      return ids;
    };

    /** The fixture country's logged months of one year, oldest row first. */
    const loggedMonths = async (year: string) =>
      (
        await db
          .select({
            year: caseLawSitemapChanges.year,
            month: caseLawSitemapChanges.month,
          })
          .from(caseLawSitemapChanges)
          .where(eq(caseLawSitemapChanges.country, COUNTRY))
          .orderBy(asc(caseLawSitemapChanges.id))
      )
        .filter((logged) => logged.year === year)
        .map(({ month }) => `${year}/${month}`);

    /** The fixture country's listed months of one year, with their totals. */
    const listedMonths = async (year: string) =>
      (
        await db
          .select({
            year: caseLawSitemapShards.year,
            month: caseLawSitemapShards.month,
            bucket: caseLawSitemapShards.bucket,
            total: caseLawSitemapShards.total,
          })
          .from(caseLawSitemapShards)
          .where(eq(caseLawSitemapShards.country, COUNTRY))
          .orderBy(asc(caseLawSitemapShards.month))
      )
        .filter((listed) => listed.year === year)
        .map(({ month, bucket, total }) => {
          expect(bucket).toBe(SITEMAP_ALL_BUCKET);
          return `${year}/${month}:${String(total)}`;
        });

    /** One run, and whether it left a row of the fixture country logged. */
    const refreshOnce = async () => {
      const outcome = await refreshCaseLawSitemapShards(refreshDb);
      const [left] = await db
        .select({ id: caseLawSitemapChanges.id })
        .from(caseLawSitemapChanges)
        .where(eq(caseLawSitemapChanges.country, COUNTRY))
        .limit(1);
      return outcome.type === "refreshed" && left === undefined;
    };

    /**
     * Consecutive runs until one finishes with nothing of the fixture country
     * logged. A month a run has already worked waits for the next run if it
     * is logged again meanwhile (as a whole-country expansion logs it), and
     * other suites keep logging their own countries.
     */
    const refreshUntilDone = async () => {
      for (let run = 0; run < 100; run += 1) {
        // db-await-in-loop: consecutive scheduler runs, each continuing from the rows still logged
        if (await refreshOnce()) {
          return;
        }
      }
      panic("The refresh never finished");
    };

    test("the migrated triggers log one row per month per transaction", async () => {
      const ids = await insertDecisions("1901-01-15", 3);
      expect(await loggedMonths("1901")).toEqual(["1901/01"]);
      await refreshUntilDone();
      expect(await listedMonths("1901")).toEqual(["1901/01:3"]);
      expect(await loggedMonths("1901")).toEqual([]);

      await db.transaction(async (tx) => {
        await tx
          .update(caseLawDecisions)
          .set({ updatedAt: new Date("2026-01-01T00:00:00.000Z") })
          .where(inArray(caseLawDecisions.id, ids));
        await tx
          .update(caseLawDecisions)
          .set({ updatedAt: new Date("2026-01-02T00:00:00.000Z") })
          .where(inArray(caseLawDecisions.id, ids));
      });
      expect(await loggedMonths("1901")).toEqual(["1901/01"]);
      await refreshUntilDone();
      expect(await listedMonths("1901")).toEqual(["1901/01:3"]);
      expect(await loggedMonths("1901")).toEqual([]);

      await db.transaction(async (tx) => {
        await tx
          .update(caseLawDecisions)
          .set({ decisionDate: "1901-02-15" })
          .where(inArray(caseLawDecisions.id, ids.slice(0, 2)));
      });
      expect(await loggedMonths("1901")).toEqual(["1901/01", "1901/02"]);
      await refreshUntilDone();
      expect(await listedMonths("1901")).toEqual(["1901/01:1", "1901/02:2"]);
      expect(await loggedMonths("1901")).toEqual([]);
    });

    /**
     * Under the deployed roles: the ingestion role's decision write logs its
     * month through the owner-run trigger, while neither writer role can read
     * or mutate logged work directly.
     */
    test("ingestion logs through its trigger while writer roles cannot access the log", async () => {
      await insertDecisions("1905-03-15", 1);
      await refreshUntilDone();
      expect(await loggedMonths("1905")).toEqual([]);
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const session = openClient().sql;
        const id = createSafeId<"caseLawDecision">();
        decisionIds.push(id);
        await session.begin(async (tx) => {
          await tx`SET LOCAL ROLE stella_ingestion`;
          await tx`INSERT INTO case_law_decisions (id, source_id, source_document_id, country, language, court, case_number, decision_date, metadata)
            VALUES (${id}::uuid, ${sourceId}::uuid, ${`sitemap-changes-${id}`}, ${COUNTRY}, 'xx', 'Sitemap change log fixture court', ${id}, '1905-01-15', '{}'::jsonb)`;
        });
        expect(await loggedMonths("1905")).toEqual(["1905/01"]);
        // A later updated_at alone is queued as a touch through the same
        // owner-run path, without a log row.
        await session.begin(async (tx) => {
          await tx`SET LOCAL ROLE stella_ingestion`;
          await tx`UPDATE case_law_decisions SET updated_at = updated_at + interval '1 day' WHERE id = ${id}::uuid`;
        });
        expect(await loggedMonths("1905")).toEqual(["1905/01"]);
        expect(
          await db.$count(
            caseLawSitemapTouches,
            eq(caseLawSitemapTouches.decisionId, id),
          ),
        ).toBe(1);

        const refused = async (
          role: string,
          query: (tx: BunSql) => Promise<unknown>,
        ) =>
          await session
            .begin(async (tx) => {
              await tx.unsafe(`SET LOCAL ROLE ${role}`);
              await query(tx);
              return "allowed";
            })
            .catch((error: unknown) =>
              error instanceof Error ? error.message : String(error),
            );
        for (const role of ["stella_ingestion", "stella"]) {
          // db-await-in-loop: each role is probed in its own transaction
          expect(
            await refused(
              role,
              async (tx): Promise<unknown> =>
                await tx`SELECT count(*) FROM case_law_sitemap_changes`,
            ),
          ).toMatch(/permission denied/u);
          // db-await-in-loop: each role is probed in its own transaction
          expect(
            await refused(
              role,
              async (tx): Promise<unknown> =>
                await tx`INSERT INTO case_law_sitemap_changes (country, year, month) VALUES (${COUNTRY}, '1905', '02')`,
            ),
          ).toMatch(/permission denied/u);
          // db-await-in-loop: neither writer may consume the owner's pending work
          expect(
            await refused(
              role,
              async (tx): Promise<unknown> =>
                await tx`DELETE FROM case_law_sitemap_changes`,
            ),
          ).toMatch(/permission denied/u);
          // db-await-in-loop: nor read, queue or consume a touch directly
          for (const statement of [
            "SELECT count(*) FROM case_law_sitemap_touches",
            "INSERT INTO case_law_sitemap_touches (decision_id) VALUES (gen_random_uuid())",
            "DELETE FROM case_law_sitemap_touches",
          ]) {
            // db-await-in-loop: each statement is probed in its own transaction
            expect(
              await refused(
                role,
                async (tx) => await tx.unsafe<unknown>(statement),
              ),
            ).toMatch(/permission denied/u);
          }
        }
        expect(await loggedMonths("1905")).toEqual(["1905/01"]);
      });
      await refreshUntilDone();
      expect(await loggedMonths("1905")).toEqual([]);
      expect(await listedMonths("1905")).toEqual(["1905/01:1", "1905/03:1"]);
      // The month refresh leaves the touch to the fold job.
      await foldUntilEmpty();
      expect(
        await db.$count(
          caseLawSitemapTouches,
          inArray(caseLawSitemapTouches.decisionId, decisionIds),
        ),
      ).toBe(0);
    });

    test("a language-only update queues the document's sitemap month", async () => {
      const [id] = await insertDecisions("1906-01-15", 1);
      if (!id) {
        panic("Expected the language fixture decision");
      }
      await refreshUntilDone();
      expect(await loggedMonths("1906")).toEqual([]);
      const [before] = await db
        .select({ updatedAt: caseLawDecisions.updatedAt })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id));
      await db.execute(
        sql`UPDATE case_law_decisions SET language = 'en' WHERE id = ${id}::uuid`,
      );
      const [after] = await db
        .select({ updatedAt: caseLawDecisions.updatedAt })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id));
      expect(after?.updatedAt).toEqual(before?.updatedAt);
      expect(await loggedMonths("1906")).toEqual(["1906/01"]);
      await refreshUntilDone();
      expect(await loggedMonths("1906")).toEqual([]);
      expect(await listedMonths("1906")).toEqual(["1906/01:1"]);
    });

    test("a change still uncommitted through a whole run waits for the run after its commit", async () => {
      const moved =
        (await insertDecisions("1902-01-15", 2)).at(0) ??
        panic("Expected a decision to move");
      await refreshUntilDone();
      expect(await listedMonths("1902")).toEqual(["1902/01:2"]);

      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const writer = openClient();
        const opened = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const writing = writer.db.transaction(async (tx) => {
          await tx
            .update(caseLawDecisions)
            .set({ decisionDate: "1902-02-15" })
            .where(eq(caseLawDecisions.id, moved));
          opened.resolve(undefined);
          await release.promise;
        });
        await opened.promise;

        // The writer's log rows are invisible to the whole run, so nothing
        // of its change is counted or consumed.
        await refreshUntilDone();
        expect(await listedMonths("1902")).toEqual(["1902/01:2"]);

        release.resolve(undefined);
        await writing;
      });

      // Committed, logged, and not yet counted.
      expect(await loggedMonths("1902")).toEqual(["1902/01", "1902/02"]);
      await refreshUntilDone();
      expect(await loggedMonths("1902")).toEqual([]);
      expect(await listedMonths("1902")).toEqual(["1902/01:1", "1902/02:1"]);
    });

    test("overlapping runs never interleave on a month, and a change one count misses stays logged", async () => {
      await insertDecisions("1904-01-15", 1);
      await refreshUntilDone();
      expect(await listedMonths("1904")).toEqual(["1904/01:1"]);
      await insertDecisions("1904-01-16", 1);

      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        // SAFETY: the second session's refresh opens its transactions
        // through the gated handle, the same surface the root pool provides.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- second test session stands in for an overlapping run
        const runB = openClient().db as unknown as RefreshDb;
        const state = { paused: false };
        // Run A counts January and, before writing that count, waits while
        // a newer change of the month commits and run B works the log in
        // its own session.
        const dialect = new PgDialect();
        const pause = async () => {
          await insertDecisions("1904-01-17", 1);
          expect(await refreshCaseLawSitemapShards(runB)).toMatchObject({
            type: "pending",
            retry: "delayed",
          });
          const continuations: Date[] = [];
          const before = Date.now();
          await refreshCaseLawSitemapShardsTask(
            asTestRaw({
              db: runB,
              dueAt: DueSlot.of({
                nextRunAt: new Date("2000-01-01"),
                lockedAt: new Date("2000-01-01"),
              }),
              logger,
              runId: createSafeId<"schedulerJobRun">(),
              scheduleContinuation: (at: Date) => {
                continuations.push(at);
              },
              signal: new AbortController().signal,
            }),
          );
          expect(continuations).toHaveLength(1);
          expect(continuations.at(0)?.getTime()).toBeGreaterThanOrEqual(
            before + 60_000,
          );
          expect(continuations.at(0)?.getTime()).toBeLessThanOrEqual(
            Date.now() + 60_000,
          );
          // B found the month held and left it, with its newer row, alone.
          expect(await listedMonths("1904")).toEqual(["1904/01:1"]);
          expect(await loggedMonths("1904")).toEqual(["1904/01", "1904/01"]);
        };
        const runA = {
          transaction: async (work: (tx: unknown) => Promise<unknown>) =>
            await db.transaction(
              async (tx) =>
                await work(
                  new Proxy(tx, {
                    get: (target, property, receiver) =>
                      property === "execute"
                        ? async (query: SQL | string) => {
                            const result = await target.execute(query);
                            // The corpus schema lane try is plain text.
                            if (typeof query === "string") {
                              return result;
                            }
                            const rendered = dialect.sqlToQuery(query);
                            if (
                              !state.paused &&
                              rendered.sql.includes("count(*)::int AS total") &&
                              rendered.params.includes("1904-01-01")
                            ) {
                              state.paused = true;
                              await pause();
                            }
                            return result;
                          }
                        : (Reflect.get(target, property, receiver) as unknown),
                  }),
                ),
            ),
        };
        // SAFETY: forwards every transaction to the gated handle.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- interposing wrapper around the test handle
        const runADb = runA as unknown as RefreshDb;
        expect(await refreshCaseLawSitemapShards(runADb)).toMatchObject({
          type: "pending",
          retry: "delayed",
        });
        expect(state.paused).toBe(true);
      });

      // A wrote the count its snapshot saw and consumed only the row in it;
      // the change committed after A counted is still logged.
      expect(await listedMonths("1904")).toEqual(["1904/01:2"]);
      expect(await loggedMonths("1904")).toEqual(["1904/01"]);
      await refreshUntilDone();
      expect(await listedMonths("1904")).toEqual(["1904/01:3"]);
      expect(await loggedMonths("1904")).toEqual([]);
    });

    /** One fold batch in its own transaction on the given handle. */
    const foldOnce = async (handle: typeof db = db) =>
      await handle.transaction(
        async (tx) =>
          await foldCaseLawSitemapTouches(tx, SITEMAP_TOUCH_FOLD_BATCH_LIMIT),
      );

    /** Fold until nothing is queued, as consecutive fold runs would. */
    const foldUntilEmpty = async () => {
      for (let batch = 0; batch < 100; batch += 1) {
        // db-await-in-loop: consecutive governed batches, each its own transaction
        const folded = await foldOnce();
        if (folded.status === "empty") {
          return;
        }
      }
      panic("The touch queue never drained");
    };

    const queuedFor = async (id: SafeId<"caseLawDecision">) =>
      await db.$count(
        caseLawSitemapTouches,
        eq(caseLawSitemapTouches.decisionId, id),
      );

    /** The fixture month's single listed shard's last modification. */
    const listedLastModified = async (year: string) => {
      const rows = await db
        .select({ lastModifiedAt: caseLawSitemapShards.lastModifiedAt })
        .from(caseLawSitemapShards)
        .where(
          and(
            eq(caseLawSitemapShards.country, COUNTRY),
            eq(caseLawSitemapShards.year, year),
          ),
        );
      expect(rows).toHaveLength(1);
      return rows[0]?.lastModifiedAt.toISOString();
    };

    /** A listed decision with one committed forward write queued. */
    const queuedFixture = async (date: string) => {
      const [id] = await insertDecisions(date, 1);
      if (id === undefined) {
        return panic("Expected the touch fixture decision");
      }
      await db.execute(
        sql`UPDATE case_law_decisions SET updated_at = '2020-01-01T00:00:00Z'::timestamptz WHERE id = ${id}::uuid`,
      );
      await refreshUntilDone();
      await foldUntilEmpty();
      expect(await listedLastModified(date.slice(0, 4))).toBe(
        "2020-01-01T00:00:00.000Z",
      );
      await db.execute(
        sql`UPDATE case_law_decisions SET updated_at = '2030-01-01T00:00:00Z'::timestamptz WHERE id = ${id}::uuid`,
      );
      expect(await queuedFor(id)).toBe(1);
      return id;
    };

    /**
     * A writer in flight when the fold claims its decision: its insert met
     * the queued touch and queued nothing. The fold must not delete that
     * touch after reading the decision without the write.
     */
    test("a write in flight at a fold's claim keeps its decision queued until it commits", async () => {
      const id = await queuedFixture("1907-01-15");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const writer = openClient();
        const opened = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const writing = writer.db.transaction(async (tx) => {
          await tx.execute(
            sql`UPDATE case_law_decisions SET updated_at = '2031-01-01T00:00:00Z'::timestamptz WHERE id = ${id}::uuid`,
          );
          opened.resolve(undefined);
          await release.promise;
        });
        await opened.promise;
        try {
          const folded = await foldOnce();
          expect(folded).toMatchObject({ status: "folded" });
          expect(
            folded.status === "folded" ? folded.retained : 0,
          ).toBeGreaterThanOrEqual(1);
          // Held back, not folded from a read that misses the write.
          expect(await queuedFor(id)).toBe(1);
          expect(await listedLastModified("1907")).toBe(
            "2020-01-01T00:00:00.000Z",
          );
        } finally {
          release.resolve(undefined);
          await writing;
        }
      });
      await foldUntilEmpty();
      expect(await queuedFor(id)).toBe(0);
      expect(await listedLastModified("1907")).toBe("2031-01-01T00:00:00.000Z");
    });

    /**
     * A writer arriving while a fold that claimed its decision is still open
     * waits for that fold, then finds the touch deleted and queues anew.
     */
    test("a write arriving during a fold waits for it and queues a new touch", async () => {
      const id = await queuedFixture("1908-01-15");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const writer = openClient({ max: 1 });
        const probe = openClient({ max: 1 });
        const [backend] = await writer.sql<
          { pid: unknown }[]
        >`SELECT pg_backend_pid() AS pid`;
        const writerPid = Number(backend?.pid);
        let writing: Promise<unknown> | undefined;
        await db.transaction(async (tx) => {
          const folded = await foldCaseLawSitemapTouches(
            tx,
            SITEMAP_TOUCH_FOLD_BATCH_LIMIT,
          );
          expect(folded).toMatchObject({ status: "folded", retained: 0 });
          // A Bun SQL query starts when awaited, so start it without blocking.
          writing = (async () =>
            await writer.sql<unknown>`UPDATE case_law_decisions SET updated_at = '2032-01-01T00:00:00Z'::timestamptz WHERE id = ${id}::uuid`)();
          // The write waits on the fold's claim of its decision.
          await waitFor(
            async () => {
              const [state] = await probe.sql<
                { wait_event_type: unknown }[]
              >`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${writerPid}`;
              return state?.wait_event_type === "Lock" ? true : undefined;
            },
            { description: "the writer to wait on the fold's claim" },
          );
        });
        await writing;
      });
      expect(await listedLastModified("1908")).toBe("2030-01-01T00:00:00.000Z");
      expect(await queuedFor(id)).toBe(1);
      await foldUntilEmpty();
      expect(await queuedFor(id)).toBe(0);
      expect(await listedLastModified("1908")).toBe("2032-01-01T00:00:00.000Z");
    });

    test("a fold leaves the queue alone while a recount or removal holds the shard fence", async () => {
      const id = await queuedFixture("1909-01-15");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const holder = openClient({ max: 1 });
        const held = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const holding = holder.db.transaction(async (tx) => {
          await lockCaseLawSitemapSnapshot(tx);
          held.resolve(undefined);
          await release.promise;
        });
        await held.promise;
        try {
          expect(await foldOnce()).toEqual({ status: "held" });
          expect(await queuedFor(id)).toBe(1);
        } finally {
          release.resolve(undefined);
          await holding;
        }
      });
      await foldUntilEmpty();
      expect(await listedLastModified("1909")).toBe("2030-01-01T00:00:00.000Z");
    });

    test("the governed fold task drains more than one batch in a run without asking to continue", async () => {
      await foldUntilEmpty();
      const ids = await insertDecisions("1910-01-15", 5);
      await refreshUntilDone();
      await db.execute(
        sql`UPDATE case_law_decisions SET updated_at = '2033-01-01T00:00:00Z'::timestamptz WHERE id IN (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`,
      );
      expect(
        await db.$count(
          caseLawSitemapTouches,
          inArray(caseLawSitemapTouches.decisionId, ids),
        ),
      ).toBe(5);
      const resetCheckpoint = async () => {
        await db
          .delete(databaseBackfillStates)
          .where(
            eq(
              databaseBackfillStates.name,
              SCHEDULER_BACKFILL_IDS.sitemapTouches,
            ),
          );
      };
      await resetCheckpoint();
      const continuations: Date[] = [];
      try {
        const task = createCaseLawSitemapTouchFoldTask({
          // Batches of at most two: five touches need three of them.
          createRuntime: (options) =>
            createScriptBackfillRuntime({
              ...onSuppliedSlot(options, {
                tryAcquire: async () => true,
                release: () => {},
              }),
              initialSize: 2,
              config: { ...loadGateHealthConfig(), minSize: 1, maxSize: 2 },
              readVerdict: async () => ({ kind: "normal", signals: [] }),
            }),
        });
        const outcome = await task(
          asTestRaw({
            db,
            dueAt: DueSlot.of({
              nextRunAt: new Date("2000-01-01"),
              lockedAt: new Date("2000-01-01"),
            }),
            logger,
            runId: createSafeId<"schedulerJobRun">(),
            scheduleContinuation: (at: Date) => {
              continuations.push(at);
            },
            signal: new AbortController().signal,
          }),
        );
        expect(outcome === undefined || outcome.isOk()).toBe(true);
      } finally {
        await resetCheckpoint();
      }
      expect(continuations).toEqual([]);
      expect(
        await db.$count(
          caseLawSitemapTouches,
          inArray(caseLawSitemapTouches.decisionId, ids),
        ),
      ).toBe(0);
      expect(await listedLastModified("1910")).toBe("2033-01-01T00:00:00.000Z");
    });
  });
}

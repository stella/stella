/**
 * A writer of several decisions or reservations takes their rows in key
 * order, so two of them over the same rows queue and never deadlock. Run
 * against a real PostgreSQL: the rows lie on disk in the opposite order and a
 * statement may only scan the table, so a writer without its ordered lock
 * takes the highest key first. A walk that holds several decisions outside the
 * citation graph does not queue at all: its page ends before a held row.
 */
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";

import { DECISION_JUDGE_ROLE } from "@stll/case-law-ingestion-core/judges-consts";
import {
  BackfillLockWaitError,
  runBackfillPass,
} from "@stll/db-load-gate/backfill-pass";
import { waitForExternalState } from "@stll/property-testing/external-state";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawCitations,
  caseLawCorpusUploadIntents,
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawJudges,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { relinkUnmatchedDecisionJudgesPage } from "@/api/handlers/case-law/judges/decision-judges";
import { judgeNameKey } from "@/api/handlers/case-law/judges/judge-name";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import {
  lockCaseLawDecisionRowsForRemoval,
  lockCaseLawDecisionWalkPage,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  cancelCaseLawCorpusUploadIntents,
  completeCaseLawCorpusUploadIntentCleanups,
  reconcileCaseLawCorpusUploadIntents,
  releaseCaseLawCorpusUploadIntentsTx,
  reserveCaseLawCorpusUploadIntents,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { isRecord } from "@/api/lib/type-guards";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  cloneCaseLawSchema,
  dropCaseLawSchema,
  insertIngestSource,
  schemaScopedDb,
  // Not a React hook: it pins a transaction's search path to the run's copy.
  useCaseLawSchema as pinRunSchema,
} from "@/api/tests/helpers/case-law-ingest-schema";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

const databaseUrl = process.env["DATABASE_URL"];
const enabled =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" && Boolean(databaseUrl);

/** Long enough for a loaded runner; every wait ends on a state, not a timer. */
const STATE_WAIT_MS = 60_000;

const ROWS = 4;
/** The key another writer holds: some keys sort before it and one after. */
const HELD = 2;

const COURT = { country: "CZE", court: "Test Court of Appeals" } as const;
const JUDGE = "Adalbert Quill";

if (!databaseUrl || !enabled) {
  describe.skip("case-law row lock order (postgres)", () => {
    test("requires the gated PostgreSQL runner", () => {});
  });
} else {
  type Rows = {
    /** Both in key order. */
    decisionIds: readonly SafeId<"caseLawDecision">[];
    intentIds: readonly SafeId<"caseLawCorpusUploadIntent">[];
  };

  type WriterScope = Rows & {
    scopedDb: ScopedDb;
    /** Have the other writer take its row, where the case says when. */
    hold: () => Promise<void>;
  };

  type LockedTable = "decisions" | "reservations";

  type LockOrderCase = {
    writer: string;
    locks: LockedTable;
    reservations: "active" | "cleanup" | "none";
    /** Whether the other writer holds its row before this one starts. */
    heldFrom: "start" | "reclaim";
    /** Whether a row may still reference a decision the writer holds. */
    referenceable?: false;
    /**
     * `to-last`: every other decision cites the last one. `by-version`: the
     * first decision is another version of the last and cites those between.
     */
    citations?: "to-last" | "by-version";
    write: (scope: WriterScope) => Promise<unknown>;
  };

  /** Whole corpus object keys, the only ones a cleanup may put on hold. */
  const keysOf = (n: number) => {
    const document = `legal-corpus/documents/jurisdiction=CZE/00000000-0000-4000-8000-00000000000${n}/${"0".repeat(64)}`;
    return {
      textKey: `${document}/text.zst`,
      sectionsKey: `${document}/sections.json.zst`,
      astKey: `${document}/ast.json.zst`,
    };
  };

  const CASES: readonly LockOrderCase[] = [
    {
      writer: "reserving a batch's uploads",
      locks: "decisions",
      reservations: "none",
      heldFrom: "start",
      write: async ({ decisionIds, scopedDb }) =>
        (
          await reserveCaseLawCorpusUploadIntents({
            scopedDb,
            reservations: decisionIds.map((decisionId, n) => ({
              decisionId,
              contentHash: "0".repeat(64),
              packKey: null,
              written: { ...keysOf(n), contentHash: "0".repeat(64) },
              origin: "transfer",
            })),
          })
        ).unwrap(),
    },
    {
      writer: "releasing a batch's reservations",
      locks: "reservations",
      reservations: "active",
      heldFrom: "start",
      write: async ({ intentIds, scopedDb }) => {
        await scopedDb(async (tx) => {
          await releaseCaseLawCorpusUploadIntentsTx(tx, intentIds);
        });
      },
    },
    {
      writer: "cancelling the reservations of several decisions",
      locks: "reservations",
      reservations: "active",
      heldFrom: "start",
      write: async ({ decisionIds, scopedDb }) =>
        await scopedDb(
          async (tx) =>
            await cancelCaseLawCorpusUploadIntents({ tx, decisionIds }),
        ),
    },
    {
      writer: "completing several cleanups",
      locks: "reservations",
      reservations: "cleanup",
      heldFrom: "start",
      write: async ({ intentIds, scopedDb }) => {
        await completeCaseLawCorpusUploadIntentCleanups({
          intentIds,
          scopedDb,
        });
      },
    },
    {
      writer: "the cleanup worker dropping what it reclaimed",
      locks: "reservations",
      reservations: "cleanup",
      heldFrom: "reclaim",
      write: async ({ hold, scopedDb }) => {
        const store = startFakeS3();
        let claimed = false;
        try {
          const result = await reconcileCaseLawCorpusUploadIntents({
            limit: ROWS,
            // The claim commits first; the other writer comes in between it
            // and the transaction that drops what it claimed.
            scopedDb: async (work) => {
              if (claimed) {
                await hold();
              }
              claimed = true;
              return await scopedDb(work);
            },
            signal: new AbortController().signal,
          });
          expect(result).toEqual({ claimed: ROWS, cleaned: ROWS });
        } finally {
          store.stop();
        }
      },
    },
    {
      writer: "a removal of several decisions",
      locks: "decisions",
      reservations: "none",
      heldFrom: "start",
      // It may delete the rows, so a new reference to one waits for it.
      referenceable: false,
      write: async ({ decisionIds, scopedDb }) =>
        await runExclusiveCitationGraphTransaction(
          scopedDb,
          async (tx) =>
            await lockCaseLawDecisionRowsForRemoval({
              tx,
              decisionIds: decisionIds.toReversed(),
            }),
        ),
    },
    {
      writer: "a removal of one decision the others cite",
      locks: "decisions",
      reservations: "none",
      heldFrom: "start",
      citations: "to-last",
      write: async ({ decisionIds, scopedDb }) =>
        await runExclusiveCitationGraphTransaction(
          scopedDb,
          async (tx) =>
            await lockCaseLawDecisionRowsForRemoval({
              tx,
              decisionIds: decisionIds.slice(-1),
            }),
        ),
    },
    {
      writer: "a removal of one version while another cites the rest",
      locks: "decisions",
      reservations: "none",
      heldFrom: "start",
      citations: "by-version",
      write: async ({ decisionIds, scopedDb }) =>
        await runExclusiveCitationGraphTransaction(
          scopedDb,
          async (tx) =>
            await lockCaseLawDecisionRowsForRemoval({
              tx,
              decisionIds: decisionIds.slice(-1),
            }),
        ),
    },
  ];

  const sortedIds = <T extends string>(mint: () => T): T[] =>
    Array.from({ length: ROWS }, mint).toSorted((left, right) =>
      left < right ? -1 : 1,
    );

  /** One judge and one reservation per decision, stored highest key first. */
  const storeRows = async (
    scopedDb: ScopedDb,
    sourceId: SafeId<"caseLawSource">,
    {
      citations,
      reservations,
    }: Pick<LockOrderCase, "citations" | "reservations">,
  ): Promise<Rows> => {
    const decisionIds = sortedIds(() => createSafeId<"caseLawDecision">());
    const intentIds = sortedIds(() =>
      createSafeId<"caseLawCorpusUploadIntent">(),
    );
    const downwards = decisionIds.map((_, n) => ROWS - 1 - n);
    const past = new Date(0);
    const nth = <T>(ids: readonly T[], n: number): T =>
      ids.at(n) ?? panic("No such row");
    await scopedDb(async (tx) => {
      await tx.insert(caseLawDecisions).values(
        downwards.map((n) => ({
          ...COURT,
          id: nth(decisionIds, n),
          sourceId,
          caseNumber: `No. 77-${n}`,
          ...(citations === "by-version" && n === 0
            ? { language: "cs" }
            : { language: "en" }),
          ...(citations === "by-version" && (n === 0 || n === ROWS - 1)
            ? { languageGroupKey: "lock-order" }
            : {}),
        })),
      );
      await tx.insert(caseLawDecisionJudges).values(
        downwards.map((n) => ({
          decisionId: nth(decisionIds, n),
          nameAsPrinted: JUDGE,
          nameKey: judgeNameKey(JUDGE),
          role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
          position: 0,
        })),
      );
      await tx.insert(caseLawJudges).values({
        ...COURT,
        fullName: JUDGE,
        nameKey: judgeNameKey(JUDGE),
      });
      if (citations === "to-last") {
        await tx.insert(caseLawCitations).values(
          decisionIds.slice(0, -1).map((citingDecisionId) => ({
            citingDecisionId,
            citedDecisionId: nth(decisionIds, ROWS - 1),
            citationText: `No. 77-${ROWS - 1}`,
            resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
          })),
        );
      }
      if (citations === "by-version") {
        await tx.insert(caseLawCitations).values(
          decisionIds.slice(1, -1).map((citedDecisionId, between) => ({
            citingDecisionId: nth(decisionIds, 0),
            citedDecisionId,
            citationText: `No. 77-${between + 1}`,
            resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
          })),
        );
      }
      if (reservations === "none") {
        return;
      }
      await tx.insert(caseLawCorpusUploadIntents).values(
        downwards.map((n) => {
          const { astKey, sectionsKey, textKey } = keysOf(n);
          return {
            id: nth(intentIds, n),
            decisionId: nth(decisionIds, n),
            textS3Key: textKey,
            normalizedS3Key: sectionsKey,
            astS3Key: astKey,
            ...(reservations === "active"
              ? {
                  status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
                  leaseExpiresAt: new Date("2100-01-01T00:00:00Z"),
                }
              : {
                  status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
                  leaseExpiresAt: past,
                  nextCleanupAt: past,
                }),
          };
        }),
      );
    });
    return { decisionIds, intentIds };
  };

  const backendPid = async (
    tx: Pick<Transaction, "execute">,
  ): Promise<number> => {
    const row = executedRows(
      await tx.execute(sql`SELECT pg_catalog.pg_backend_pid() AS pid`),
    ).at(0);
    return isRecord(row) && typeof row["pid"] === "number"
      ? row["pid"]
      : panic("pg_backend_pid returned no pid");
  };

  /** Which of these rows no transaction holds, by their place in key order. */
  const freeRows = async (
    tx: Transaction,
    { decisionIds, intentIds }: Rows,
    table: LockedTable,
  ): Promise<number[]> => {
    const lock = { skipLocked: true } as const;
    switch (table) {
      case "decisions": {
        const free = await tx
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, [...decisionIds]))
          .for("update", lock);
        return free.map(({ id }) => decisionIds.indexOf(id));
      }
      case "reservations": {
        const free = await tx
          .select({ id: caseLawCorpusUploadIntents.id })
          .from(caseLawCorpusUploadIntents)
          .where(inArray(caseLawCorpusUploadIntents.id, [...intentIds]))
          .for("update", lock);
        return free.map(({ id }) => intentIds.indexOf(id));
      }
      default:
        table satisfies never;
        return panic("Unhandled table");
    }
  };

  /**
   * Which decisions a foreign key can be checked against now. A precedent
   * citation needs more: the statistics trigger takes the cited row.
   */
  const referenceableRows = async (
    tx: Transaction,
    { decisionIds }: Rows,
  ): Promise<number[]> => {
    const referenceable = await tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(inArray(caseLawDecisions.id, [...decisionIds]))
      .for("key share", { skipLocked: true });
    return referenceable
      .map(({ id }) => decisionIds.indexOf(id))
      .toSorted((left, right) => left - right);
  };

  const heldRowSql = ({ decisionIds, intentIds }: Rows, table: LockedTable) => {
    switch (table) {
      case "decisions":
        return sql`SELECT 1 FROM ${caseLawDecisions} WHERE ${caseLawDecisions.id} = ${decisionIds.at(HELD)} FOR UPDATE`;
      case "reservations":
        return sql`SELECT 1 FROM ${caseLawCorpusUploadIntents} WHERE ${caseLawCorpusUploadIntents.id} = ${intentIds.at(HELD)} FOR UPDATE`;
      default:
        table satisfies never;
        return panic("Unhandled table");
    }
  };

  type HeldRun = {
    rows: Rows;
    /** The writer's transactions, which may only scan a table. */
    scopedDb: ScopedDb;
    writerPid: () => number | null;
    observe: ScopedDb;
    /** Have the other writer take its row; it keeps it until `release`. */
    hold: () => Promise<void>;
    heldBy: Promise<number>;
    /** End the other writer's transaction. */
    release: () => Promise<void>;
  };

  /** One run over a copy of the tables, with the rows a case stores. */
  const withHeldRow = async (
    stored: Pick<LockOrderCase, "citations" | "locks" | "reservations">,
    work: (run: HeldRun) => Promise<void>,
  ): Promise<void> =>
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const admin = openClient({ max: 1 });
      const writing = openClient({ max: 1 });
      const other = openClient({ max: 1 });
      const observer = openClient({ max: 1 });
      const schemaName = `lock_order_${Bun.randomUUIDv7().replaceAll("-", "")}`;
      await cloneCaseLawSchema(admin.db, schemaName);
      const released = Promise.withResolvers<undefined>();
      const held = Promise.withResolvers<number>();
      const holding: { done: Promise<number> | null } = { done: null };
      const release = async () => {
        released.resolve(undefined);
        await holding.done;
      };
      try {
        const adminDb = schemaScopedDb(admin.db, schemaName);
        const sourceId = createSafeId<"caseLawSource">();
        await insertIngestSource(adminDb, sourceId);
        const rows = await storeRows(adminDb, sourceId, stored);
        let writerPid: number | null = null;
        await work({
          rows,
          hold: async () => {
            holding.done ??= schemaScopedDb(
              other.db,
              schemaName,
            )(async (tx) => {
              const pid = await backendPid(tx);
              await tx.execute(heldRowSql(rows, stored.locks));
              held.resolve(pid);
              await released.promise;
              return pid;
            });
            await Promise.race([held.promise, holding.done]);
          },
          heldBy: held.promise,
          release,
          scopedDb: async (run) =>
            await writing.db.transaction(async (tx) => {
              await pinRunSchema(tx, schemaName);
              await tx.execute(
                sql`SELECT set_config('enable_indexscan', 'off', true), set_config('enable_indexonlyscan', 'off', true), set_config('enable_bitmapscan', 'off', true)`,
              );
              writerPid = await backendPid(tx);
              return await run(tx);
            }),
          writerPid: () => writerPid,
          observe: schemaScopedDb(observer.db, schemaName),
        });
      } finally {
        try {
          await release();
        } finally {
          await dropCaseLawSchema(admin.db, schemaName);
        }
      }
    });

  describe("case-law row lock order (postgres)", () => {
    for (const lockCase of CASES) {
      const { referenceable = true, heldFrom, locks, write, writer } = lockCase;
      test(`${writer} takes its rows in key order`, async () => {
        await withHeldRow(lockCase, async (run) => {
          const { hold, observe, release, rows, scopedDb, writerPid } = run;
          if (heldFrom === "start") {
            await hold();
          }
          const outcome = Result.tryPromise({
            try: async () => await write({ ...rows, scopedDb, hold }),
            catch: (cause) => cause,
          });
          const holderPid = await Promise.race([
            run.heldBy,
            outcome.then((ended) =>
              panic("The writer ended before the row was held", ended),
            ),
          ]);
          await waitForExternalState({
            description: "the writer waits for the held row",
            timeoutMs: STATE_WAIT_MS,
            read: async () =>
              await observe(async (tx) => {
                const row = executedRows(
                  await tx.execute(
                    sql`SELECT ${holderPid}::int = ANY(pg_catalog.pg_blocking_pids(${writerPid()}::int)) AS waiting`,
                  ),
                ).at(0);
                return isRecord(row) && row["waiting"] === true;
              }),
          });

          // It holds every key below the one it waits for and none above.
          expect(
            await observe(async (tx) => await freeRows(tx, rows, locks)),
          ).toEqual([ROWS - 1]);
          if (locks === "decisions") {
            expect(
              await observe(async (tx) => await referenceableRows(tx, rows)),
            ).toEqual(
              referenceable
                ? rows.decisionIds.map((_, n) => n).toSpliced(HELD, 1)
                : [ROWS - 1],
            );
          }

          await release();
          expect((await outcome).isOk()).toBe(true);
        });
      }, 120_000); // timeout: waits up to STATE_WAIT_MS for the writer to block, plus cloning and dropping the tables
    }

    const DECISIONS_ONLY = {
      locks: "decisions",
      reservations: "none",
    } as const;

    test("a walk's page ends before the first row it writes that another writer holds", async () => {
      await withHeldRow(DECISIONS_ONLY, async ({ hold, rows, scopedDb }) => {
        await hold();
        const page = rows.decisionIds.map((id) => ({ id }));
        const walk = async (from: number, writes: (n: number) => boolean) =>
          await scopedDb(
            async (tx) =>
              await lockCaseLawDecisionWalkPage({
                tx,
                page: page.slice(from),
                writes: ({ id }) => writes(rows.decisionIds.indexOf(id)),
              }),
          );
        const upToHeld = {
          type: "walked" as const,
          rows: page.slice(0, HELD),
        };
        // Each answers while the row is held, so none waited for it.
        expect(await walk(0, () => true)).toEqual(upToHeld);
        expect(await walk(0, (n) => n === HELD)).toEqual(upToHeld);
        expect(await walk(0, (n) => n !== HELD)).toEqual({
          type: "walked",
          rows: page,
        });
        expect(await walk(HELD, () => true)).toEqual({ type: "held" });
        expect(await walk(ROWS, () => true)).toEqual({
          type: "walked",
          rows: [],
        });
      });
    }, 120_000); // timeout: clones and drops the case-law tables

    test("linking unmatched judges passes over no decision another writer holds", async () => {
      await withHeldRow(
        DECISIONS_ONLY,
        async ({ hold, release, rows, scopedDb }) => {
          // A page held at its first decision rejects, as the pass's step
          // does in the roster import.
          const link = async (after: SafeId<"caseLawDecision"> | null) => {
            const page = await scopedDb(
              async (tx) =>
                await relinkUnmatchedDecisionJudgesPage(tx, {
                  ...COURT,
                  after,
                  size: ROWS,
                }),
            );
            if (page.isErr()) {
              throw page.error;
            }
            return page.value;
          };
          const before = rows.decisionIds.at(HELD - 1) ?? panic("No such row");
          await hold();
          expect(await link(null)).toEqual({
            linked: HELD,
            cursor: before,
            done: false,
          });
          // A pass that meets only the held row gives up at its bound.
          let now = 0;
          const pass = await runBackfillPass({
            step: async () => {
              const page = await link(before);
              return { done: page.done, sleepMs: 0, value: page };
            },
            clock: () => now,
            sleep: async (milliseconds) => {
              now += milliseconds;
              await Promise.resolve();
            },
            maxLockWaitMs: 5000,
            log: () => undefined,
          });
          expect(pass.isErr() && pass.error).toBeInstanceOf(
            BackfillLockWaitError,
          );
          await release();
          expect(await link(before)).toEqual({
            linked: ROWS - HELD,
            cursor: rows.decisionIds.at(-1) ?? null,
            done: true,
          });
        },
      );
    }, 120_000); // timeout: clones and drops the case-law tables
  });
}

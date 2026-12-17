import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import { compareCodeUnit } from "@stll/collation";
import { chunk } from "@stll/concurrency/chunk";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitations,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawRemovalReconciliationItems,
  caseLawSources,
  caseLawWithdrawalHolds,
} from "@/api/db/schema";
import { refreshDecisionCitationStats } from "@/api/handlers/case-law/decisions/citation-stats";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import {
  detachSupplement,
  lockSupplementTarget,
} from "@/api/handlers/case-law/ingestion/supplement-composition";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import {
  lockActiveCorpusProjectionSourceTx,
  reconcileCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { isLockWaitRefusal } from "@/api/lib/pg-error";
import { REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill";
import {
  type GatedTestClientScope,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";
import {
  explainRoot,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/**
 * The longest the removal of a decision 5,000 others cite may take, whole.
 * It measured 6.6 s on a loaded machine; about nine times that leaves room
 * for a busy runner, and still fails a removal that takes minutes.
 */
const LANDMARK_REMOVAL_LIMIT_MS = 60_000;

type Client = ReturnType<GatedTestClientScope["openClient"]>;

const backendPid = async (tx: Transaction) => {
  const pid = (
    await tx.execute(sql`SELECT pg_backend_pid() AS pid`, "objects")
  ).at(0)?.["pid"];
  return typeof pid === "number" ? pid : panic("Missing backend pid");
};

/** Each transaction on its own client; the first one's backend is reported. */
const scopedDbOf = (
  client: Client,
  onFirst?: (pid: number) => void,
): ScopedDb => {
  let first = true;
  return async (run) =>
    await client.db.transaction(async (raw) => {
      const tx = testTransaction(raw);
      if (first) {
        first = false;
        onFirst?.(await backendPid(tx));
      }
      return await run(tx);
    });
};

const sweepRaw = async () => ({
  type: "swept" as const,
  legacy: "none" as const,
});

/** A redaction that retains its recovery, as a publisher removal runs one. */
const retainingRedaction = async ({
  decisionId,
  scopedDb,
  lockSource = lockActiveCorpusProjectionSourceTx,
}: {
  decisionId: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
  lockSource?: typeof lockActiveCorpusProjectionSourceTx;
}) =>
  await redactCaseLawDecision({
    reason: "takedown",
    decisionId,
    scopedDb,
    sweepRaw,
    lockSource,
    prepareSupplementHolders: async () => Result.ok(undefined),
  });

/**
 * Hold the first redaction just after its projection fence shares the
 * source: the point at which, were the source not already held
 * exclusively, its later removal lock would upgrade a shared lock while
 * its decision rows are held, and wait on whoever else shares the source.
 */
const pausedAfterProjectionFence = () => {
  const paused = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  let first = true;
  const lockSource: typeof lockActiveCorpusProjectionSourceTx = async (
    tx,
    subject,
  ) => {
    const locked = await lockActiveCorpusProjectionSourceTx(tx, subject);
    if (first) {
      first = false;
      paused.resolve(undefined);
      await release.promise;
    }
    return locked;
  };
  return { lockSource, paused: paused.promise, release };
};

const expectRedacted = (
  outcome: Awaited<ReturnType<typeof redactCaseLawDecision>>,
) => {
  if (Result.isError(outcome)) {
    throw outcome.error;
  }
  expect(outcome.value.type).toBe("redacted");
};

if (!databaseUrl || !enabled) {
  describe.skip("case-law source lock order under erasure (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  const withSource = async (
    run: (fixture: {
      openClient: GatedTestClientScope["openClient"];
      sourceId: SafeId<"caseLawSource">;
      decisionIds: readonly [
        SafeId<"caseLawDecision">,
        SafeId<"caseLawDecision">,
      ];
    }) => Promise<void>,
  ) =>
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      // Lock waits are the point; the observer releases them, never a
      // server deadline that can fire while the test is descheduled.
      const open: typeof openClient = (options) =>
        openClient({ connection: { statement_timeout: 0 }, ...options });
      const owner = openClient();
      const sourceId = createSafeId<"caseLawSource">();
      const decisionIds = [
        createSafeId<"caseLawDecision">(),
        createSafeId<"caseLawDecision">(),
      ] as const;
      await owner.db.insert(caseLawSources).values(
        caseLawSourceRow({
          id: sourceId,
          adapterKey: `lock-order-${sourceId}`,
          name: "Lock order fixture source",
        }),
      );
      try {
        await owner.db.insert(caseLawDecisions).values(
          decisionIds.map((id, index) => ({
            id,
            sourceId,
            sourceDocumentId: `lock-order-${index}`,
            country: "CZE",
            court: "Lock order fixture court",
            language: "cs",
            caseNumber: `lock-order-${id}`,
            fulltext: `payload ${index}`,
          })),
        );
        await owner.db.insert(caseLawDecisionSourceIdentities).values(
          decisionIds.map((decisionId, index) => ({
            sourceId,
            sourceDocumentId: `lock-order-${index}`,
            decisionId,
          })),
        );
        await run({ openClient: open, sourceId, decisionIds });
      } finally {
        await owner.db
          .delete(caseLawRemovalReconciliationItems)
          .where(eq(caseLawRemovalReconciliationItems.sourceId, sourceId));
        await owner.db
          .delete(caseLawDecisionSourceIdentities)
          .where(
            inArray(caseLawDecisionSourceIdentities.decisionId, decisionIds),
          );
        await owner.db
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId));
        await owner.db
          .delete(caseLawSources)
          .where(eq(caseLawSources.id, sourceId));
      }
    });

  describe("case-law source lock order under erasure (postgres)", () => {
    test("two redactions of one source's decisions serialize on the graph, neither deadlocking", async () => {
      await withSource(async ({ openClient, decisionIds: [first, second] }) => {
        const observer = openClient();
        const firstPid = Promise.withResolvers<number>();
        const secondPid = Promise.withResolvers<number>();
        const held = pausedAfterProjectionFence();
        const firstRedaction = retainingRedaction({
          decisionId: first,
          scopedDb: scopedDbOf(openClient(), firstPid.resolve),
          lockSource: held.lockSource,
        });
        await held.paused;
        const secondRedaction = retainingRedaction({
          decisionId: second,
          scopedDb: scopedDbOf(openClient(), secondPid.resolve),
        });
        try {
          // The second waits for the graph the first holds, before it takes
          // the source or a decision.
          await waitForBlockedPid(observer.sql, {
            waitingPid: await secondPid.promise,
            holdingPid: await firstPid.promise,
          });
        } finally {
          held.release.resolve(undefined);
        }
        expectRedacted(await firstRedaction);
        expectRedacted(await secondRedaction);
        expect(
          await observer.db
            .select({ redactedAt: caseLawDecisions.redactedAt })
            .from(caseLawDecisions)
            .where(inArray(caseLawDecisions.id, [first, second])),
        ).toEqual([
          { redactedAt: expect.any(Date) },
          { redactedAt: expect.any(Date) },
        ]);
      });
    }, 30_000); // timeout: two serialized redactions on separate clients, each waiting on the other's commit

    test("a redaction waits for a statistics refresh of a decision citing it, neither deadlocking", async () => {
      await withSource(async ({ openClient, decisionIds: [cited, citing] }) => {
        const observer = openClient();
        await observer.db.insert(caseLawCitations).values({
          citingDecisionId: citing,
          citedDecisionId: cited,
          citationText: "lock order fixture",
          resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
        });
        const refreshPid = Promise.withResolvers<number>();
        const proceed = Promise.withResolvers<undefined>();
        // A holder of the citing row that takes its stripe next.
        const refresh = openClient().db.transaction(async (raw) => {
          const tx = testTransaction(raw);
          const pid = await backendPid(tx);
          await tx.execute(
            sql`SELECT id FROM case_law_decisions WHERE id = ${citing}::uuid FOR NO KEY UPDATE`,
          );
          refreshPid.resolve(pid);
          await proceed.promise;
          await refreshDecisionCitationStats({ tx, decisionId: citing });
        });
        const holdingPid = await refreshPid.promise;
        const redactionPid = Promise.withResolvers<number>();
        const redaction = retainingRedaction({
          decisionId: cited,
          scopedDb: scopedDbOf(openClient(), redactionPid.resolve),
        });
        try {
          // Were the redaction to unpublish the cited decision first, it
          // would wait here holding the stripe the refresh takes next.
          await waitForBlockedPid(observer.sql, {
            waitingPid: await redactionPid.promise,
            holdingPid,
          });
        } finally {
          proceed.resolve(undefined);
        }
        await refresh;
        expectRedacted(await redaction);
        expect(
          await observer.db
            .select({ cited: caseLawCitations.citedDecisionId })
            .from(caseLawCitations)
            .where(eq(caseLawCitations.citingDecisionId, citing)),
        ).toEqual([{ cited: null }]);
      });
    }, 30_000); // timeout: a refresh and a redaction on separate clients, the redaction waiting on the refresh's commit

    test("a supplement standing beside a decision under redaction moves only after it, and is withheld for the decision that held it", async () => {
      await withSource(
        async ({ openClient, sourceId, decisionIds: [judgment, row] }) => {
          const observer = openClient();
          const docket = {
            sourceId,
            court: "Lock order fixture court",
            caseNumber: `lock-order-${judgment}`,
            language: "cs",
          };
          // The row's supplement, held by the judgment while its row stands.
          await observer.db.insert(caseLawDecisionSupplements).values({
            ...docket,
            sourceDocumentId: "lock-order-1",
            kind: DECISION_SUPPLEMENT_KIND.REASONS,
            judgmentDecisionTypes: [],
            documentAst: EMPTY_AST,
            sourceHash: "lock-order-supplement",
            metadata: {},
            decisionId: judgment,
            mergedSourceHash: "lock-order-supplement",
            observedAt: new Date("2026-01-01T00:00:00.000Z"),
          });
          try {
            const redactionPid = Promise.withResolvers<number>();
            const held = pausedAfterProjectionFence();
            const redaction = retainingRedaction({
              decisionId: judgment,
              scopedDb: scopedDbOf(openClient(), redactionPid.resolve),
              lockSource: held.lockSource,
            });
            await held.paused;
            // Past the redaction's read of the supplements beside the
            // judgment: a placement moves this one off it, under its docket.
            const moverPid = Promise.withResolvers<number>();
            const mover = openClient().db.transaction(async (raw) => {
              const tx = testTransaction(raw);
              moverPid.resolve(await backendPid(tx));
              await lockSupplementTarget(tx, docket);
              return await detachSupplement(tx, {
                sourceId,
                sourceDocumentId: "lock-order-1",
                decisionId: judgment,
              });
            });
            // Either the move commits at once, or it waits for the redaction.
            const blocked = waitForBlockedPid(observer.sql, {
              waitingPid: await moverPid.promise,
              holdingPid: await redactionPid.promise,
            })
              .then(() => "waited" as const)
              // swallow-ok: a wait that never sees the block reads as not-waited, which the moverWaited assertion below refuses
              .catch(() => "not-waited" as const);
            const first = await Promise.race([
              mover.then(() => "moved" as const),
              blocked,
            ]).finally(() => {
              held.release.resolve(undefined);
            });
            expectRedacted(await redaction);
            const detached = await mover;
            await blocked;
            const moverWaited = first === "waited";
            const withheld = (
              await observer.db
                .select({ at: caseLawDecisions.textWithdrawnAt })
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.id, row))
            ).at(0)?.at;
            // The redaction holds the docket from before its read: the move
            // waits for it, and finds the supplement gone with the judgment.
            expect({
              moverWaited,
              detached,
              withheld: withheld !== null && withheld !== undefined,
            }).toEqual({ moverWaited: true, detached: false, withheld: true });
            expect(
              await observer.db
                .select({
                  ownerDecisionId: caseLawWithdrawalHolds.ownerDecisionId,
                  state: caseLawWithdrawalHolds.state,
                })
                .from(caseLawWithdrawalHolds)
                .where(eq(caseLawWithdrawalHolds.decisionId, row)),
            ).toEqual([{ ownerDecisionId: judgment, state: "refused" }]);
          } finally {
            await observer.db
              .delete(caseLawWithdrawalHolds)
              .where(eq(caseLawWithdrawalHolds.decisionId, row));
            await observer.db
              .delete(caseLawDecisionSupplements)
              .where(eq(caseLawDecisionSupplements.sourceId, sourceId));
          }
        },
      );
    }, 30_000); // timeout: a redaction and a placement on separate clients, the placement waiting on the redaction's commit

    test("a decision 5,000 others cite is removed within the statement timeout, its rows found by index", async () => {
      await withSource(async ({ openClient, sourceId, decisionIds }) => {
        const [landmark] = decisionIds;
        const { db: owner } = openClient();
        const citing = Array.from({ length: 5000 }, () =>
          createSafeId<"caseLawDecision">(),
        );
        // 100,000 citations among others, so the landmark's are the small part
        // of the table they are in a full corpus and the planner picks as it
        // does there.
        const unrelated = Array.from({ length: 5000 }, () =>
          createSafeId<"caseLawDecision">(),
        );
        const unrelatedPerDecision = 20;
        for (const page of chunk([...citing, ...unrelated], 1000)) {
          // db-await-in-loop: one statement cannot bind every row's values
          await owner.insert(caseLawDecisions).values(
            page.map((id) => ({
              id,
              sourceId,
              country: "CZE",
              court: "Lock order fixture court",
              language: "cs",
              languageGroupKey: `lock-order-${id}`,
              caseNumber: `lock-order-${id}`,
              fulltext: "payload",
            })),
          );
        }
        const edges = [
          ...citing.map((id) => ({ citing: id, cited: landmark })),
          ...unrelated.flatMap((id, index) =>
            Array.from({ length: unrelatedPerDecision }, (_, step) => ({
              citing: id,
              cited:
                unrelated.at(index - step - 1) ?? panic("Missing decision"),
            })),
          ),
        ];
        for (const page of chunk(edges, 5000)) {
          // db-await-in-loop: one statement cannot bind every row's values
          await owner.insert(caseLawCitations).values(
            page.map((edge) => ({
              citingDecisionId: edge.citing,
              citedDecisionId: edge.cited,
              citationText: "landmark fixture",
              resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
            })),
          );
        }
        await owner.execute(sql`ANALYZE case_law_decisions`);
        await owner.execute(sql`ANALYZE case_law_citations`);

        // Every statement of the removal runs under this timeout.
        const connection = {
          statement_timeout: REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS,
        };
        const captured: { query: string; params: unknown[] }[] = [];
        const locker = openClient({
          connection,
          logger: {
            logQuery: (query, params) => {
              captured.push({ query, params });
            },
          },
        });
        await locker.db.transaction(async (raw) => {
          await lockCaseLawDecisionRowsForRemoval({
            tx: testTransaction(raw),
            decisionIds: [landmark],
          });
        });
        const lock =
          captured.find(({ query }) => query.includes("WITH removed AS")) ??
          panic("The removal took no row lock");
        const plan = explainRoot(
          await locker.sql.unsafe(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${lock.query}`,
            lock.params,
          ),
        );
        // The landmark and the 5,000 that cite it.
        expect(plan["Actual Rows"]).toBe(citing.length + 1);
        const scans = scanOccurrences(plan).filter(({ relation }) =>
          ["case_law_decisions", "case_law_citations"].includes(relation),
        );
        expect(scans.length).toBeGreaterThan(0);
        expect(scans.filter(({ nodeType }) => nodeType === "Seq Scan")).toEqual(
          [],
        );

        const serverMs = async () =>
          Number(
            (
              await owner.execute(
                sql`SELECT extract(epoch FROM clock_timestamp()) * 1000 AS ms`,
                "objects",
              )
            ).at(0)?.["ms"],
          );
        const startedMs = await serverMs();
        expectRedacted(
          await retainingRedaction({
            decisionId: landmark,
            scopedDb: scopedDbOf(openClient({ connection })),
          }),
        );
        const removalMs = Math.round((await serverMs()) - startedMs);
        const lockMs = plan["Actual Total Time"];
        console.info("landmark-removal", JSON.stringify({ lockMs, removalMs }));
        // The server ends any statement past the timeout, which would have
        // failed the removal; the whole of it has a limit of its own.
        expect(lockMs).toBeLessThan(connection.statement_timeout);
        expect(removalMs).toBeLessThan(LANDMARK_REMOVAL_LIMIT_MS);

        expect(
          await owner.$count(
            caseLawCitations,
            eq(caseLawCitations.citedDecisionId, landmark),
          ),
        ).toBe(0);
        expect(
          await owner.$count(
            caseLawCitations,
            inArray(
              caseLawCitations.citingDecisionId,
              owner
                .select({ id: caseLawDecisions.id })
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.sourceId, sourceId)),
            ),
          ),
        ).toBe(edges.length);
      });
    }, 480_000); // timeout: 10,000 decisions and 105,000 citations are written through the production triggers, then one removal clears 5,000 links

    test("a removal locks its rows in id order and leaves its neighbours open to references", async () => {
      await withSource(async ({ openClient, decisionIds }) => {
        const [low, high] = decisionIds.toSorted(compareCodeUnit);
        if (low === undefined || high === undefined) {
          panic("Missing decisions");
        }
        const observer = openClient();
        await observer.db.insert(caseLawCitations).values({
          citingDecisionId: low,
          citedDecisionId: high,
          citationText: "lock mode fixture",
          resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
        });
        /** Whether another transaction could take the row in this mode now. */
        const isOpen = async (
          decisionId: SafeId<"caseLawDecision">,
          mode: "KEY SHARE" | "NO KEY UPDATE",
        ) => {
          const taken = await Result.tryPromise({
            try: async () =>
              await observer.db.execute(
                sql`SELECT id FROM case_law_decisions WHERE id = ${decisionId}::uuid FOR ${sql.raw(mode)} NOWAIT`,
              ),
            catch: (cause: unknown) => cause,
          });
          if (taken.isErr() && !isLockWaitRefusal(taken.error)) {
            throw taken.error;
          }
          return taken.isOk();
        };
        const locker = openClient();
        for (const { removed, neighbour } of [
          { removed: low, neighbour: high },
          { removed: high, neighbour: low },
        ]) {
          // db-await-in-loop: one removal's locks are let go before the next
          await locker.db.transaction(async (raw) => {
            await lockCaseLawDecisionRowsForRemoval({
              tx: testTransaction(raw),
              decisionIds: [removed],
            });
            expect({
              removed: await isOpen(removed, "KEY SHARE"),
              neighbour: await isOpen(neighbour, "KEY SHARE"),
              neighbourWrite: await isOpen(neighbour, "NO KEY UPDATE"),
            }).toEqual({
              removed: false,
              neighbour: true,
              neighbourWrite: false,
            });
          });

          // With the lower row held, the removal waits there and has not
          // taken the higher one, whichever of the two it removes.
          const heldPid = Promise.withResolvers<number>();
          const release = Promise.withResolvers<undefined>();
          const holder = openClient().db.transaction(async (raw) => {
            const tx = testTransaction(raw);
            const pid = await backendPid(tx);
            await tx.execute(
              sql`SELECT id FROM case_law_decisions WHERE id = ${low}::uuid FOR NO KEY UPDATE`,
            );
            heldPid.resolve(pid);
            await release.promise;
          });
          const holdingPid = await heldPid.promise;
          const waitingPid = Promise.withResolvers<number>();
          const waiter = locker.db.transaction(async (raw) => {
            const tx = testTransaction(raw);
            waitingPid.resolve(await backendPid(tx));
            await lockCaseLawDecisionRowsForRemoval({
              tx,
              decisionIds: [removed],
            });
          });
          try {
            await waitForBlockedPid(observer.sql, {
              waitingPid: await waitingPid.promise,
              holdingPid,
            });
            expect(await isOpen(high, "NO KEY UPDATE")).toBe(true);
          } finally {
            release.resolve(undefined);
          }
          await holder;
          await waiter;
        }
      });
    }, 30_000); // timeout: two removals on separate clients, each waiting on a held row

    test("a projection repair of a decision under redaction waits for it, neither deadlocking", async () => {
      await withSource(async ({ openClient, decisionIds: [decisionId] }) => {
        const observer = openClient();
        const redactionPid = Promise.withResolvers<number>();
        const held = pausedAfterProjectionFence();
        const redaction = retainingRedaction({
          decisionId,
          scopedDb: scopedDbOf(openClient(), redactionPid.resolve),
          lockSource: held.lockSource,
        });
        await held.paused;
        const repairPid = Promise.withResolvers<number>();
        const repair = openClient().db.transaction(async (raw) => {
          const tx = testTransaction(raw);
          repairPid.resolve(await backendPid(tx));
          return await reconcileCorpusProjectionDesiredStateTx(tx, {
            family: "case_law",
            entityId: decisionId,
          });
        });
        try {
          // The repair shares the source and then locks the decision; it
          // waits at the source. Were the source only shared by the
          // redaction, the repair would wait at the decision instead, and
          // the redaction's later exclusive source lock would wait on it.
          await waitForBlockedPid(observer.sql, {
            waitingPid: await repairPid.promise,
            holdingPid: await redactionPid.promise,
          });
        } finally {
          held.release.resolve(undefined);
        }
        expectRedacted(await redaction);
        const repaired = await repair;
        expect(Result.isOk(repaired)).toBe(true);
      });
    }, 30_000); // timeout: a redaction and a repair on separate clients, the repair waiting on the redaction's commit
  });
}

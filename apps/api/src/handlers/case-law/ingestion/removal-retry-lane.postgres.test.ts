/**
 * Publisher removal retries have a dedicated durable lane. Run only
 * against the migrated Postgres test database; skipped elsewhere.
 */
import { panic, Result } from "better-result";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { and, eq, getTableName, isNull, sql } from "drizzle-orm";
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawReconciliationItems,
  caseLawRemovalReconciliationItems,
  caseLawSources,
  publishedCaseLawDecisions,
  RECONCILIATION_ITEM_STATUS,
  schedulerJobs,
} from "@/api/db/schema";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { probeUkFclRemoval } from "@/api/handlers/case-law/ingestion/adapters/uk-fcl-removal";
import { getIngestionStatus } from "@/api/handlers/case-law/ingestion/get";
import {
  reconcilePublisherRemovals,
  REMOVAL_RETRY_PER_KIND_BUDGET,
} from "@/api/handlers/case-law/ingestion/removal-reconciliation";
import type { PublisherRemovalRead } from "@/api/handlers/case-law/ingestion/removal-reconciliation";
import { REMOVAL_RECONCILIATION_CONFIG_KEY } from "@/api/handlers/case-law/ingestion/source-controls";
import { redactCaseLawDecisionWithSupplementHolders } from "@/api/handlers/case-law/ingestion/supplement-erasure";
import { removePublisherDecision } from "@/api/handlers/case-law/publisher-removal";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockCaseLawRemovalSource } from "@/api/lib/db/aggregate-lock";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { CaseLawRawSweepOutcome } from "@/api/lib/legal-search/case-law-raw-sweeps";
import { selectDueReconciliationItems } from "@/api/lib/legal-search/reconciliation-store";
import {
  REMOVAL_PENDING_REASON,
  REMOVAL_RETRY_KIND,
  removalRetryPayloadSchema,
} from "@/api/lib/legal-search/removal-reconciliation-state";
import type { RemovalCheckpoint } from "@/api/lib/legal-search/removal-reconciliation-state";
import {
  clearOwnedErasureRecoveryTx,
  persistRemovalOutcomeTx,
  retainClaimedErasureTx,
  selectDueErasureSources,
} from "@/api/lib/legal-search/removal-reconciliation-store";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  createReconcileClaimedErasuresTask,
  RECONCILE_CLAIMED_ERASURES_TASK,
} from "@/api/lib/scheduler/tasks/case-law-publisher-removals";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  elapsePublisherHold,
  readDatabaseNowMs,
  readStoredPublisherHold,
} from "@/api/tests/helpers/publisher-hold";
import { publisherRefusalFixture } from "@/api/tests/helpers/publisher-read";
import { publisherRemovalProbe } from "@/api/tests/helpers/publisher-removal-probe";
import { createTestFetch, withTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const testFetchState = createTestFetch();

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const FIXED_NOW = new Date("2026-10-27T12:00:00.000Z");

if (!databaseUrl || !runPostgresTests) {
  describe.skip("publisher removal retry lane (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("publisher removal retry lane (postgres)", () => {
    const { db, sql: observer } = openGatedTestDatabase(databaseUrl);
    const ingestionDb = createIngestionDb(markRlsDatabase(db));
    const scopedDb: ScopedDb = async (callback) => await ingestionDb(callback);
    const sourceIds: SafeId<"caseLawSource">[] = [];

    afterEach(async () => {
      for (const sourceId of sourceIds.splice(0)) {
        await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      }
    });

    const insertSource = async (
      sourceId: SafeId<"caseLawSource">,
      adapterKey = `removal-retry-${sourceId}`,
    ) => {
      sourceIds.push(sourceId);
      await db.insert(caseLawSources).values(
        caseLawSourceRow({
          id: sourceId,
          adapterKey,
          name: "Publisher removal retry test source",
          config: {
            [REMOVAL_RECONCILIATION_CONFIG_KEY]: { status: "enabled" },
          },
        }),
      );
    };

    const insertDecision = async (options: {
      id: SafeId<"caseLawDecision">;
      sourceId: SafeId<"caseLawSource">;
      sourceDocumentId: string | null;
      ordinal: string;
    }) =>
      await db.insert(caseLawDecisions).values({
        id: options.id,
        sourceId: options.sourceId,
        sourceDocumentId: options.sourceDocumentId,
        caseNumber: `[2024] UKSC ${options.ordinal}`,
        country: "GBR",
        court: "UKSC",
        language: "en",
        fulltext: "decision text",
      });

    const setCheckpoint = async (
      sourceId: SafeId<"caseLawSource">,
      checkpoint: RemovalCheckpoint,
    ) =>
      await db
        .update(caseLawSources)
        .set({ removalCheckpoint: checkpoint })
        .where(eq(caseLawSources.id, sourceId));

    const reconcile = async ({
      sourceId,
      now,
      probe,
      remove,
    }: {
      sourceId: SafeId<"caseLawSource">;
      now: Date;
      probe: ReturnType<typeof publisherRemovalProbe>;
      remove?: Parameters<typeof reconcilePublisherRemovals>[0]["remove"];
    }) =>
      await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId,
        signal: AbortSignal.timeout(10_000),
        now: () => now,
        probe,
        ...(remove === undefined ? {} : { remove }),
      });

    /** The stored hold's end, after a refusal that asked for two hours. */
    const twoHourHoldEnd = async (
      sourceId: SafeId<"caseLawSource">,
      refusedFrom: number,
    ) => {
      const untilMs =
        (await readStoredPublisherHold({ db, sourceId })) ??
        panic("Expected a hold");
      expect(untilMs).toBeGreaterThanOrEqual(refusedFrom + 2 * 3_600_000);
      expect(untilMs).toBeLessThan(refusedFrom + 2 * 3_600_000 + 60_000);
      return new Date(untilMs);
    };

    const makeRemove =
      (
        sweepRaw: (
          decisionId: SafeId<"caseLawDecision">,
        ) => Promise<CaseLawRawSweepOutcome>,
      ) =>
      async (options: Parameters<typeof removePublisherDecision>[0]) =>
        await removePublisherDecision({
          ...options,
          redact: async (redactOptions) =>
            await redactCaseLawDecisionWithSupplementHolders({
              ...redactOptions,
              redactDecision: async (decisionOptions) =>
                await redactCaseLawDecision({
                  ...decisionOptions,
                  sweepRaw: async ({ decisionId }) =>
                    await sweepRaw(decisionId),
                }),
            }),
        });

    test.each(["publisher-discovery", "claimed-erasures"] as const)(
      "accepted erasures complete without a probe in %s",
      async (mode) => {
        const sourceId = createSafeId<"caseLawSource">();
        const decisionId = createSafeId<"caseLawDecision">();
        await insertSource(sourceId);
        await insertDecision({
          id: decisionId,
          sourceId,
          sourceDocumentId: "manual/1",
          ordinal: "manual",
        });
        await db
          .update(caseLawSources)
          .set({
            config: {},
            removalCheckpoint: {
              status: "paused",
              resumeAt: "2099-01-01T00:00:00.000Z",
              resume: null,
            },
          })
          .where(eq(caseLawSources.id, sourceId));
        await db
          .update(caseLawDecisions)
          .set({ redactedAt: FIXED_NOW, fulltext: null })
          .where(eq(caseLawDecisions.id, decisionId));
        await db.insert(caseLawRemovalReconciliationItems).values({
          sourceId,
          decisionId,
          kind: REMOVAL_RETRY_KIND.ERASURE,
          payload: {
            type: "pending",
            operation: "erase",
            decisionId,
            reason: REMOVAL_PENDING_REASON.STORES_PENDING,
            evidence: {
              type: "existing-redaction",
              decisionId,
              sourceId,
              sourceDocumentId: "manual/1",
              sourceObservedAt: null,
              sourceObservationOrder: null,
              observedAt: FIXED_NOW.toISOString(),
            },
          },
          nextAttemptAt: FIXED_NOW,
          lastAttemptAt: FIXED_NOW,
          lastError: REMOVAL_PENDING_REASON.STORES_PENDING,
        });
        const pendingId = createSafeId<"caseLawDecision">();
        await insertDecision({
          id: pendingId,
          sourceId,
          sourceDocumentId: "publisher/2",
          ordinal: "pending",
        });
        await db.insert(caseLawRemovalReconciliationItems).values({
          sourceId,
          decisionId: pendingId,
          kind: REMOVAL_RETRY_KIND.ERASURE,
          payload: {
            type: "pending",
            operation: "erase",
            decisionId: pendingId,
            reason: REMOVAL_PENDING_REASON.PUBLISHER_ABSENT,
            evidence: {
              type: "publisher-absence",
              decisionId: pendingId,
              sourceId,
              sourceDocumentId: "publisher/2",
              sourceObservedAt: null,
              sourceObservationOrder: null,
              observedAt: FIXED_NOW.toISOString(),
              absence: "publisher-typed-absence",
            },
          },
          nextAttemptAt: new Date(FIXED_NOW.getTime() - 1000),
          lastAttemptAt: FIXED_NOW,
          lastError: REMOVAL_PENDING_REASON.PUBLISHER_ABSENT,
        });
        expect(
          await selectDueErasureSources({
            scopedDb,
            after: null,
            now: FIXED_NOW,
            limit: 1,
          }),
        ).toEqual([{ id: sourceId }]);
        expect(
          await selectDueErasureSources({
            scopedDb,
            after: sourceId,
            now: FIXED_NOW,
            limit: 1,
          }),
        ).toEqual([]);
        let erased = 0;
        const run = async (
          options: Parameters<typeof reconcilePublisherRemovals>[0],
        ) =>
          await reconcilePublisherRemovals({
            ...options,
            now: () => FIXED_NOW,
            remove: makeRemove(async () => {
              erased++;
              return { type: "swept", legacy: "none" };
            }),
          });
        if (mode === "publisher-discovery") {
          expect(
            (
              await run({
                publisherGate: getPublisherRequestGate(),
                scopedDb,
                sourceId,
                signal: AbortSignal.timeout(10_000),
              })
            ).unwrap().retried,
          ).toBe(1);
        } else {
          const jobId = `erasure-retry-${sourceId}`;
          const job = (
            await db
              .insert(schedulerJobs)
              .values({
                id: jobId,
                task: RECONCILE_CLAIMED_ERASURES_TASK,
                schedule: { type: "interval", everyMs: 60_000 },
                nextRunAt: FIXED_NOW,
                lockedAt: FIXED_NOW,
                lockedBy: "erasure-fixture",
                lockedUntil: new Date(FIXED_NOW.getTime() + 60_000),
              })
              .returning()
          ).at(0);
          if (job === undefined) {
            throw new Error("Missing erasure retry job");
          }
          const task = createReconcileClaimedErasuresTask({
            publisherGate: getPublisherRequestGate(),
            scopedDb,
            reconcile: run,
            createRuntime: (options) =>
              createScriptBackfillRuntime({
                ...options,
                readVerdict: async () => ({ kind: "normal", signals: [] }),
              }),
          });
          const continuations: Date[] = [];
          try {
            const result = await task(
              asTestRaw<Parameters<typeof task>[0]>({
                db,
                job,
                payload: job.payload,
                dueAt: DueSlot.of(job),
                runId: createSafeId<"schedulerJobRun">(),
                signal: AbortSignal.timeout(10_000),
                logger,
                scheduleContinuation: (at: Date) => continuations.push(at),
              }),
            );
            expect(result?.isOk()).toBe(true);
            // One due source is a whole lap: no cursor, no further run.
            expect(continuations).toEqual([]);
            expect(
              (
                await db
                  .select({ payload: schedulerJobs.payload })
                  .from(schedulerJobs)
                  .where(eq(schedulerJobs.id, jobId))
              ).at(0)?.payload,
            ).toBeNull();
          } finally {
            await db.delete(schedulerJobs).where(eq(schedulerJobs.id, jobId));
          }
        }
        expect(erased).toBe(1);
        expect(
          await db.$count(
            caseLawRemovalReconciliationItems,
            eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
          ),
        ).toBe(1);
        expect(
          (
            await db
              .select({ fulltext: caseLawDecisions.fulltext })
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, pendingId))
          ).at(0)?.fulltext,
        ).toBe("decision text");
        expect(
          await selectDueErasureSources({
            scopedDb,
            after: null,
            now: FIXED_NOW,
            limit: 1,
          }),
        ).toEqual([]);
      },
    );

    test("a claimed retry that stays pending keeps its accepted claim", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      const decisionId = createSafeId<"caseLawDecision">();
      await insertSource(sourceId);
      await insertDecision({
        id: decisionId,
        sourceId,
        sourceDocumentId: "pending/1",
        ordinal: "pending",
      });
      await db
        .update(caseLawDecisions)
        .set({ redactedAt: FIXED_NOW, fulltext: null })
        .where(eq(caseLawDecisions.id, decisionId));
      await scopedDb(
        async (tx) =>
          await retainClaimedErasureTx(tx, {
            sourceId,
            decisionId,
            now: FIXED_NOW,
            evidence: {
              type: "existing-redaction",
              sourceId,
              decisionId,
              sourceDocumentId: "pending/1",
              sourceObservationOrder: null,
              sourceObservedAt: null,
              observedAt: FIXED_NOW.toISOString(),
            },
          }),
      );
      const pending = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId,
        mode: "claimed-erasures",
        now: () => FIXED_NOW,
        signal: AbortSignal.timeout(10_000),
        remove: async () => Result.ok({ type: "pending" }),
      });
      expect(pending.unwrap().retried).toBe(1);
      expect(
        (
          await db
            .select({ payload: caseLawRemovalReconciliationItems.payload })
            .from(caseLawRemovalReconciliationItems)
            .where(eq(caseLawRemovalReconciliationItems.decisionId, decisionId))
        ).at(0)?.payload,
      ).toMatchObject({ claim: "accepted" });
      // The next tests ask which source is due first.
      await db
        .delete(caseLawRemovalReconciliationItems)
        .where(eq(caseLawRemovalReconciliationItems.decisionId, decisionId));
    });

    test("a claimed retry classifies a restored decision without a publisher probe", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      const decisionId = createSafeId<"caseLawDecision">();
      await insertSource(sourceId);
      await insertDecision({
        id: decisionId,
        sourceId,
        sourceDocumentId: "restored/1",
        ordinal: "restored",
      });
      await db
        .update(caseLawSources)
        .set({ config: {} })
        .where(eq(caseLawSources.id, sourceId));
      await db
        .update(caseLawDecisions)
        .set({
          fulltext: "Restored decision",
          sourceObservationOrder: 2n,
        })
        .where(eq(caseLawDecisions.id, decisionId));
      await scopedDb(
        async (tx) =>
          await retainClaimedErasureTx(tx, {
            sourceId,
            decisionId,
            now: FIXED_NOW,
            evidence: {
              type: "existing-redaction",
              sourceId,
              decisionId,
              sourceDocumentId: "restored/1",
              sourceObservationOrder: null,
              sourceObservedAt: null,
              observedAt: FIXED_NOW.toISOString(),
            },
          }),
      );
      expect(
        (
          await db
            .select({ payload: caseLawRemovalReconciliationItems.payload })
            .from(caseLawRemovalReconciliationItems)
            .where(eq(caseLawRemovalReconciliationItems.decisionId, decisionId))
        ).at(0)?.payload,
      ).toMatchObject({ claim: "accepted" });
      const retryNow = new Date(FIXED_NOW.getTime() + 60_000);
      expect(
        await selectDueErasureSources({
          scopedDb,
          after: null,
          now: retryNow,
          limit: 1,
        }),
      ).toEqual([{ id: sourceId }]);
      let erasures = 0;
      const outcome = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId,
        mode: "claimed-erasures",
        now: () => retryNow,
        signal: AbortSignal.timeout(10_000),
        remove: makeRemove(async () => {
          erasures++;
          return { type: "swept", legacy: "none" };
        }),
      });
      expect(outcome.unwrap()).toMatchObject({ retried: 1, nextRetryAt: null });
      expect(erasures).toBe(0);
      expect(
        (
          await db
            .select({ fulltext: caseLawDecisions.fulltext })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, decisionId))
        ).at(0)?.fulltext,
      ).toBe("Restored decision");
      expect(
        (
          await db
            .select({ payload: caseLawRemovalReconciliationItems.payload })
            .from(caseLawRemovalReconciliationItems)
            .where(eq(caseLawRemovalReconciliationItems.decisionId, decisionId))
        ).at(0)?.payload,
      ).toMatchObject({ type: "superseded" });
      expect(
        await selectDueErasureSources({
          scopedDb,
          after: null,
          now: retryNow,
          limit: 1,
        }),
      ).toEqual([]);
    });

    test("an erasure owner retires its recovery only in turn with a retry that holds the removal source", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      const decisionId = createSafeId<"caseLawDecision">();
      await insertSource(sourceId);
      await insertDecision({
        id: decisionId,
        sourceId,
        sourceDocumentId: "owned-recovery/1",
        ordinal: "owned-recovery",
      });
      const evidence = {
        type: "existing-redaction",
        sourceId,
        decisionId,
        sourceDocumentId: "owned-recovery/1",
        sourceObservationOrder: null,
        sourceObservedAt: null,
        observedAt: FIXED_NOW.toISOString(),
      } as const;
      const owned = await scopedDb(
        async (tx) =>
          await retainClaimedErasureTx(tx, {
            sourceId,
            decisionId,
            now: FIXED_NOW,
            evidence,
          }),
      );
      if (owned.type !== "owned") {
        panic("A first claim owns its recovery item");
      }
      const item = (
        await db
          .select({
            id: caseLawRemovalReconciliationItems.id,
            attempts: caseLawRemovalReconciliationItems.attempts,
            payload: caseLawRemovalReconciliationItems.payload,
          })
          .from(caseLawRemovalReconciliationItems)
          .where(eq(caseLawRemovalReconciliationItems.id, owned.id))
      ).at(0);
      if (item === undefined) {
        panic("The claim retained its recovery item");
      }
      const payload = v.parse(removalRetryPayloadSchema, item.payload);
      const backendPid = async (tx: Transaction) => {
        const pid = (
          await tx.execute(sql`SELECT pg_backend_pid() AS pid`, "objects")
        ).at(0)?.["pid"];
        return typeof pid === "number" ? pid : panic("Missing backend pid");
      };

      // A retry worker took the same due item: it holds the source, as it
      // does between reading the item and writing its next revision.
      const held = Promise.withResolvers<number>();
      const release = Promise.withResolvers<undefined>();
      const worker = db.transaction(async (tx) => {
        await lockCaseLawRemovalSource({ tx, sourceId });
        held.resolve(await backendPid(tx));
        await release.promise;
        return await persistRemovalOutcomeTx(tx, {
          sourceId,
          decisionId,
          now: FIXED_NOW,
          origin: {
            type: "retry",
            item: {
              id: item.id,
              attempts: item.attempts,
              decisionId,
              payload,
            },
          },
          outcome: {
            type: "pending",
            operation: "erase",
            claim: "accepted",
            evidence,
            reason: REMOVAL_PENDING_REASON.STORES_PENDING,
          },
        });
      });
      const workerPid = await held.promise;
      const owner = Promise.withResolvers<number>();
      const cleared = db.transaction(async (tx) => {
        owner.resolve(await backendPid(tx));
        await clearOwnedErasureRecoveryTx(tx, owned);
      });
      // The owner's clear waits for the worker; unlocked, it would delete
      // the item between the worker's read and its write.
      const ownerPid = await owner.promise;
      try {
        await waitForBlockedPid(observer, {
          waitingPid: ownerPid,
          holdingPid: workerPid,
        });
      } finally {
        release.resolve(undefined);
      }
      expect(await worker).toBe(true);
      await cleared;

      // The worker's revision stands: the clear retired nothing it no
      // longer owned, and the item kept its identity.
      expect(
        await db
          .select({
            id: caseLawRemovalReconciliationItems.id,
            attempts: caseLawRemovalReconciliationItems.attempts,
          })
          .from(caseLawRemovalReconciliationItems)
          .where(eq(caseLawRemovalReconciliationItems.decisionId, decisionId)),
      ).toEqual([{ id: owned.id, attempts: owned.attempts + 1 }]);
    });

    test("advances past a missing identity and retains one typed unprobeable retry", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      const orderedDecisionIds = [
        createSafeId<"caseLawDecision">(),
        createSafeId<"caseLawDecision">(),
      ].toSorted();
      const missingId = orderedDecisionIds.at(0);
      const availableId = orderedDecisionIds.at(1);
      if (missingId === undefined || availableId === undefined) {
        throw new Error("Expected two decision IDs");
      }
      await insertSource(sourceId);
      await insertDecision({
        id: missingId,
        sourceId,
        sourceDocumentId: null,
        ordinal: "retry-missing",
      });
      await insertDecision({
        id: availableId,
        sourceId,
        sourceDocumentId: "uksc/2024/retry-present",
        ordinal: "retry-present",
      });
      const ceiling = availableId;
      await setCheckpoint(sourceId, {
        status: "running",
        cursor: null,
        ceiling,
      });

      const probes: string[] = [];
      let sweeps = 0;
      const first = await reconcile({
        sourceId,
        now: FIXED_NOW,
        probe: publisherRemovalProbe(async (identity) => {
          probes.push(identity);
          return { type: "absent", evidence: "publisher-typed-absence" };
        }),
        remove: makeRemove(async () => {
          sweeps++;
          return { type: "swept", legacy: "none" };
        }),
      });
      expect(first.unwrap()).toMatchObject({
        type: "complete",
        checked: 2,
        retried: 1,
      });
      expect(probes).toEqual([
        "uksc/2024/retry-present",
        "uksc/2024/retry-present",
      ]);
      expect(sweeps).toBe(1);
      expect(
        await db
          .select({ id: publishedCaseLawDecisions.id })
          .from(publishedCaseLawDecisions)
          .where(eq(publishedCaseLawDecisions.id, availableId)),
      ).toEqual([]);
      expect(
        await db
          .select({ redactedAt: caseLawDecisions.redactedAt })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, availableId)),
      ).toMatchObject([{ redactedAt: expect.any(Date) }]);

      const identityDecisionId = missingId;
      const retry = await db
        .select()
        .from(caseLawRemovalReconciliationItems)
        .where(
          and(
            eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
            eq(
              caseLawRemovalReconciliationItems.decisionId,
              identityDecisionId,
            ),
          ),
        );
      expect(retry).toHaveLength(1);
      expect(retry.at(0)).toMatchObject({
        kind: REMOVAL_RETRY_KIND.UNPROBEABLE,
        attempts: 1,
        payload: {
          type: "unprobeable",
          decisionId: missingId,
          reason: "missing-source-document-id",
        },
      });
      expect(retry.at(0)?.nextAttemptAt).toEqual(
        new Date(FIXED_NOW.getTime() + 60_000),
      );

      const retried = await reconcile({
        sourceId,
        now: new Date(FIXED_NOW.getTime() + 60_000),
        probe: publisherRemovalProbe(async (identity) => {
          probes.push(identity);
          return { type: "present", value: null };
        }),
      });
      expect(retried.unwrap()).toMatchObject({
        type: "not-due",
        checked: 0,
        retried: 1,
      });
      expect(probes).toEqual([
        "uksc/2024/retry-present",
        "uksc/2024/retry-present",
      ]);
      const persisted = await db
        .select()
        .from(caseLawRemovalReconciliationItems)
        .where(
          and(
            eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
            eq(
              caseLawRemovalReconciliationItems.decisionId,
              identityDecisionId,
            ),
          ),
        );
      expect(persisted).toHaveLength(1);
      expect(persisted.at(0)).toMatchObject({
        kind: REMOVAL_RETRY_KIND.UNPROBEABLE,
        attempts: 2,
        payload: {
          type: "unprobeable",
          decisionId: missingId,
          reason: "missing-source-document-id",
        },
      });
      const health = await getIngestionStatus(scopedDb, { now: FIXED_NOW });
      expect(
        health.sources.find(
          ({ adapterKey }) => adapterKey === `removal-retry-${sourceId}`,
        ),
      ).toMatchObject({
        reconciliation: { pendingRemovals: 1, unprobeable: 1 },
      });
    });

    test("continues past pending legacy erasure, removes the next absent decision, then settles once", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      const orderedDecisionIds = [
        createSafeId<"caseLawDecision">(),
        createSafeId<"caseLawDecision">(),
      ].toSorted();
      const firstDecisionId = orderedDecisionIds.at(0);
      const secondDecisionId = orderedDecisionIds.at(1);
      if (firstDecisionId === undefined || secondDecisionId === undefined) {
        throw new Error("Expected two decision IDs");
      }
      await insertSource(sourceId);
      await insertDecision({
        id: firstDecisionId,
        sourceId,
        sourceDocumentId: "uksc/2024/retry-legacy-pending",
        ordinal: "retry-legacy-pending",
      });
      await insertDecision({
        id: secondDecisionId,
        sourceId,
        sourceDocumentId: "uksc/2024/retry-legacy-settled",
        ordinal: "retry-legacy-settled",
      });
      await setCheckpoint(sourceId, {
        status: "running",
        cursor: null,
        ceiling: secondDecisionId,
      });

      let probes = 0;
      let sweeps = 0;
      let firstLegacyPending = true;
      const remove = makeRemove(async (removedDecisionId) => {
        sweeps++;
        const legacyPending =
          removedDecisionId === firstDecisionId && firstLegacyPending;
        return { type: "swept", legacy: legacyPending ? "pending" : "none" };
      });
      const first = await reconcile({
        sourceId,
        now: FIXED_NOW,
        remove,
        probe: publisherRemovalProbe(async () => {
          probes++;
          return { type: "absent", evidence: "publisher-typed-absence" };
        }),
      });
      expect(first.unwrap()).toMatchObject({
        type: "complete",
        checked: 2,
        retried: 2,
      });
      expect(probes).toBe(4);
      expect(sweeps).toBe(2);

      const identityDecisionId = firstDecisionId;
      const queued = await db
        .select()
        .from(caseLawRemovalReconciliationItems)
        .where(
          and(
            eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
            eq(
              caseLawRemovalReconciliationItems.decisionId,
              identityDecisionId,
            ),
          ),
        );
      expect(queued).toHaveLength(1);
      expect(queued.at(0)).toMatchObject({
        kind: REMOVAL_RETRY_KIND.ERASURE,
        attempts: 1,
        payload: {
          type: "pending",
          operation: "erase",
          decisionId: firstDecisionId,
          reason: REMOVAL_PENDING_REASON.STORES_PENDING,
        },
      });
      await setCheckpoint(sourceId, {
        status: "running",
        cursor: null,
        ceiling: firstDecisionId,
      });
      const rediscovered = await reconcile({
        sourceId,
        now: FIXED_NOW,
        remove,
        probe: publisherRemovalProbe(async () => ({
          type: "present",
          value: null,
        })),
      });
      expect(rediscovered.unwrap()).toMatchObject({
        type: "complete",
        checked: 1,
        retried: 0,
      });
      expect(
        await db
          .select()
          .from(caseLawRemovalReconciliationItems)
          .where(
            and(
              eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
              eq(
                caseLawRemovalReconciliationItems.decisionId,
                identityDecisionId,
              ),
            ),
          ),
      ).toEqual(queued);
      const pendingHealth = await getIngestionStatus(scopedDb, {
        now: FIXED_NOW,
      });
      expect(
        pendingHealth.sources.find(
          ({ adapterKey }) => adapterKey === `removal-retry-${sourceId}`,
        ),
      ).toMatchObject({
        reconciliation: { pendingRemovals: 1, unprobeable: 0 },
      });

      const secondPublicDecision = await db
        .select({ id: publishedCaseLawDecisions.id })
        .from(publishedCaseLawDecisions)
        .where(eq(publishedCaseLawDecisions.id, secondDecisionId));
      expect(secondPublicDecision).toEqual([]);
      firstLegacyPending = false;
      const retry = await reconcile({
        sourceId,
        now: new Date(FIXED_NOW.getTime() + 60_000),
        remove,
        probe: publisherRemovalProbe(async () => {
          probes++;
          return { type: "present", value: null };
        }),
      });
      expect(retry.unwrap()).toMatchObject({
        type: "not-due",
        checked: 0,
        retried: 1,
      });
      expect(probes).toBe(4);
      expect(sweeps).toBe(3);
      expect(
        await db
          .select({ id: caseLawRemovalReconciliationItems.id })
          .from(caseLawRemovalReconciliationItems)
          .where(
            and(
              eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
              eq(
                caseLawRemovalReconciliationItems.decisionId,
                identityDecisionId,
              ),
            ),
          ),
      ).toEqual([]);
      const replay = await reconcile({
        sourceId,
        now: new Date(FIXED_NOW.getTime() + 60_000),
        remove,
        probe: publisherRemovalProbe(async () => {
          probes++;
          return { type: "present", value: null };
        }),
      });
      expect(replay.unwrap()).toMatchObject({
        type: "not-due",
        checked: 0,
        retried: 0,
      });
      expect(probes).toBe(4);
      expect(sweeps).toBe(3);
      expect(
        await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, firstDecisionId)),
      ).toHaveLength(1);
      expect(
        await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.id, firstDecisionId),
              isNull(caseLawDecisions.redactedAt),
            ),
          ),
      ).toEqual([]);
      expect(
        await db
          .select({ id: publishedCaseLawDecisions.id })
          .from(publishedCaseLawDecisions)
          .where(eq(publishedCaseLawDecisions.id, firstDecisionId)),
      ).toEqual([]);
      const health = await getIngestionStatus(scopedDb, { now: FIXED_NOW });
      expect(
        health.sources.find(
          ({ adapterKey }) => adapterKey === `removal-retry-${sourceId}`,
        ),
      ).toMatchObject({
        reconciliation: null,
      });
    });

    test.each(
      [ADAPTER_KEYS.UK_FCL, ADAPTER_KEYS.CZ_ISIR].flatMap((adapterKey) =>
        ["present between refusals", "adjacent refusals", "budget"].map(
          (sequence) => ({ adapterKey, sequence }),
        ),
      ),
    )(
      "$adapterKey attachment removal tracks $sequence",
      async ({ adapterKey, sequence }) => {
        const sourceId = createSafeId<"caseLawSource">();
        const hostSourceId = createSafeId<"caseLawSource">();
        const hostDecisionId = createSafeId<"caseLawDecision">();
        await insertSource(sourceId, adapterKey);
        await insertSource(hostSourceId);
        await insertDecision({
          id: hostDecisionId,
          sourceId: hostSourceId,
          sourceDocumentId: "host/1",
          ordinal: "1",
        });
        const ids = Array.from(
          { length: sequence === "budget" ? 102 : 3 },
          (_, index) => String(65_350_048 + index),
        );
        await db.insert(caseLawHeldDecisionAttachments).values(
          ids.map((sourceDocumentId) => ({
            sourceId,
            sourceDocumentId,
            hostDecisionId,
            matchBasis: "court-docket-date" as const,
            metadata: {},
            sourceHash: "e".repeat(64),
            observedAt: FIXED_NOW,
            observationOrder: 1n,
          })),
        );
        const checkpoint = async () =>
          (
            await db
              .select({ state: caseLawSources.removalCheckpoint })
              .from(caseLawSources)
              .where(eq(caseLawSources.id, sourceId))
          ).at(0)?.state;
        const requests: string[] = [];
        const run = async () =>
          await withTestFetch(
            asFetchMock(async (input: string | Request | URL) => {
              const url = new URL(input instanceof Request ? input.url : input);
              const isIsir = adapterKey === ADAPTER_KEYS.CZ_ISIR;
              const id = isIsir
                ? url.searchParams.get("idDokument")
                : url.pathname.split("/").at(1);
              requests.push(id ?? panic("Expected an attachment address"));
              if (id === ids.at(0)) {
                return new Response(null, { status: 403 });
              }
              if (
                (sequence === "adjacent refusals" && id === ids.at(1)) ||
                (sequence === "present between refusals" && id === ids.at(2))
              ) {
                return new Response(null, { status: 451 });
              }
              return new Response(
                isIsir
                  ? null
                  : `<akomaNtoso>${" ".repeat(65_536)}</akomaNtoso>`,
              );
            }),
            async () =>
              await reconcilePublisherRemovals({
                publisherGate: getPublisherRequestGate(),
                scopedDb,
                sourceId,
                signal: AbortSignal.timeout(30_000),
                now: () => FIXED_NOW,
                removeAttachment: async () => panic("No attachment was absent"),
              }),
          );
        const first = (await run()).unwrap();
        if (sequence === "adjacent refusals") {
          expect(requests).toEqual(ids.slice(0, 2));
          expect(first).toMatchObject({ type: "paused", checked: 2 });
          expect(
            await readStoredPublisherHold({ db, sourceId }),
          ).toBeGreaterThan(await readDatabaseNowMs({ db, sourceId }));
          expect(await checkpoint()).toMatchObject({
            status: "paused",
            resume: {
              status: "running-attachments",
              after: ids.at(1),
              ceiling: ids.at(-1),
            },
          });
          return;
        }
        if (sequence === "budget") {
          expect(first).toMatchObject({ type: "budget", checked: 100 });
          expect(requests).toEqual(ids.slice(0, 100));
          expect(await checkpoint()).toEqual({
            status: "running-attachments",
            ceiling: ids.at(-1),
            after:
              ids.at(99) ?? panic("Expected the last probe of the first sweep"),
          });
          await db.insert(caseLawHeldDecisionAttachments).values(
            ["65350151", "65350152"].map((sourceDocumentId) => ({
              sourceId,
              sourceDocumentId,
              hostDecisionId,
              matchBasis: "court-docket-date" as const,
              metadata: {},
              sourceHash: "e".repeat(64),
              observedAt: FIXED_NOW,
              observationOrder: 1n,
            })),
          );
          expect((await run()).unwrap()).toMatchObject({
            type: "complete",
            checked: 2,
          });
        } else {
          expect(first).toMatchObject({ type: "complete", checked: 3 });
        }
        expect(requests).toEqual(ids);
        expect(await readStoredPublisherHold({ db, sourceId })).toBeUndefined();
        expect(await checkpoint()).toMatchObject({ status: "waiting" });
      },
    );

    test.each(["429", "block", "404 rate limit", "due pair"])(
      "discovery passes %s without losing refused probes",
      async (kind) => {
        const sourceId = createSafeId<"caseLawSource">();
        await insertSource(sourceId, ADAPTER_KEYS.UK_FCL);
        const ids = Array.from({ length: 5 }, () =>
          createSafeId<"caseLawDecision">(),
        ).toSorted();
        await setCheckpoint(sourceId, {
          status: "running",
          cursor: null,
          ceiling: ids.at(-1) ?? panic("missing ceiling"),
        });
        for (const [index, id] of ids.entries()) {
          await insertDecision({
            id,
            sourceId,
            sourceDocumentId: `uksc/2024/${index + 1}`,
            ordinal: String(index + 1),
          });
          if (kind === "due pair" && index >= 3) {
            await db.insert(caseLawRemovalReconciliationItems).values({
              sourceId,
              decisionId: id,
              kind: REMOVAL_RETRY_KIND.PENDING,
              payload: {
                type: "pending",
                operation: "probe",
                decisionId: id,
                reason: REMOVAL_PENDING_REASON.PUBLISHER_REFUSED,
              },
              attempts: 1,
              nextAttemptAt: new Date(FIXED_NOW.getTime() - 1),
              lastAttemptAt: new Date(FIXED_NOW.getTime() - 60_000),
              lastError: REMOVAL_PENDING_REASON.PUBLISHER_REFUSED,
            });
          }
        }
        const requests: string[] = [];
        let now = FIXED_NOW;
        const run = async () =>
          await withTestFetch(
            asFetchMock(async (input: string | Request | URL) => {
              const path = new URL(input instanceof Request ? input.url : input)
                .pathname;
              requests.push(path);
              if (kind === "due pair" || path.includes("/1/")) {
                return new Response(null, { status: 403 });
              }
              if (path.includes("/2/")) {
                if (kind === "429") {
                  return new Response(null, { status: 429 });
                }
                if (kind === "block") {
                  return new Response("<title>Access Denied</title>");
                }
                return new Response(
                  "<html><body>Too many requests</body></html>",
                  { status: 404 },
                );
              }
              return new Response("<akomaNtoso/>");
            }),
            async () =>
              (
                await reconcilePublisherRemovals({
                  publisherGate: getPublisherRequestGate(),
                  scopedDb,
                  sourceId,
                  signal: AbortSignal.timeout(10_000),
                  now: () => now,
                  remove: async () => panic("No decision is absent"),
                })
              ).unwrap(),
          );
        expect(await run()).toMatchObject({ type: "paused", checked: 2 });
        expect(requests).toEqual([
          "/uksc/2024/1/data.xml",
          "/uksc/2024/2/data.xml",
        ]);
        const pending = await db
          .select({ id: caseLawRemovalReconciliationItems.decisionId })
          .from(caseLawRemovalReconciliationItems)
          .where(eq(caseLawRemovalReconciliationItems.sourceId, sourceId))
          .orderBy(caseLawRemovalReconciliationItems.decisionId);
        expect(pending.map((row) => row.id)).toEqual(
          kind === "due pair"
            ? ids.filter((_, index) => index !== 2)
            : ids.slice(0, 2),
        );
        const until =
          (await readStoredPublisherHold({ db, sourceId })) ??
          panic("expected hold");
        now = new Date(until + 3_600_000);
        await elapsePublisherHold({ db, sourceId });
        expect(await run()).toMatchObject({ type: "paused" });
        expect(requests.slice(2)).toEqual(
          (kind === "due pair" ? [3, 4] : [3, 4, 5, 1, 2]).map(
            (id) => `/uksc/2024/${id}/data.xml`,
          ),
        );
        expect(
          await db
            .select({ redactedAt: caseLawDecisions.redactedAt })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId)),
        ).toEqual(ids.map(() => ({ redactedAt: null })));
      },
    );

    test("each all-refused UK sweep advances discovery past both decisions after the hold", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      await insertSource(sourceId, ADAPTER_KEYS.UK_FCL);
      const ids = Array.from({ length: 9 }, () =>
        createSafeId<"caseLawDecision">(),
      ).toSorted();
      await setCheckpoint(sourceId, {
        status: "running",
        cursor: null,
        ceiling: ids.at(-1) ?? panic("Expected decisions"),
      });
      for (const [index, id] of ids.entries()) {
        await insertDecision({
          id,
          sourceId,
          sourceDocumentId: `uksc/2024/${index + 1}`,
          ordinal: String(index + 1),
        });
      }
      let nextRun = FIXED_NOW;
      for (let index = 0; index < ids.length; index += 2) {
        const now = nextRun;
        const requests: string[] = [];
        const sweep = await withTestFetch(
          asFetchMock(async (input: string | Request | URL) => {
            requests.push(
              new URL(input instanceof Request ? input.url : input).pathname,
            );
            return new Response(null, { status: 403 });
          }),
          async () =>
            await reconcilePublisherRemovals({
              publisherGate: getPublisherRequestGate(),
              scopedDb,
              sourceId,
              signal: AbortSignal.timeout(10_000),
              now: () => now,
              remove: async () => panic("A refusal cannot authorize removal"),
            }),
        );
        const last = index === ids.length - 1;
        expect(requests).toHaveLength(2);
        expect(requests.at(0)).toBe(`/uksc/2024/${index + 1}/data.xml`);
        if (last) {
          // After the final decision the oldest due retry can run again.
          expect(requests.at(1)).toMatch(/^\/uksc\/2024\/[12]\/data\.xml$/u);
        } else {
          expect(requests.at(1)).toBe(`/uksc/2024/${index + 2}/data.xml`);
        }
        expect(sweep.unwrap()).toMatchObject({
          type: "paused",
          checked: last ? 1 : 2,
          retried: last ? 1 : 0,
        });
        expect(
          await db
            .select({ state: caseLawSources.removalCheckpoint })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId)),
        ).toMatchObject([
          {
            state: {
              status: "paused",
              resume: last
                ? { status: "waiting" }
                : { status: "running", cursor: ids.at(index + 1) },
            },
          },
        ]);
        expect(
          await db
            .select({
              id: caseLawDecisions.id,
              redactedAt: caseLawDecisions.redactedAt,
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId))
            .orderBy(caseLawDecisions.id),
        ).toEqual(ids.map((id) => ({ id, redactedAt: null })));
        const until =
          (await readStoredPublisherHold({ db, sourceId })) ??
          panic("Expected a stored hold");
        nextRun = new Date(until + 1);
        await elapsePublisherHold({ db, sourceId });
      }
    });

    test.each([
      { lane: "discovery", expected: 2 },
      { lane: "retry", expected: 2 },
      { lane: "unavailable between refusals", expected: 3 },
      { lane: "404 refusal title", expected: 1 },
    ] as const)(
      "UK removal leaves refused probes pending and stops at the hold in $lane",
      async ({ lane, expected }) => {
        const sourceId = createSafeId<"caseLawSource">();
        await insertSource(sourceId, ADAPTER_KEYS.UK_FCL);
        const ids = Array.from({ length: 3 }, () =>
          createSafeId<"caseLawDecision">(),
        ).toSorted();
        const ceiling = ids.at(-1) ?? panic("Expected decisions");
        const checkpoint = {
          status: "running",
          cursor: null,
          ceiling,
        } as const;
        await setCheckpoint(sourceId, checkpoint);
        for (const [index, id] of ids.entries()) {
          await insertDecision({
            id,
            sourceId,
            sourceDocumentId: `uksc/2024/${index + 1}`,
            ordinal: String(index + 1),
          });
          if (lane === "retry") {
            await db.insert(caseLawRemovalReconciliationItems).values({
              sourceId,
              decisionId: id,
              kind: REMOVAL_RETRY_KIND.PENDING,
              payload: {
                type: "pending",
                operation: "probe",
                decisionId: id,
                reason: REMOVAL_PENDING_REASON.PUBLISHER_UNAVAILABLE,
              },
              attempts: 1,
              nextAttemptAt: new Date(FIXED_NOW.getTime() - 3 + index),
              lastAttemptAt: new Date(FIXED_NOW.getTime() - 60_000),
              lastError: REMOVAL_PENDING_REASON.PUBLISHER_UNAVAILABLE,
            });
          }
        }
        const requests: string[] = [];
        const sweep = await withTestFetch(
          asFetchMock(async (input: string | Request | URL) => {
            requests.push(
              new URL(input instanceof Request ? input.url : input).pathname,
            );
            if (lane === "404 refusal title") {
              return new Response(
                "<head><title>Access Denied</title></head><body><article>Access denied. Please contact support.</article></body>",
                { status: 404 },
              );
            }
            if (
              lane === "unavailable between refusals" &&
              requests.length === 2
            ) {
              return new Response(null, { status: 204 });
            }
            return new Response(null, {
              status: requests.length === 1 ? 403 : 451,
            });
          }),
          async () =>
            await reconcilePublisherRemovals({
              publisherGate: getPublisherRequestGate(),
              scopedDb,
              sourceId,
              signal: AbortSignal.timeout(10_000),
              now: () => FIXED_NOW,
              remove: async () =>
                panic("A refused probe cannot authorize removal"),
            }),
        );
        expect(requests).toEqual(
          ids
            .slice(0, expected)
            .map((_, index) => `/uksc/2024/${index + 1}/data.xml`),
        );
        expect(sweep.unwrap()).toMatchObject({
          type: "paused",
          checked: lane === "retry" ? 0 : expected,
          retried: lane === "retry" ? expected : 0,
        });
        expect(await readStoredPublisherHold({ db, sourceId })).toBeGreaterThan(
          await readDatabaseNowMs({ db, sourceId }),
        );
        expect(
          (
            await db
              .select({ state: caseLawSources.removalCheckpoint })
              .from(caseLawSources)
              .where(eq(caseLawSources.id, sourceId))
          ).at(0)?.state,
        ).toMatchObject({
          status: "paused",
          resume: {
            ...checkpoint,
            cursor: lane === "retry" ? null : ids.at(expected - 1),
          },
        });
        expect(
          await db
            .select({ payload: caseLawRemovalReconciliationItems.payload })
            .from(caseLawRemovalReconciliationItems)
            .where(eq(caseLawRemovalReconciliationItems.sourceId, sourceId))
            .orderBy(caseLawRemovalReconciliationItems.decisionId),
        ).toEqual(
          ids
            .slice(0, lane === "retry" ? ids.length : expected)
            .map((decisionId, index) => ({
              payload: {
                type: "pending",
                operation: "probe",
                decisionId,
                reason:
                  index < expected &&
                  !(lane === "unavailable between refusals" && index === 1)
                    ? REMOVAL_PENDING_REASON.PUBLISHER_REFUSED
                    : REMOVAL_PENDING_REASON.PUBLISHER_UNAVAILABLE,
              },
            })),
        );
        expect(
          await db
            .select({
              id: caseLawDecisions.id,
              fulltext: caseLawDecisions.fulltext,
              redactedAt: caseLawDecisions.redactedAt,
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId))
            .orderBy(caseLawDecisions.id),
        ).toEqual(
          ids.map((id) => ({
            id,
            fulltext: "decision text",
            redactedAt: null,
          })),
        );
      },
    );

    test("a source refusal preserves discovery and holds all publisher reads until its deadline", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      await insertSource(sourceId);
      const firstId = createSafeId<"caseLawDecision">();
      const secondId = createSafeId<"caseLawDecision">();
      await insertDecision({
        id: firstId,
        sourceId,
        sourceDocumentId: "uksc/2024/source-refused",
        ordinal: "source-refused",
      });
      await insertDecision({
        id: secondId,
        sourceId,
        sourceDocumentId: "uksc/2024/source-after",
        ordinal: "source-after",
      });
      await setCheckpoint(sourceId, {
        status: "running",
        cursor: null,
        ceiling: secondId,
      });
      const later = new Date(FIXED_NOW.getTime() + 30_000 + 2 * 3_600_000);
      const refusedFrom = await readDatabaseNowMs({ db, sourceId });
      let currentTime = FIXED_NOW;
      let probes = 0;
      const probe = publisherRemovalProbe(
        async (identity: string): Promise<PublisherRemovalRead> => {
          probes++;
          if (identity.endsWith("source-refused")) {
            currentTime = new Date(FIXED_NOW.getTime() + 30_000);

            testFetchState.set(
              asFetchMock(
                async () =>
                  new Response("rate limit", {
                    status: 429,
                    headers: { "Retry-After": "7200" },
                  }),
              ),
            );
            const observed = await probeUkFclRemoval(
              "uksc/2024/1",
              new AbortController().signal,
            );
            testFetchState.restore();
            if (observed.isErr()) {
              throw observed.error;
            }
            return observed.value;
          }
          return { type: "absent", evidence: "publisher-typed-absence" };
        },
      );
      const paused = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId,
        signal: new AbortController().signal,
        now: () => currentTime,
        probe,
      });
      const resumeAt = await twoHourHoldEnd(sourceId, refusedFrom);
      expect(paused.unwrap()).toEqual(
        expect.objectContaining({
          type: "paused",
          checked: 1,
          retried: 0,
          nextRetryAt: resumeAt,
        }),
      );
      const checkpoint = (
        await db
          .select({ state: caseLawSources.removalCheckpoint })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
      ).at(0)?.state;
      expect(checkpoint).toEqual({
        status: "paused",
        resumeAt: resumeAt.toISOString(),
        resume: { status: "running", cursor: firstId, ceiling: secondId },
      });
      const held = await reconcile({
        sourceId,
        now: new Date(resumeAt.getTime() + 60_000),
        probe,
      });
      expect(held.unwrap()).toEqual(
        expect.objectContaining({
          type: "paused",
          checked: 0,
          retried: 0,
          nextRetryAt: resumeAt,
        }),
      );
      expect(probes).toBe(1);
      let erasures = 0;
      await elapsePublisherHold({ db, sourceId });
      const resumed = await reconcile({
        sourceId,
        now: later,
        probe: publisherRemovalProbe(async (identity) => {
          probes++;
          return identity.endsWith("source-after")
            ? { type: "absent", evidence: "publisher-typed-absence" }
            : { type: "present", value: null };
        }),
        remove: makeRemove(async () => {
          erasures++;
          return { type: "swept", legacy: "none" };
        }),
      });
      expect(resumed.unwrap()).toMatchObject({
        type: "complete",
        checked: 1,
        retried: 2,
        nextRetryAt: null,
      });
      expect(erasures).toBe(1);
      expect(probes).toBe(4);
      expect(
        await db
          .select({ id: publishedCaseLawDecisions.id })
          .from(publishedCaseLawDecisions)
          .where(eq(publishedCaseLawDecisions.id, secondId)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: caseLawRemovalReconciliationItems.id })
          .from(caseLawRemovalReconciliationItems)
          .where(eq(caseLawRemovalReconciliationItems.sourceId, sourceId)),
      ).toEqual([]);
    });

    test("a source refusal during a document retry preserves the waiting checkpoint", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      await insertSource(sourceId);
      const decisionId = createSafeId<"caseLawDecision">();
      await insertDecision({
        id: decisionId,
        sourceId,
        sourceDocumentId: "uksc/2024/retry-refused",
        ordinal: "retry-refused",
      });
      const first = await reconcile({
        sourceId,
        now: FIXED_NOW,
        probe: publisherRemovalProbe(async () => ({
          type: "refused",
          scope: "document",
          status: 403,
          cause: { kind: "http-status", retryAfter: null },
        })),
      });
      expect(first.unwrap()).toMatchObject({
        type: "complete",
        checked: 1,
        retried: 0,
      });
      const attemptAt = new Date(FIXED_NOW.getTime() + 60_000);
      const refusedFrom = await readDatabaseNowMs({ db, sourceId });
      const retry = await reconcile({
        sourceId,
        now: attemptAt,
        probe: publisherRemovalProbe(async () => {
          setSystemTime(attemptAt);
          try {
            throw await publisherRefusalFixture({
              adapterKey: "uk-fcl",
              retryAfter: "7200",
            });
          } finally {
            setSystemTime();
          }
        }),
      });
      const resumeAt = await twoHourHoldEnd(sourceId, refusedFrom);
      expect(retry.unwrap()).toEqual(
        expect.objectContaining({
          type: "paused",
          checked: 0,
          retried: 1,
          nextRetryAt: resumeAt,
        }),
      );
      const checkpoint = (
        await db
          .select({ state: caseLawSources.removalCheckpoint })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
      ).at(0)?.state;
      expect(checkpoint).toMatchObject({
        status: "paused",
        resume: { status: "waiting" },
      });
      await elapsePublisherHold({ db, sourceId });
      const resumed = await reconcile({
        sourceId,
        now: new Date(attemptAt.getTime() + 2 * 3_600_000),
        probe: publisherRemovalProbe(async () => ({
          type: "present",
          value: null,
        })),
      });
      expect(resumed.unwrap()).toMatchObject({
        type: "not-due",
        retried: 1,
        nextRetryAt: null,
      });
    });

    test("listing due-selection cannot see removal retries without a kind filter", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      await insertSource(sourceId);
      const decisionId = createSafeId<"caseLawDecision">();
      await insertDecision({
        id: decisionId,
        sourceId,
        sourceDocumentId: null,
        ordinal: "separate-lane",
      });
      const queued = await reconcile({
        sourceId,
        now: FIXED_NOW,
        probe: publisherRemovalProbe(async () => ({
          type: "present",
          value: null,
        })),
      });
      expect(queued.unwrap()).toMatchObject({ checked: 1, retried: 0 });
      const listingId = createSafeId<"caseLawReconciliationItem">();
      const dueAt = new Date(FIXED_NOW.getTime() + 60_000);
      await db.insert(caseLawReconciliationItems).values({
        id: listingId,
        sourceId,
        slice: "listing",
        identityKey: "document:listing-only",
        payload: { sourceDocumentId: "listing-only" },
        nextAttemptAt: dueAt,
      });
      const current = await selectDueReconciliationItems(scopedDb, {
        sourceId,
        now: dueAt,
        limit: 10,
      });
      expect(current.map(({ id }) => id)).toEqual([listingId]);
      // The previous release selects directly from this table with no discriminator.
      const previousRelease = await scopedDb(
        async (tx) =>
          await tx
            .select({ id: caseLawReconciliationItems.id })
            .from(caseLawReconciliationItems)
            .where(
              and(
                eq(caseLawReconciliationItems.sourceId, sourceId),
                eq(
                  caseLawReconciliationItems.status,
                  RECONCILIATION_ITEM_STATUS.PARKED,
                ),
                sql`${caseLawReconciliationItems.nextAttemptAt} <= ${dueAt.toISOString()}::timestamptz`,
              ),
            )
            .limit(10),
      );
      expect(previousRelease).toEqual([{ id: listingId }]);
      expect(
        await db
          .select({ decisionId: caseLawRemovalReconciliationItems.decisionId })
          .from(caseLawRemovalReconciliationItems)
          .where(eq(caseLawRemovalReconciliationItems.sourceId, sourceId)),
      ).toEqual([{ decisionId }]);
    });

    test("bounded retries leave the remainder due for the next run", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      await insertSource(sourceId);
      const count = REMOVAL_RETRY_PER_KIND_BUDGET + 1;
      await db.insert(caseLawDecisions).values(
        Array.from({ length: count }, (_, index) => ({
          id: createSafeId<"caseLawDecision">(),
          sourceId,
          sourceDocumentId: null,
          caseNumber: `bounded-${index}`,
          country: "GBR",
          court: "UKSC",
          language: "en",
        })),
      );
      const probe = publisherRemovalProbe(
        async (): Promise<PublisherRemovalRead> => ({
          type: "present",
          value: null,
        }),
      );
      const discovered = await reconcile({ sourceId, now: FIXED_NOW, probe });
      expect(discovered.unwrap()).toMatchObject({
        type: "complete",
        checked: count,
        retried: 0,
      });
      const dueAt = new Date(FIXED_NOW.getTime() + 60_000);
      const first = await reconcile({ sourceId, now: dueAt, probe });
      expect(first.unwrap()).toEqual(
        expect.objectContaining({
          checked: 0,
          retried: REMOVAL_RETRY_PER_KIND_BUDGET,
          nextRetryAt: dueAt,
        }),
      );
      const resumed = await reconcile({ sourceId, now: dueAt, probe });
      expect(resumed.unwrap()).toEqual(
        expect.objectContaining({
          checked: 0,
          retried: 1,
          nextRetryAt: new Date(dueAt.getTime() + 5 * 60_000),
        }),
      );
      const items = await db
        .select({ attempts: caseLawRemovalReconciliationItems.attempts })
        .from(caseLawRemovalReconciliationItems)
        .where(eq(caseLawRemovalReconciliationItems.sourceId, sourceId));
      expect(items).toHaveLength(count);
      expect(items.every(({ attempts }) => attempts === 2)).toBe(true);
    });

    test("rolls back a retry item when its discovery checkpoint cannot commit", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      const decisionId = createSafeId<"caseLawDecision">();
      await insertSource(sourceId);
      await insertDecision({
        id: decisionId,
        sourceId,
        sourceDocumentId: null,
        ordinal: "retry-atomic-rollback",
      });
      await setCheckpoint(sourceId, {
        status: "running",
        cursor: null,
        ceiling: decisionId,
      });

      const failCheckpointUpdate: ScopedDb = async (callback) =>
        await ingestionDb(async (tx) => {
          const update = tx.update.bind(tx);
          const intercepted = new Proxy(tx, {
            get(target, property, receiver) {
              if (property !== "update") {
                return Reflect.get(target, property, receiver) as unknown;
              }
              return <T extends Parameters<typeof tx.update>[0]>(table: T) => {
                if (getTableName(table) === getTableName(caseLawSources)) {
                  throw new DatabaseError({
                    message: "synthetic checkpoint failure",
                  });
                }
                return update(table);
              };
            },
          });
          return await callback(testTransaction(intercepted));
        });

      const failed = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb: failCheckpointUpdate,
        sourceId,
        signal: AbortSignal.timeout(10_000),
        now: () => FIXED_NOW,
        probe: publisherRemovalProbe(async () => ({
          type: "present",
          value: null,
        })),
      });
      expect(
        failed.isErr() ? Bun.inspect(failed.error) : "unexpected success",
      ).toContain("synthetic checkpoint failure");
      expect(
        await db
          .select({ id: caseLawRemovalReconciliationItems.id })
          .from(caseLawRemovalReconciliationItems)
          .where(
            and(
              eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
              eq(caseLawRemovalReconciliationItems.decisionId, decisionId),
            ),
          ),
      ).toEqual([]);
      expect(
        (
          await db
            .select({ removalCheckpoint: caseLawSources.removalCheckpoint })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
        ).at(0)?.removalCheckpoint,
      ).toEqual({ status: "running", cursor: null, ceiling: decisionId });

      const replay = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId,
        signal: AbortSignal.timeout(10_000),
        now: () => FIXED_NOW,
        probe: publisherRemovalProbe(async () => ({
          type: "present",
          value: null,
        })),
      });
      expect(replay.unwrap()).toMatchObject({
        type: "complete",
        checked: 1,
        retried: 0,
      });
      expect(
        await db
          .select({
            id: caseLawRemovalReconciliationItems.id,
            kind: caseLawRemovalReconciliationItems.kind,
          })
          .from(caseLawRemovalReconciliationItems)
          .where(
            and(
              eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
              eq(caseLawRemovalReconciliationItems.decisionId, decisionId),
            ),
          ),
      ).toMatchObject([{ kind: REMOVAL_RETRY_KIND.UNPROBEABLE }]);
      expect(
        (
          await db
            .select({ removalCheckpoint: caseLawSources.removalCheckpoint })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
        ).at(0)?.removalCheckpoint,
      ).toMatchObject({ status: "waiting" });
    });
  });
}

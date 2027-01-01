import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  type SourceAdapter,
  type StoredRawReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  courtPdfEngineLoader,
  courtPdfOutcome,
} from "@stll/case-law-parsers/court-pdf-text";
import { compareCodeUnit } from "@stll/collation";
import { defaultConfig, type Verdict } from "@stll/db-load-gate/health";
import { createHeavyWorkSlot } from "@stll/db-load-gate/slot";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import {
  CORPUS_SCHEMA_LANE_LOCK_SQL,
  CORPUS_SCHEMA_LANE_UNLOCK_SQL,
  runUnderCorpusSchemaLane,
} from "@/api/db/corpus-schema-lane";
import { withLongRunningConnection } from "@/api/db/long-running-connection";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawReplayAuditEvents,
  caseLawReplayBatches,
  caseLawReplayBlocked,
  caseLawReplayDailyRows,
  caseLawReplaySourceProgress,
  caseLawSources,
  databaseBackfillStates,
  REPLAY_KEPT_OBSERVATION_REASON,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { envDbLoadGate } from "@/api/env-db-load-gate";
import {
  type BackgroundReplayBatch,
  type BackgroundReplaySource,
  type BackgroundReplayTickReport,
  runBackgroundReplayTick,
} from "@/api/handlers/case-law/ingestion/background-replay";
import { createBackgroundReplayRunner } from "@/api/handlers/case-law/ingestion/background-replay-runner";
import { createBackgroundReplayStore } from "@/api/handlers/case-law/ingestion/background-replay-store";
import { CASE_LAW_CITATION_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import {
  REPLAY_NOT_COMPARED,
  REPLAY_ROW_OUTCOME,
  type ReplayRunReport,
} from "@/api/handlers/case-law/ingestion/replay";
import {
  emptyCitationTotals,
  emptyLawLinkTotals,
} from "@/api/handlers/case-law/ingestion/replay-citations";
import { CASE_LAW_REVIEW_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/review-outcomes";
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { enterCaseLawMaintenanceLane } from "@/api/lib/case-law/maintenance-lane";
import { BACKGROUND_REPLAY_LIMITS } from "@/api/lib/case-law/replay-policy";
import { CASE_LAW_MAINTENANCE_LANE_LINE } from "@/api/lib/db/case-law-maintenance-lane-key";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  acquireCaseLawSourceIngestionLease,
  type CaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { isUsableStaticCredential } from "@/api/lib/s3/credentials";
import { isRecord } from "@/api/lib/type-guards";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  guardPostgresSuiteSeeding,
  insertProjectedFixtureDecisions,
} from "@/api/tests/helpers/corpus-projection-seeding-guard-postgres";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { HolderQuery } from "@/api/tests/helpers/held-lock-waiters";
import { OFF_REPLAY_ENROLMENT_FIXTURE } from "@/api/tests/helpers/replay-enrolment";
import { runReplayTickFixture } from "@/api/tests/helpers/replay-tick";

const testState = createTestState({ file: import.meta.path, config: {} });

/** A replayed raw key is reported only when the reserved batch has one. */
const replayedKeyOf = (key: string | null) =>
  key === null ? {} : { replayedSourceRawS3Key: key };

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const healthy = () => ({ kind: "normal", signals: [] }) satisfies Verdict;

/**
 * Sessions other than the holder's that stand in the maintenance lane's line,
 * read on the holder's own session. The key halves are fixed identifiers, so
 * the text needs no parameters and runs on every holder shape.
 */
const othersInLaneLine = async (onHolder: HolderQuery): Promise<number> => {
  const row = executedRows(
    await onHolder(
      `SELECT count(DISTINCT l.pid)::integer AS waiters
         FROM pg_catalog.pg_locks l
        WHERE l.locktype = 'advisory'
          AND l.granted
          AND l.pid <> pg_catalog.pg_backend_pid()
          AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
          AND l.classid = hashtext('${CASE_LAW_MAINTENANCE_LANE_LINE.domain}')::oid
          AND l.objid = hashtext('${CASE_LAW_MAINTENANCE_LANE_LINE.lane}')::oid
          AND l.objsubid = 2`,
    ),
  ).at(0);
  const waiters = isRecord(row) ? row["waiters"] : undefined;
  return typeof waiters === "number"
    ? waiters
    : panic(`pg_locks returned a malformed line count: ${String(waiters)}`);
};

const startReplayFixtureStorage = () => {
  expect(isUsableStaticCredential(envBase.S3_ACCESS_KEY_ID)).toBe(true);
  expect(isUsableStaticCredential(envBase.S3_SECRET_ACCESS_KEY)).toBe(true);
  const endpoint = envBase.S3_ENDPOINT;
  const localCredentials =
    envBase.S3_CREDENTIALS_PROVIDER === "env" ||
    (envBase.S3_CREDENTIALS_PROVIDER === "auto" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(new URL(endpoint).hostname));
  // Strict refresh must stay on static fixture credentials, never ECS/IMDS.
  expect(localCredentials).toBe(true);
  return startFakeS3();
};

const applied = (batch: BackgroundReplayBatch): ReplayRunReport => ({
  visited: 1,
  keptObservation: 0,
  unnamedPayloads: { packed: 0, other: 0 },
  writeOutcomes: { unchanged: 0, rewritten: 1, failed: 0 },
  unwritten: { "taken-down": 0, standing: 0 },
  outcomes: {
    applied: 1,
    unchanged: 0,
    "would-apply": 0,
    rederived: 0,
    "would-rederive": 0,
    "not-written": 0,
    rejected: 0,
    "missing-payload": 0,
    "payload-mismatch": 0,
    retryable: 0,
    failed: 0,
    "held-lost-citations": 0,
    "held-until-complete": 0,
    withdrawn: 0,
    "withdraw-incomplete": 0,
    "would-withdraw": 0,
  },
  rejections: {
    "incomplete-metadata": 0,
    "identity-mismatch": 0,
    "raw-fidelity-lost": 0,
    "unsupported-content": 0,
    "no-document": 0,
    "unsettled-document": 0,
    supplement: 0,
    "unresolved-overlap": 0,
  },
  problems: [],
  omittedProblems: 0,
  resumeAfter: batch.decisionId,
  haltReason: null,
  citations: emptyCitationTotals(),
  lawLinks: emptyLawLinkTotals(),
});

/**
 * A row replay reads held until a complete observation: nothing written, no
 * row failure, as `replay-citations.db.test.ts` reads it from the engine.
 */
const heldUntilComplete = (batch: BackgroundReplayBatch): ReplayRunReport => {
  const report = applied(batch);
  return {
    ...report,
    writeOutcomes: { unchanged: 0, rewritten: 0, failed: 1 },
    outcomes: {
      ...report.outcomes,
      applied: 0,
      [REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE]: 1,
    },
  };
};

/** How long the deadline test waits for a server-side state to appear. */
const BLOCKED_QUERY_DEADLINE_MS = 10_000;

/** Reads `probe` until it holds or the deadline passes; true when it held. */
const waitForState = async (probe: () => Promise<boolean>) =>
  await waitForExternalState({
    description: "the backend state",
    intervalMs: 20,
    timeoutMs: BLOCKED_QUERY_DEADLINE_MS,
    read: probe,
    onTimeout: () => false,
  });

if (!databaseUrl || !enabled) {
  describe.skip("background replay ownership and durable batch boundaries", () => {
    test("requires explicitly enabled Postgres", () =>
      expect(enabled && Boolean(databaseUrl)).toBe(false));
  });
} else {
  describe("background replay ownership and durable batch boundaries", () => {
    const database = openGatedTestDatabase(databaseUrl);
    // A generation of the suite's own, so the replay writer is held to the
    // seeding rule.
    guardPostgresSuiteSeeding(database, { generations: ["case_law_v10"] });
    const { db, cleanUp } = database;
    const scopedDb: ScopedDb = async (callback) =>
      await db.transaction(callback);
    const sources: BackgroundReplaySource[] = [];
    cleanUp(async () => {
      for (const source of sources) {
        await db
          .delete(caseLawReplayAuditEvents)
          .where(eq(caseLawReplayAuditEvents.sourceId, source.id));
        await db
          .delete(caseLawReplayBlocked)
          .where(eq(caseLawReplayBlocked.sourceId, source.id));
        await db
          .delete(caseLawReplaySourceProgress)
          .where(eq(caseLawReplaySourceProgress.sourceId, source.id));
        await db
          .delete(caseLawReplayDailyRows)
          .where(eq(caseLawReplayDailyRows.sourceId, source.id));
        await db
          .delete(caseLawReplayBatches)
          .where(eq(caseLawReplayBatches.sourceId, source.id));
        await db
          .delete(databaseBackfillStates)
          .where(
            eq(databaseBackfillStates.name, `case-law-replay:${source.id}:2`),
          );
        await db.delete(caseLawSources).where(eq(caseLawSources.id, source.id));
      }
    });
    const fixture = async (
      dailyBudget: number,
      mode: BackgroundReplaySource["mode"] = "enrolled",
    ) => {
      const source = {
        id: createSafeId<"caseLawSource">(),
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        currentParserVersion: 2,
        dailyBudget,
        mode,
        rowsBehind: 3,
      } as const satisfies BackgroundReplaySource;
      sources.push(source);
      await db.insert(caseLawSources).values({
        id: source.id,
        adapterKey: `engine-${source.id}`,
        name: "replay engine fixture",
      });
      const ids = Array.from({ length: 3 }, () =>
        createSafeId<"caseLawDecision">(),
      ).toSorted(compareCodeUnit);
      await insertProjectedFixtureDecisions(
        db,
        ids.map((id, index) => ({
          id,
          sourceId: source.id,
          caseNumber: `engine-${index}`,
          court: "Nejvyšší soud",
          country: "CZE",
          language: "cs",
          parserVersion: 1,
          sourceHash: "a".repeat(64),
          sourceHashVersion: 1,
          sourceRawS3Key: rawSourcePayloadKey({
            owner: {
              family: RAW_SOURCE_FAMILY.CASE_LAW,
              sourceId: source.id,
              documentId: id,
            },
            data: "<html>stored fixture judgment</html>",
          }),
        })),
      );
      let clock = Date.UTC(2026, 9, 1);
      const metrics: BackgroundReplayTickReport[] = [];
      const store = createBackgroundReplayStore({ db, now: () => clock });
      const checkpoint = async () =>
        (
          await db
            .select()
            .from(databaseBackfillStates)
            .where(
              eq(databaseBackfillStates.name, `case-law-replay:${source.id}:2`),
            )
        ).at(0);
      return {
        source,
        ids,
        store,
        metrics,
        now: () => clock,
        advanceTime: (milliseconds: number) => {
          clock += milliseconds;
        },
        nextDay: () => {
          clock += 86_400_000;
        },
        checkpoint,
      };
    };
    const persistParsedFixture = async (batch: BackgroundReplayBatch) =>
      await db.transaction(async (tx) => {
        await tx
          .update(caseLawDecisions)
          .set({
            parserVersion: batch.targetParserVersion,
            sharedTextRuleEpoch: batch.targetSharedTextRuleEpoch,
          })
          .where(eq(caseLawDecisions.id, batch.decisionId));
        await tx
          .update(caseLawDecisions)
          .set({
            parsedSourceHash: caseLawDecisions.sourceHash,
            parsedSourceHashVersion: caseLawDecisions.sourceHashVersion,
            parsedSourceRawS3Key: caseLawDecisions.sourceRawS3Key,
            updatedAt: caseLawDecisions.updatedAt,
          })
          .where(eq(caseLawDecisions.id, batch.decisionId));
      });
    type Fixture = Awaited<ReturnType<typeof fixture>>;
    type TickOptions = {
      fixture: Fixture;
      slot: ReturnType<typeof createHeavyWorkSlot>;
      beforeReplay?: () => Promise<void>;
      gate?: () => Promise<Verdict>;
      maxRows?: number;
      signal?: AbortSignal;
      /** Decisions the stub replay reads held until a complete observation. */
      held?: ReadonlySet<string>;
      onReplay?: (decisionId: string) => void;
      canonical?: {
        adapter: SourceAdapter;
        readStoredRaw?: StoredRawReader | "s3";
        onPreview?: (decisionId: string, record: object) => void;
      };
    };
    const tick = async ({
      fixture: state,
      slot,
      beforeReplay,
      gate = async () => healthy(),
      maxRows = 10,
      canonical,
      signal,
      held,
      onReplay,
    }: TickOptions) => {
      let lease: CaseLawSourceIngestionLease | null = null;
      if (canonical !== undefined) {
        // The source lease reads this row and the runner holds each batch to
        // it, as the scheduled chooser's sources always agree with their rows.
        await db
          .update(caseLawSources)
          .set({ adapterKey: state.source.adapterKey })
          .where(eq(caseLawSources.id, state.source.id));
      }
      const runner =
        canonical === undefined
          ? {}
          : createBackgroundReplayRunner({
              rootDb: db,
              ingestionDb: scopedDb,
              getLease: () => lease,
              assertSlot: async () => {},
              store: state.store,
              adapterFor: () => canonical.adapter,
              ...(signal === undefined ? {} : { signal }),
              ...(canonical.readStoredRaw === "s3"
                ? {}
                : {
                    readStoredRaw:
                      canonical.readStoredRaw ??
                      (async () =>
                        new TextEncoder().encode(
                          "<html>stored fixture judgment</html>",
                        )),
                  }),
              log: (record) => {
                if (
                  typeof record === "object" &&
                  record !== null &&
                  "decisionId" in record &&
                  typeof record.decisionId === "string"
                ) {
                  canonical.onPreview?.(record.decisionId, record);
                }
              },
            });
      try {
        return await runBackgroundReplayTick({
          maxRows,
          ...(signal === undefined ? {} : { signal }),
          maxDurationMs: 60_000,
          healthConfig: { ...defaultConfig, minSleepMs: 0 },
          dependencies: {
            ...state.store,
            chooseSource: async () => state.source,
            reserveBatch: async (source, day) =>
              await state.store.reserveBatch(source, day, healthy()),
            killRequested: async () => false,
            acquireLease: async (source) => {
              lease = await acquireCaseLawSourceIngestionLease({
                scopedDb,
                sourceId: source.id,
              });
              if (lease === null) {
                return null;
              }
              return lease.release;
            },
            acquireBatchLane: async () => async () => {},
            assertBatchOwnership: async () => {},
            acquireHeavySlot: async () => {
              const result = await slot.tryAcquire();
              if (result.isErr()) {
                throw result.error;
              }
              return result.value ? slot.release : null;
            },
            gate,
            replay: async (batch) => {
              await beforeReplay?.();
              onReplay?.(batch.decisionId);
              if (lease === null) {
                panic("Fixture replay requires an ingestion lease");
              }
              await lease.beforeDatabaseMark();
              if (held?.has(batch.decisionId) === true) {
                return heldUntilComplete(batch);
              }
              await persistParsedFixture(batch);
              return applied(batch);
            },
            completeBatch: async (batch, completion) =>
              await state.store.completeBatch(batch, {
                ...completion,
                report: {
                  id: batch.decisionId,
                  ...replayedKeyOf(batch.sourceRawS3Key),
                  caseNumber: "fixture",
                  language: "cs",
                  outcome:
                    held?.has(batch.decisionId) === true
                      ? REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE
                      : REPLAY_ROW_OUTCOME.APPLIED,
                },
              }),
            trackReport: () => {},
            metric: (report) => {
              state.metrics.push(report);
            },
            now: state.now,
            sleep: async () => {},
            ...runner,
          },
        });
      } finally {
        if (canonical !== undefined) {
          // The adapter key is unique: give it back for the next fixture.
          await db
            .update(caseLawSources)
            .set({ adapterKey: `engine-${state.source.id}` })
            .where(eq(caseLawSources.id, state.source.id));
        }
      }
    };
    /** The kinds that hold a session slot; refresh reads never do. */
    type SessionSlotKind = Parameters<typeof createHeavyWorkSlot>[0]["kind"];
    type SlotTestOptions = {
      contenderKind?: SessionSlotKind;
      run: (
        slots: readonly [
          ReturnType<typeof createHeavyWorkSlot>,
          ReturnType<typeof createHeavyWorkSlot>,
        ],
      ) => Promise<void>;
    };
    const withSlots = async ({
      run,
      contenderKind = "backfill_batch",
    }: SlotTestOptions) =>
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const first = await openClient().sql.reserve();
        const second = await openClient().sql.reserve();
        const makeSlot = (session: typeof first, kind: SessionSlotKind) =>
          createHeavyWorkSlot({
            kind,
            session: {
              query: async (statement, parameters) =>
                await session.unsafe<{ acquired: boolean }[]>(statement, [
                  ...parameters,
                ]),
            },
          });
        const slots = [
          makeSlot(first, "backfill_batch"),
          makeSlot(second, contenderKind),
        ] as const;
        try {
          await run(slots);
        } finally {
          await slots[0].close();
          await slots[1].close();
          await first.release();
          await second.release();
        }
      });

    const canonicalReplay = (listingOnly = false, parserVersion = 2) => {
      const adapter = {
        key: ADAPTER_KEYS.EU_ECJ,
        sourceFields: {
          status: "declared",
          fields: {},
          listSourceFields: () => [],
        },
        sourceSurfaces: { surfaces: {} },
        documentStage: "inline",
        observeDocumentStage: async ({ fetchPage }) => await fetchPage(),
        name: "background replay canonical fixture",
        country: "CZE",
        language: "cs",
        minRequestIntervalMs: 0,
        fetchPage: async () => panic("Fixture replay contacted publisher"),
        getTotalCount: async () => panic("Fixture replay contacted publisher"),
        reconciliation: {
          firstSlice: "1970-01-01",
          sliceOf: () => "1970-01-01",
          nextSlice: () => null,
          previousSlice: () => null,
          tipWindowDays: 1,
          heldRequiresDetail: false,
          revisionOf: (payload) => payload,
          listSlicePage: async () => panic("Fixture replay listed publisher"),
          buildDecision: async () =>
            panic("Fixture replay built publisher data"),
        },
        reparseStoredRaw: (stored) => ({
          type: "parsed",
          result: plainTextIngestionResult({
            caseNumber: stored.caseNumber,
            court: stored.court,
            country: "CZE",
            language: stored.language,
            parserVersion,
            isListingOnly: listingOnly,
            textFields: absentDecisionTextFields(
              TEXT_ABSENCE_REASON.NOT_PUBLISHED,
            ),
            fulltext: "Fixture judgment rederived from stored bytes.",
            documentAst: EMPTY_AST,
            rawHash: "fixture-parser-hash",
            metadata: {},
          }),
        }),
      } satisfies SourceAdapter;
      return { adapter };
    };

    test("canonical watermark-only work ends on a kept-observation receipt, its parser provenance untouched", async () => {
      const state = await fixture(10);
      // Derivations current, so the kept observation holds nothing back:
      // only the parser stamp the watermark write cannot move is behind.
      await db
        .update(caseLawDecisions)
        .set({
          citationExtractionVersion: CASE_LAW_CITATION_EXTRACTION_VERSION,
          reviewExtractionVersion: CASE_LAW_REVIEW_EXTRACTION_VERSION,
        })
        .where(eq(caseLawDecisions.sourceId, state.source.id));
      const fake = startReplayFixtureStorage();
      try {
        await withSlots({
          run: async ([slot]) => {
            expect(
              await tick({
                fixture: state,
                slot,
                canonical: canonicalReplay(true),
                maxRows: 1,
              }),
            ).toMatchObject({ attempted: 1, blocked: 0, errors: 0 });
            const receipts = await db
              .select()
              .from(caseLawReplayBatches)
              .where(eq(caseLawReplayBatches.sourceId, state.source.id));
            expect(receipts).toHaveLength(1);
            // Completed on the first pass: no failure, no retry.
            expect(receipts.at(0)).toMatchObject({
              status: "completed",
              blocked: 0,
              failed: 0,
              retryAt: null,
              failureCode: null,
            });
            expect((await state.checkpoint())?.cursor).toBe(
              receipts.at(0)?.firstDecisionId,
            );
            // The receipt ends the raw input for this parser and says what
            // the write was, never that this raw input was parsed into it.
            expect(
              await db
                .select({
                  decisionId: caseLawReplayBlocked.decisionId,
                  reason: caseLawReplayBlocked.reason,
                  detail: caseLawReplayBlocked.detail,
                })
                .from(caseLawReplayBlocked)
                .where(eq(caseLawReplayBlocked.sourceId, state.source.id)),
            ).toEqual([
              {
                decisionId:
                  receipts.at(0)?.firstDecisionId ??
                  panic("Expected the completed receipt"),
                reason: REPLAY_KEPT_OBSERVATION_REASON,
                detail: "kept observation",
              },
            ]);
            const decisions = await db
              .select()
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, state.source.id));
            expect(
              decisions.every(({ parserVersion }) => parserVersion === 1),
            ).toBe(true);
            expect(
              fake.requests.filter(({ method }) => method === "PUT"),
            ).toHaveLength(0);
          },
        });
      } finally {
        fake.stop();
      }
    });

    test("canonical watermark-only work over derivations a complete write would redo ends held, not retried", async () => {
      const state = await fixture(10);
      const [heldId] = state.ids;
      if (heldId === undefined) {
        panic("Expected first fixture decision");
      }
      const fake = startReplayFixtureStorage();
      try {
        await withSlots({
          run: async ([slot]) => {
            expect(
              await tick({
                fixture: state,
                slot,
                canonical: canonicalReplay(true),
                maxRows: 1,
              }),
            ).toMatchObject({
              attempted: 1,
              applied: 0,
              blocked: 1,
              errors: 0,
            });
            expect(
              (
                await db
                  .select()
                  .from(caseLawReplayBatches)
                  .where(eq(caseLawReplayBatches.firstDecisionId, heldId))
              ).at(0),
            ).toMatchObject({
              status: "blocked",
              outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
              blocked: 1,
              failed: 0,
              retryAt: null,
              failureCode: null,
            });
            expect((await state.checkpoint())?.cursor).toBe(heldId);
            const decisions = await db
              .select()
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, state.source.id));
            expect(
              decisions.every(({ parserVersion }) => parserVersion === 1),
            ).toBe(true);
            expect(
              fake.requests.filter(({ method }) => method === "PUT"),
            ).toHaveLength(0);
          },
        });
      } finally {
        fake.stop();
      }
    });

    test("canonical winner-settled and winner-redacted rows cannot receive a completed receipt without their parser stamp", async () => {
      for (const winner of ["settled", "redacted"] as const) {
        const state = await fixture(3);
        const id = state.ids.at(0);
        if (id === undefined) {
          panic("Expected first fixture decision");
        }
        await db
          .update(caseLawDecisions)
          .set({ sourceRawS3Key: `fixture/${id}` })
          .where(eq(caseLawDecisions.id, id));
        const fake = startReplayFixtureStorage();
        try {
          await withSlots({
            run: async ([slot]) => {
              const held = fake.holdNext({
                method: "PUT",
                keyIncludes: "case-law/raw/",
              });
              const running = tick({
                fixture: state,
                slot,
                maxRows: 1,
                canonical: canonicalReplay(),
                signal: AbortSignal.timeout(10_000),
              });
              try {
                const reached = await Promise.race([
                  held.reached.then(() => "held" as const),
                  running.then(() => "finished" as const),
                ]);
                expect(reached).toBe("held");
                await db
                  .update(caseLawDecisions)
                  .set({
                    sourceObservationOrder: 10_000n,
                    ...(winner === "redacted"
                      ? { redactedAt: new Date("2026-10-01T00:00:00Z") }
                      : {}),
                  })
                  .where(eq(caseLawDecisions.id, id));
              } finally {
                held.release();
                await running;
              }
              expect(await running).toMatchObject({
                status: winner === "redacted" ? "row-limit" : "failed",
                attempted: 1,
                errors: winner === "redacted" ? 0 : 1,
                applied: 0,
                blocked: winner === "redacted" ? 1 : 0,
              });
              const receipts = await db
                .select()
                .from(caseLawReplayBatches)
                .where(eq(caseLawReplayBatches.sourceId, state.source.id));
              expect(receipts.at(0)).toMatchObject({
                status: winner === "redacted" ? "blocked" : "reserved",
                applied: 0,
                blocked: winner === "redacted" ? 1 : 0,
              });
              expect(
                (
                  await db
                    .select()
                    .from(caseLawReplayBlocked)
                    .where(eq(caseLawReplayBlocked.sourceId, state.source.id))
                ).at(0)?.reason,
              ).toBeUndefined();
              expect(
                (
                  await db
                    .select()
                    .from(caseLawDecisions)
                    .where(eq(caseLawDecisions.id, id))
                ).at(0)?.parserVersion,
              ).toBe(1);
            },
          });
        } finally {
          fake.stop();
        }
      }
    });

    test("crash-recovered database stamps are recorded as applied without reading raw storage", async () => {
      const state = await fixture(3);
      const batch = await state.store.reserveBatch(
        state.source,
        "2026-10-01",
        healthy(),
      );
      if (batch.type !== "reserved") {
        panic("Expected reserved replay receipt");
      }
      await persistParsedFixture(batch.batch);
      await db
        .update(caseLawDecisions)
        .set({
          citationExtractionVersion: CASE_LAW_CITATION_EXTRACTION_VERSION,
          reviewExtractionVersion: CASE_LAW_REVIEW_EXTRACTION_VERSION,
        })
        .where(eq(caseLawDecisions.id, batch.batch.decisionId));
      await withSlots({
        run: async ([slot]) => {
          const canonical = {
            ...canonicalReplay(),
            readStoredRaw: async () =>
              panic("Crash recovery must not read raw storage"),
          };
          expect(
            await tick({ fixture: state, slot, maxRows: 1, canonical }),
          ).toMatchObject({
            applied: 1,
            blocked: 0,
          });
          expect(
            (
              await db
                .select()
                .from(caseLawReplayBatches)
                .where(eq(caseLawReplayBatches.id, batch.batch.id))
            ).at(0),
          ).toMatchObject({ status: "completed", applied: 1 });
        },
      });
    });

    test("a crash-recovered row whose citations no stamp proves is parsed again", async () => {
      const state = await fixture(3);
      const batch = await state.store.reserveBatch(
        state.source,
        "2026-10-01",
        healthy(),
      );
      if (batch.type !== "reserved") {
        panic("Expected reserved replay receipt");
      }
      const rawKey =
        batch.batch.sourceRawS3Key ?? panic("Expected a reserved raw input");
      // The parse stamps of a write that recorded no citation version.
      await persistParsedFixture(batch.batch);
      const reads: string[] = [];
      const fake = startReplayFixtureStorage();
      try {
        await withSlots({
          run: async ([slot]) => {
            const canonical = {
              ...canonicalReplay(),
              readStoredRaw: async (key: string) => {
                reads.push(key);
                return new TextEncoder().encode(
                  "<html>stored fixture judgment</html>",
                );
              },
            };
            expect(
              await tick({ fixture: state, slot, maxRows: 1, canonical }),
            ).toMatchObject({
              attempted: 1,
            });
            expect(reads).toContain(rawKey);
          },
        });
      } finally {
        fake.stop();
      }
    });

    test("homing a legacy input requires a separately charged parse of its canonical key", async () => {
      const state = await fixture(1);
      const id = state.ids.at(0);
      if (id === undefined) {
        panic("Expected the homing fixture decision");
      }
      for (const otherId of state.ids.slice(1)) {
        await db
          .update(caseLawDecisions)
          .set({ parserVersion: 3 })
          .where(eq(caseLawDecisions.id, otherId));
      }
      const legacyKey = `fixture/legacy/${id}`;
      const canonicalKey = rawSourcePayloadKey({
        owner: {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId: state.source.id,
          documentId: id,
        },
        data: "<html>stored fixture judgment</html>",
      });
      expect(canonicalKey).not.toBe(legacyKey);
      await db
        .update(caseLawDecisions)
        .set({ sourceRawS3Key: legacyKey })
        .where(eq(caseLawDecisions.id, id));
      const logged: object[] = [];
      const onPreview = (_decisionId: string, record: object) => {
        logged.push(record);
      };
      const fake = startReplayFixtureStorage();
      try {
        await withSlots({
          run: async ([slot]) => {
            const first = await tick({
              fixture: state,
              slot,
              maxRows: 1,
              canonical: { ...canonicalReplay(), onPreview },
            });
            expect(first).toMatchObject({
              attempted: 1,
              applied: 0,
              errors: 1,
            });
            // The legacy key names no digest, so the write says it read a
            // payload nothing could compare.
            const unnamedPayloadsLogged = {
              event: "case_law.replay.unnamed_payloads",
              sourceId: state.source.id,
              decisionId: id,
              targetParserVersion: 2,
              unnamedPayloads: { packed: 0, other: 1 },
            };
            expect(logged).toEqual([unnamedPayloadsLogged]);
            expect(
              (
                await db
                  .select()
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, id))
              ).at(0),
            ).toMatchObject({
              parserVersion: 2,
              sourceRawS3Key: canonicalKey,
              parsedSourceRawS3Key: null,
            });
            expect(
              await db
                .select()
                .from(caseLawReplayBlocked)
                .where(eq(caseLawReplayBlocked.sourceId, state.source.id)),
            ).toHaveLength(0);
            state.advanceTime(BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs);
            expect(
              await tick({
                fixture: state,
                slot,
                maxRows: 1,
                canonical: canonicalReplay(),
              }),
            ).toMatchObject({ status: "budget-exhausted", attempted: 0 });
            const writesAfterHoming = fake.requests.filter(
              ({ method }) => method === "PUT",
            ).length;
            expect(writesAfterHoming).toBeGreaterThan(0);
            state.nextDay();
            expect(
              await tick({
                fixture: state,
                slot,
                maxRows: 1,
                canonical: { ...canonicalReplay(), onPreview },
              }),
            ).toMatchObject({
              attempted: 1,
              errors: 0,
              applied: 0,
              blocked: 0,
            });
            // The canonical key names its payload: nothing to add.
            expect(logged).toEqual([unnamedPayloadsLogged]);
            expect(
              (
                await db
                  .select()
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, id))
              ).at(0),
            ).toMatchObject({
              parserVersion: 2,
              sourceRawS3Key: canonicalKey,
              parsedSourceRawS3Key: canonicalKey,
            });
            const reservations = await db
              .select()
              .from(caseLawReplayBatches)
              .where(eq(caseLawReplayBatches.sourceId, state.source.id));
            expect(reservations).toHaveLength(2);
            expect(
              reservations.find((row) => row.sourceRawS3Key === legacyKey),
            ).toMatchObject({
              status: "superseded",
              applied: 0,
              blocked: 0,
            });
            expect(
              reservations.find((row) => row.sourceRawS3Key === canonicalKey),
            ).toMatchObject({
              status: "completed",
              outcome: REPLAY_ROW_OUTCOME.UNCHANGED,
              applied: 0,
            });
            expect(
              await db
                .select()
                .from(caseLawReplayDailyRows)
                .where(eq(caseLawReplayDailyRows.sourceId, state.source.id)),
            ).toHaveLength(2);
            expect(
              (
                await db
                  .select()
                  .from(caseLawReplayBlocked)
                  .where(eq(caseLawReplayBlocked.sourceId, state.source.id))
              ).at(0),
            ).toMatchObject({
              sourceRawS3Key: canonicalKey,
              outcome: "unchanged",
            });
            expect(
              await tick({
                fixture: state,
                slot,
                maxRows: 1,
                canonical: canonicalReplay(),
              }),
            ).toMatchObject({
              status: "complete",
              attempted: 0,
              applied: 0,
              blocked: 0,
              errors: 0,
            });
            expect(
              fake.requests.filter(({ method }) => method === "PUT"),
            ).toHaveLength(writesAfterHoming);
          },
        });
      } finally {
        fake.stop();
      }
    });

    test("canonical dry-run persists budgeted preview receipts while leaving decisions untouched", async () => {
      const state = await fixture(3, "dry-run");
      const before = await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, state.source.id));
      const fake = startReplayFixtureStorage();
      try {
        await withSlots({
          run: async ([slot]) => {
            const visited: string[] = [];
            const events: object[] = [];
            const canonical = {
              ...canonicalReplay(),
              onPreview: (id: string, record: object) => {
                visited.push(id);
                events.push(record);
              },
            };
            await tick({ fixture: state, slot, maxRows: 1, canonical });
            await tick({ fixture: state, slot, maxRows: 1, canonical });
            expect(visited).toEqual(state.ids.slice(0, 2));
            // Each event says what the write would change, as flags and
            // numbers: the re-parsed text never reaches the log.
            for (const event of events) {
              expect(event).toMatchObject({
                event: "case_law.replay.preview",
                outcomes: { [REPLAY_ROW_OUTCOME.WOULD_APPLY]: 1 },
                fieldPreview: {
                  type: "previewed",
                  document: { textChanged: true },
                },
                notCompared: REPLAY_NOT_COMPARED,
              });
              expect(JSON.stringify(event)).not.toContain(
                "Fixture judgment rederived",
              );
            }
            expect(
              await db
                .select()
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.sourceId, state.source.id)),
            ).toEqual(before);
            const receipts = await db
              .select()
              .from(caseLawReplayBatches)
              .where(eq(caseLawReplayBatches.sourceId, state.source.id));
            expect(receipts).toHaveLength(2);
            expect(
              receipts.every(
                (row) =>
                  row.id.endsWith(":dry-run") &&
                  row.status === "completed" &&
                  row.failed === 0 &&
                  row.applied === 0,
              ),
            ).toBe(true);
            expect(
              await db
                .select()
                .from(caseLawReplayDailyRows)
                .where(eq(caseLawReplayDailyRows.sourceId, state.source.id)),
            ).toHaveLength(2);
            expect(fake.requests).toHaveLength(0);
          },
        });
      } finally {
        fake.stop();
      }
    });

    test.each(["dry-run", "enrolled"] as const)(
      "a stored payload that is not the one its key names is refused, logged by row and key, and never retried (%s)",
      async (mode) => {
        const state = await fixture(3, mode);
        const [refusedId] = state.ids;
        if (refusedId === undefined) {
          panic("Expected first fixture decision");
        }
        const decisions = async () =>
          await db
            .select()
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, state.source.id));
        const before = await decisions();
        const rawKey =
          before.find(({ id }) => id === refusedId)?.sourceRawS3Key ??
          panic("Expected the fixture's raw key");
        const mismatch = `${rawKey} holds bytes of SHA-256 ${sha256Hex("<html>stored fixture")}, not the ones its key names`;
        const fake = startReplayFixtureStorage();
        try {
          await withSlots({
            run: async ([slot]) => {
              const logged: object[] = [];
              await tick({
                fixture: state,
                slot,
                maxRows: 1,
                canonical: {
                  ...canonicalReplay(),
                  readStoredRaw: async () =>
                    new TextEncoder().encode("<html>stored fixture"),
                  onPreview: (_decisionId, record) => {
                    logged.push(record);
                  },
                },
              });
              expect(logged).toEqual([
                expect.objectContaining({
                  event: "case_law.replay.preview",
                  decisionId: refusedId,
                  outcomes: expect.objectContaining({
                    [REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH]: 1,
                  }),
                  payloadMismatches: [mismatch],
                }),
              ]);
              expect(await decisions()).toEqual(before);
              expect(
                fake.requests.filter(({ method }) => method === "PUT"),
              ).toHaveLength(0);
              const batches = await db
                .select()
                .from(caseLawReplayBatches)
                .where(eq(caseLawReplayBatches.firstDecisionId, refusedId));
              expect(batches).toHaveLength(1);
              expect(batches.at(0)).toMatchObject({
                failed: 0,
                retryAt: null,
                failureCode: null,
              });
              if (mode === "enrolled") {
                expect(
                  await db
                    .select({
                      decisionId: caseLawReplayBlocked.decisionId,
                      reason: caseLawReplayBlocked.reason,
                      detail: caseLawReplayBlocked.detail,
                    })
                    .from(caseLawReplayBlocked)
                    .where(eq(caseLawReplayBlocked.sourceId, state.source.id)),
                ).toEqual([
                  {
                    decisionId: refusedId,
                    reason: "raw-fidelity-lost",
                    detail: `${REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH}: ${mismatch}`,
                  },
                ]);
              }
            },
          });
        } finally {
          fake.stop();
        }
      },
    );

    test("a row held until a complete observation ends blocked and is not attempted again past the retry backoff", async () => {
      const state = await fixture(3);
      const [heldId, nextId] = state.ids;
      if (heldId === undefined || nextId === undefined) {
        panic("Expected fixture decisions");
      }
      await withSlots({
        run: async ([slot]) => {
          const replayed: string[] = [];
          const options = {
            fixture: state,
            slot,
            maxRows: 1,
            held: new Set([heldId]),
            onReplay: (decisionId: string) => {
              replayed.push(decisionId);
            },
          } satisfies TickOptions;
          expect(await tick(options)).toMatchObject({
            attempted: 1,
            applied: 0,
            blocked: 1,
            errors: 0,
          });
          const receipt = async () =>
            (
              await db
                .select()
                .from(caseLawReplayBatches)
                .where(eq(caseLawReplayBatches.firstDecisionId, heldId))
            ).at(0);
          // A typed end, not a retry: no failure, no backoff, no reservation.
          const ended = await receipt();
          expect(ended).toMatchObject({
            status: "blocked",
            outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
            blocked: 1,
            failed: 0,
            retryAt: null,
            failureCode: null,
          });
          expect((await state.checkpoint())?.cursor).toBe(heldId);
          // Past the longest backoff a retried row waits for, the next tick
          // moves on and leaves the held row as it ended.
          state.advanceTime(BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs);
          await tick(options);
          expect(replayed).toEqual([heldId, nextId]);
          expect(await receipt()).toMatchObject({
            status: "blocked",
            outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
            attempts: ended?.attempts,
            readmissions: ended?.readmissions,
            retryAt: null,
          });
        },
      });
    });

    test("a held row is read once more in its parser generation, then stays held", async () => {
      const state = await fixture(10);
      const [heldId] = state.ids;
      if (heldId === undefined) {
        panic("Expected the fixture decision");
      }
      // Only the held row lags, so the sweep comes back to it.
      for (const otherId of state.ids.slice(1)) {
        await db
          .update(caseLawDecisions)
          .set({ parserVersion: 3 })
          .where(eq(caseLawDecisions.id, otherId));
      }
      await withSlots({
        run: async ([slot]) => {
          const replayed: string[] = [];
          const options = {
            fixture: state,
            slot,
            maxRows: 1,
            held: new Set([heldId]),
            onReplay: (decisionId: string) => {
              replayed.push(decisionId);
            },
          } satisfies TickOptions;
          const receipt = async () =>
            (
              await db
                .select()
                .from(caseLawReplayBatches)
                .where(eq(caseLawReplayBatches.firstDecisionId, heldId))
            ).at(0);
          await tick(options);
          const first = await receipt();
          expect(first).toMatchObject({
            status: "blocked",
            outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
            readmissions: 0,
          });
          // Readmitted once, so a row held before a replay could derive it
          // again from its stored document is read with that replay.
          state.advanceTime(BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs);
          await tick(options);
          expect(replayed).toEqual([heldId, heldId]);
          const second = await receipt();
          expect(second).toMatchObject({
            status: "blocked",
            outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
            readmissions: 1,
          });
          // Held again, it stays held: no third read.
          state.advanceTime(BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs);
          await tick(options);
          expect(replayed).toEqual([heldId, heldId]);
          expect(await receipt()).toMatchObject({
            status: "blocked",
            outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
            attempts: second?.attempts,
            readmissions: 1,
          });
        },
      });
    });

    test("at a budget of one row a day, a held row waits its turn: every row is reached before its one readmission", async () => {
      const state = await fixture(1);
      const [heldId, secondId, thirdId] = state.ids;
      if (
        heldId === undefined ||
        secondId === undefined ||
        thirdId === undefined
      ) {
        panic("Expected the fixture decisions");
      }
      await withSlots({
        run: async ([slot]) => {
          const replayed: string[] = [];
          const options = {
            fixture: state,
            slot,
            maxRows: 1,
            held: new Set([heldId]),
            onReplay: (decisionId: string) => {
              replayed.push(decisionId);
            },
          } satisfies TickOptions;
          // One tick a day: the sweep goes on past the held row, and comes
          // back to it only once it has reached the others.
          for (const _day of [1, 2, 3, 4, 5]) {
            await tick(options);
            state.advanceTime(24 * 60 * 60_000);
          }
          expect(replayed.slice(0, 4)).toEqual([
            heldId,
            secondId,
            thirdId,
            heldId,
          ]);
          expect(replayed.filter((id) => id === heldId)).toHaveLength(2);
        },
      });
    });

    test("a held row readmitted once its stored document can derive it completes in one pass, with no retry and no further raw read", async () => {
      const state = await fixture(10);
      const [heldId] = state.ids;
      if (heldId === undefined) {
        panic("Expected the fixture decision");
      }
      // Only the held row lags, so the sweep comes back to it.
      for (const otherId of state.ids.slice(1)) {
        await db
          .update(caseLawDecisions)
          .set({ parserVersion: 3 })
          .where(eq(caseLawDecisions.id, otherId));
      }
      const reads: string[] = [];
      const canonical = {
        ...canonicalReplay(true),
        readStoredRaw: async (key: string) => {
          reads.push(key);
          return new TextEncoder().encode(
            "<html>stored fixture judgment</html>",
          );
        },
      };
      const [stored] = await db
        .select({ key: caseLawDecisions.sourceRawS3Key })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, heldId));
      const heldReads = () => reads.filter((key) => key === stored?.key).length;
      const receipt = async () =>
        (
          await db
            .select()
            .from(caseLawReplayBatches)
            .where(eq(caseLawReplayBatches.firstDecisionId, heldId))
        ).at(0);
      const fake = startReplayFixtureStorage();
      try {
        await withSlots({
          run: async ([slot]) => {
            // Its derivations behind and no stored document to derive them
            // from: held.
            await tick({ fixture: state, slot, canonical, maxRows: 1 });
            expect(await receipt()).toMatchObject({
              status: "blocked",
              outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
              readmissions: 0,
            });
            // One pass reads the raw once: its preview and the write the
            // held preview admits share the read.
            expect(heldReads()).toBe(1);

            // The row now stores a document; its readmission derives the
            // row again from it and ends there.
            await db
              .update(caseLawDecisions)
              .set({ fulltext: "Rozsudek uložený u rozhodnutí." })
              .where(eq(caseLawDecisions.id, heldId));
            state.advanceTime(BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs);
            await tick({ fixture: state, slot, canonical, maxRows: 1 });
            const completed = await receipt();
            expect(completed).toMatchObject({
              status: "completed",
              outcome: REPLAY_ROW_OUTCOME.APPLIED,
              readmissions: 1,
              failed: 0,
              retryAt: null,
              failureCode: null,
            });
            // The readmitted pass reads it once more, and completes.
            expect(heldReads()).toBe(2);
            const [row] = await db
              .select({
                parserVersion: caseLawDecisions.parserVersion,
                citationExtractionVersion:
                  caseLawDecisions.citationExtractionVersion,
              })
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, heldId));
            expect(row).toEqual({
              parserVersion: 1,
              citationExtractionVersion: CASE_LAW_CITATION_EXTRACTION_VERSION,
            });

            // Its receipt ends it: later ticks never read it again.
            for (const _later of [1, 2]) {
              state.advanceTime(BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs);
              await tick({ fixture: state, slot, canonical, maxRows: 1 });
            }
            expect(heldReads()).toBe(2);
            expect(await receipt()).toMatchObject({
              status: "completed",
              attempts: completed?.attempts,
              retryAt: null,
            });
          },
        });
      } finally {
        fake.stop();
      }
    });

    test("a failed dry-run tick leaves its cursor before the row and retries after durable backoff", async () => {
      const state = await fixture(3, "dry-run");
      const before = await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, state.source.id));
      await withSlots({
        run: async ([slot]) => {
          const canonical = canonicalReplay();
          let fail = true;
          const inspected: string[] = [];
          const adapter = {
            ...canonical.adapter,
            reparseStoredRaw: (stored) => {
              inspected.push(stored.caseNumber);
              if (fail) {
                throw new TypeError("fixture adapter failure");
              }
              return canonical.adapter.reparseStoredRaw(stored);
            },
          } satisfies SourceAdapter;
          const logged: object[] = [];
          expect(
            (
              await tick({
                fixture: state,
                slot,
                canonical: {
                  adapter,
                  onPreview: (_decisionId, record) => {
                    logged.push(record);
                  },
                },
              })
            ).status,
          ).toBe("retryable");
          expect(logged).toEqual([
            expect.objectContaining({ event: "case_law.replay.preview" }),
            {
              event: "case_law.replay.row_failure",
              sourceId: state.source.id,
              decisionId: state.ids.at(0),
              haltReason: "adapter-exception",
              failureScope: "row",
              failureCode: "adapter-exception",
              messageClass: "adapter",
              stage: "reparse",
              errorName: "TypeError",
            },
          ]);
          expect(inspected).toEqual(["engine-0"]);
          const cursor = async () =>
            (
              await db
                .select()
                .from(databaseBackfillStates)
                .where(
                  eq(
                    databaseBackfillStates.name,
                    `case-law-replay:${state.source.id}:2:dry-run`,
                  ),
                )
            ).at(0)?.cursor;
          expect(await cursor()).toBeUndefined();
          const failed = (
            await db
              .select()
              .from(caseLawReplayBatches)
              .where(eq(caseLawReplayBatches.sourceId, state.source.id))
          ).at(0);
          expect(failed).toMatchObject({
            failed: 1,
            attempts: 1,
            failureCode: "adapter-exception",
          });
          expect(failed?.retryAt).toEqual(
            new Date(state.now() + BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs),
          );
          await tick({
            fixture: state,
            slot,
            canonical: { adapter },
            maxRows: 1,
          });
          expect(inspected).toHaveLength(1);
          expect(await cursor()).toBeUndefined();
          fail = false;
          state.advanceTime(BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs);
          await tick({
            fixture: state,
            slot,
            canonical: { adapter },
            maxRows: 1,
          });
          expect(inspected).toEqual(["engine-0", "engine-0"]);
          expect(await cursor()).toBe(state.ids.at(0));
          expect(
            (
              await db
                .select()
                .from(caseLawReplayBatches)
                .where(eq(caseLawReplayBatches.sourceId, state.source.id))
            ).at(0),
          ).toMatchObject({ failed: 0, attempts: 2, retryAt: null });
          expect(
            await db
              .select()
              .from(caseLawReplayDailyRows)
              .where(eq(caseLawReplayDailyRows.sourceId, state.source.id)),
          ).toHaveLength(1);
          expect(
            await db
              .select()
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, state.source.id)),
          ).toEqual(before);
        },
      });
    });

    test("a PDF engine that fails to load once closes no row", async () => {
      const state = await fixture(3, "dry-run");
      await withSlots({
        run: async ([slot]) => {
          const canonical = canonicalReplay();
          const inspected: string[] = [];
          let reads = 0;
          const load = courtPdfEngineLoader(async () => {
            reads += 1;
            if (reads === 1) {
              throw new RangeError("fixture: no memory for the engine");
            }
            return await Bun.file(
              Bun.resolveSync(
                "@stll/pdf-engine/darkline.wasm",
                import.meta.dir,
              ),
            ).arrayBuffer();
          });
          const adapter = {
            ...canonical.adapter,
            reparseStoredRaw: async (stored) => {
              inspected.push(stored.caseNumber);
              await courtPdfOutcome(load);
              return canonical.adapter.reparseStoredRaw(stored);
            },
          } satisfies SourceAdapter;
          const logged: object[] = [];
          const stopped = await tick({
            fixture: state,
            slot,
            canonical: {
              adapter,
              onPreview: (_decisionId, record) => {
                logged.push(record);
              },
            },
          });
          expect(stopped.status).toBe("failed");
          expect(logged).toContainEqual({
            event: "case_law.replay.row_failure",
            sourceId: state.source.id,
            decisionId: state.ids.at(0),
            haltReason: "unexpected",
            failureScope: "systemic",
            failureCode: "unexpected",
            messageClass: "unexpected",
            stage: "reparse",
            errorName: "CourtPdfEngineError",
          });
          expect(inspected).toEqual(["engine-0"]);
          const receipts = async () =>
            await db
              .select()
              .from(caseLawReplayBatches)
              .where(eq(caseLawReplayBatches.sourceId, state.source.id));
          const checkpoint = async () =>
            await db
              .select()
              .from(databaseBackfillStates)
              .where(
                eq(
                  databaseBackfillStates.name,
                  `case-law-replay:${state.source.id}:2:dry-run`,
                ),
              );
          expect(await receipts()).toEqual([
            expect.objectContaining({
              failed: 1,
              attempts: 0,
              failureCode: "unexpected",
              outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
            }),
          ]);
          expect(await checkpoint()).toEqual([]);

          state.advanceTime(BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs);
          await tick({
            fixture: state,
            slot,
            canonical: { adapter },
            maxRows: 3,
          });
          expect(inspected).toEqual([
            "engine-0",
            "engine-0",
            "engine-1",
            "engine-2",
          ]);
          expect((await receipts()).map(({ failed }) => failed)).toEqual([
            0, 0, 0,
          ]);
          expect((await checkpoint()).at(0)?.cursor).toBe(state.ids.at(2));
        },
      });
    });

    test("lease cleanup uses a fresh schema-lane handle and survives a concurrent exclusive upgrade", async () => {
      const state = await fixture(3);
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const upgrade = openClient();
        const cleanup = openClient();
        // The lease is taken before the upgrade holds the lane, so a short
        // budget is enough; a zero budget refuses even an uncontended grant.
        const acquireDb: ScopedDb = async (work) =>
          await runUnderCorpusSchemaLane({
            database: db,
            work,
            laneWaitMs: 1000,
          });
        const retryReached = Promise.withResolvers<undefined>();
        const resume = Promise.withResolvers<undefined>();
        const releaseDb: ScopedDb = async (work) =>
          await runUnderCorpusSchemaLane({
            database: cleanup.db,
            work,
            laneWaitMs: 1000,
            sleep: async () => {
              retryReached.resolve(undefined);
              await resume.promise;
            },
          });
        const lease = await acquireCaseLawSourceIngestionLease({
          scopedDb: acquireDb,
          sourceId: state.source.id,
          releaseDb,
        });
        if (lease === null) {
          panic("Expected available source lease");
        }
        await upgrade.sql.unsafe(CORPUS_SCHEMA_LANE_LOCK_SQL);
        const releasing = lease.release();
        try {
          await retryReached.promise;
          expect(
            (
              await db
                .select()
                .from(caseLawSources)
                .where(eq(caseLawSources.id, state.source.id))
            ).at(0)?.ingestionLeaseToken,
          ).toBe(lease.leaseToken);
        } finally {
          await upgrade.sql.unsafe(CORPUS_SCHEMA_LANE_UNLOCK_SQL);
          resume.resolve(undefined);
          await releasing;
        }
        expect(
          (
            await db
              .select()
              .from(caseLawSources)
              .where(eq(caseLawSources.id, state.source.id))
          ).at(0)?.ingestionLeaseToken,
        ).toBeNull();
        const next = await acquireCaseLawSourceIngestionLease({
          scopedDb,
          sourceId: state.source.id,
        });
        expect(next).not.toBeNull();
        await next?.release();
      });
    });

    test("a tick deadline cancels a held S3 read and releases the source lease and heavy slot after persisting failure", async () => {
      const state = await fixture(3);
      const id = state.ids.at(0);
      if (id === undefined) {
        panic("Expected first fixture decision");
      }
      const fake = startReplayFixtureStorage();
      const rawKey = rawSourcePayloadKey({
        owner: {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId: state.source.id,
          documentId: id,
        },
        data: "stored fixture bytes",
      });
      await db
        .update(caseLawDecisions)
        .set({ sourceRawS3Key: rawKey })
        .where(eq(caseLawDecisions.id, id));
      fake.put(envBase.S3_BUCKET, rawKey, "stored fixture bytes");
      const held = fake.holdNext({
        method: "GET",
        keyIncludes: rawKey,
      });
      const controller = new AbortController();
      try {
        await withSlots({
          run: async ([slot, contender]) => {
            const running = Result.tryPromise(async () =>
              tick({
                fixture: state,
                slot,
                maxRows: 1,
                signal: AbortSignal.any([
                  controller.signal,
                  AbortSignal.timeout(3000),
                ]),
                canonical: { ...canonicalReplay(), readStoredRaw: "s3" },
              }),
            );
            try {
              await Promise.race([
                held.reached,
                running.then(() =>
                  panic(
                    "Expected the raw GET to remain in flight until deadline",
                  ),
                ),
              ]);
              controller.abort(
                new DOMException("fixture tick deadline", "TimeoutError"),
              );
              const result = await running;
              if (result.isErr()) {
                throw result.error;
              }
              expect(result.value).toMatchObject({
                status: "time-limit",
                attempted: 1,
                applied: 0,
                errors: 1,
              });
              const receipt = (
                await db
                  .select()
                  .from(caseLawReplayBatches)
                  .where(eq(caseLawReplayBatches.sourceId, state.source.id))
              ).at(0);
              expect(receipt).toMatchObject({
                status: "reserved",
                attempts: 0,
                failureCode: "tick-deadline",
                failureMessageClass: "deadline",
              });
              expect(receipt?.retryAt).not.toBeNull();
              expect(
                (
                  await db
                    .select()
                    .from(caseLawSources)
                    .where(eq(caseLawSources.id, state.source.id))
                ).at(0)?.ingestionLeaseToken,
              ).toBeNull();
              const acquired = await contender.tryAcquire();
              expect(acquired.isOk() && acquired.value).toBe(true);
              await contender.release();
              const lease = await acquireCaseLawSourceIngestionLease({
                scopedDb,
                sourceId: state.source.id,
              });
              expect(lease).not.toBeNull();
              await lease?.release();
            } finally {
              controller.abort();
              held.release();
              await running;
            }
          },
        });
      } finally {
        held.release();
        fake.stop();
      }
    });

    test("the tick signal cancels a real blocked database query and releases its maintenance lane", async () => {
      expect(envBase.DATABASE_URL).toBe(databaseUrl);
      const state = await fixture(3);
      const id = state.ids.at(0);
      if (id === undefined) {
        panic("Expected first fixture decision");
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const blocker = openClient();
        const observer = openClient();
        const controller = new AbortController();
        const backend = Promise.withResolvers<number>();
        await blocker.sql.unsafe("BEGIN");
        await blocker.sql.unsafe(
          "SELECT id FROM case_law_decisions WHERE id = $1 FOR UPDATE",
          [id],
        );
        const running = Result.tryPromise(async () =>
          withLongRunningConnection(
            {
              statementTimeout: 10_000,
              lockTimeout: 10_000,
              signal: AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(BLOCKED_QUERY_DEADLINE_MS * 3),
              ]),
            },
            async ({ connection }) => {
              await connection.unsafe(
                "SELECT pg_advisory_lock(hashtext($1), hashtext($2))",
                ["replay-deadline-fixture", state.source.id],
              );
              const pid = (
                await connection.unsafe<{ pid: number }[]>(
                  "SELECT pg_backend_pid() AS pid",
                )
              ).at(0)?.pid;
              if (pid === undefined) {
                panic("Expected dedicated replay backend");
              }
              backend.resolve(pid);
              await connection.unsafe(
                "UPDATE case_law_decisions SET parser_version = 2 WHERE id = $1",
                [id],
              );
            },
          ),
        );
        try {
          const pid = await Promise.race([
            backend.promise,
            running.then(() =>
              panic("Expected blocked dedicated replay backend"),
            ),
          ]);
          // The backend reports its pid before it sends the UPDATE, so wait
          // for Postgres to show it waiting on the row lock.
          expect(
            await waitForState(async () => {
              const activity = await observer.sql.unsafe<
                { waiting: boolean }[]
              >(
                "SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1",
                [pid],
              );
              return activity.at(0)?.waiting === true;
            }),
          ).toBe(true);
          controller.abort(
            new DOMException("fixture database deadline", "TimeoutError"),
          );
          const result = await running;
          expect(result.isErr()).toBe(true);
          if (result.isErr()) {
            expect(
              result.error instanceof Error
                ? result.error.message
                : JSON.stringify(result.error),
            ).toMatch(/cancel|abort|deadline/u);
          }
          // Session locks are released when the backend exits, which the
          // server finishes after the client has closed its connection.
          expect(
            await waitForState(async () => {
              const alive = await observer.sql.unsafe<{ pid: number }[]>(
                "SELECT pid FROM pg_stat_activity WHERE pid = $1",
                [pid],
              );
              return alive.length === 0;
            }),
          ).toBe(true);
          const acquired = await observer.sql.unsafe<{ acquired: boolean }[]>(
            "SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS acquired",
            ["replay-deadline-fixture", state.source.id],
          );
          expect(acquired.at(0)?.acquired).toBe(true);
          await observer.sql.unsafe(
            "SELECT pg_advisory_unlock(hashtext($1), hashtext($2))",
            ["replay-deadline-fixture", state.source.id],
          );
          expect(
            (
              await db
                .select({ version: caseLawDecisions.parserVersion })
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.id, id))
            ).at(0)?.version,
          ).toBe(1);
        } finally {
          controller.abort();
          await blocker.sql.unsafe("ROLLBACK");
          await running;
        }
      });
    });

    test.each(["injected", "real", "interleaved"] as const)(
      "the scheduled wiring uses %s indicators and stored raw on its dedicated ingestion session",
      async (readerMode) => {
        expect(envBase.DATABASE_URL).toBe(databaseUrl);
        expect(
          envDbLoadGate.DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER,
        ).toBeUndefined();
        expect(envDbLoadGate.DB_LOAD_GATE_EBS_SIGNAL).toBe("disabled");
        const state = await fixture(3);
        const id = state.ids.at(0);
        if (id === undefined) {
          panic("Expected first fixture decision");
        }
        await db
          .update(caseLawSources)
          .set({ adapterKey: ADAPTER_KEYS.EU_ECJ })
          .where(eq(caseLawSources.id, state.source.id));
        const oldEnabled = process.env["CASE_LAW_REPLAY_ENABLED"];
        const oldKill = process.env["CASE_LAW_REPLAY_KILL_SWITCH"];
        const oldDisabled = process.env["CASE_LAW_REPLAY_DISABLED_SOURCES"];
        testState.setEnv("CASE_LAW_REPLAY_ENABLED", "true");
        testState.setEnv("CASE_LAW_REPLAY_KILL_SWITCH", "false");
        testState.setEnv("CASE_LAW_REPLAY_DISABLED_SOURCES", "");
        const fake = startReplayFixtureStorage();
        const rawKey = rawSourcePayloadKey({
          owner: {
            family: RAW_SOURCE_FAMILY.CASE_LAW,
            sourceId: state.source.id,
            documentId: id,
          },
          data: "<html>stored fixture judgment</html>",
        });
        fake.put(
          envBase.S3_BUCKET,
          rawKey,
          "<html>stored fixture judgment</html>",
          "text/html",
        );
        const roles: string[] = [];
        const rootRoles: string[] = [];
        try {
          const canonical = canonicalReplay(
            false,
            PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ],
          );
          const enrolment = {
            ...OFF_REPLAY_ENROLMENT_FIXTURE,
            [ADAPTER_KEYS.EU_ECJ]: {
              mode: "enrolled",
              dailyBudget: 3,
              reviewedDryRun: "fixture",
            },
          } as const;
          const rows = readerMode === "interleaved" ? 3 : 1;
          const signal = AbortSignal.timeout(10_000);
          const chunkStop = new AbortController();
          const order: string[] = [];
          // Neither writer yields until its peer stands in the lane's line.
          // A waiter polls without blocking, so Postgres never shows it as
          // waiting; it shows as a session holding the line key shared.
          const waitForQueue = async (onHolder: HolderQuery) =>
            await waitForExternalState({
              description: "the next writer queues on the maintenance lane",
              read: async () => (await othersInLaneLine(onHolder)) > 0,
            });
          let awaitingChunk = false;
          const loadChunks = async () => {
            for (let chunk = 0; chunk < 2; chunk += 1) {
              const outcome = await enterCaseLawMaintenanceLane({
                mode: "bounded",
                signal: AbortSignal.any([signal, chunkStop.signal]),
                laneWaitMs: 5000,
                workTimeoutMs: 5000,
                statementTimeout: 5000,
                lockTimeout: 5000,
                work: async ({ rootDb }) => {
                  order.push("chunk");
                  await waitForQueue(
                    async (text) => await rootDb.execute(sql.raw(text)),
                  );
                },
              });
              expect(outcome.status).toBe("ran");
            }
          };
          let chunks: Promise<Result<void, unknown>> | undefined;
          const replaying = runReplayTickFixture(signal, {
            enrolment,
            maxRows: rows,
            healthConfig: { busyWindows: [] },
            adapterFor: () => canonical.adapter,
            ...(readerMode !== "real"
              ? {
                  readStoredRaw: async () => {
                    if (readerMode === "interleaved") {
                      order.push("row");
                      if (order.length === 1) {
                        chunks = Result.tryPromise(loadChunks);
                      }
                      awaitingChunk = order.length < 5;
                    }
                    return new TextEncoder().encode(
                      "<html>stored fixture judgment</html>",
                    );
                  },
                  gate: async () => healthy(),
                }
              : {}),
            onIngestionTransaction: async (tx) => {
              roles.push(
                (
                  await tx.execute<{ role: string }>(
                    sql`SELECT current_user AS role`,
                  )
                ).at(0)?.role ?? "missing",
              );
            },
            onRootTransaction: async (tx) => {
              if (awaitingChunk) {
                await waitForQueue(
                  async (text) => await tx.execute(sql.raw(text), "objects"),
                );
                awaitingChunk = false;
              }
              rootRoles.push(
                (
                  await tx.execute<{ role: string }>(
                    sql`SELECT current_user AS role`,
                  )
                ).at(0)?.role ?? "missing",
              );
            },
          });
          const replayed = await Result.tryPromise({
            try: async () => await replaying,
            catch: (cause) => cause,
          });
          if (replayed.isErr()) {
            chunkStop.abort(replayed.error);
          }
          // Joined however the replay ended: teardown never races a chunk.
          const loaded = await chunks;
          if (replayed.isErr()) {
            throw replayed.error;
          }
          const result = replayed.value;
          if (readerMode === "interleaved") {
            expect(
              loaded === undefined || loaded.isOk()
                ? loaded?.status
                : String(loaded.error),
            ).toBe("ok");
            expect(order).toEqual(["row", "chunk", "row", "chunk", "row"]);
          }
          expect(result).toMatchObject({
            applied: rows,
            blocked: 0,
            errors: 0,
          });
          if (readerMode === "real") {
            expect(
              fake.requests.some(
                (request) => request.method === "GET" && request.key === rawKey,
              ),
            ).toBe(true);
          }
          expect(roles.length).toBeGreaterThan(3);
          expect(roles.every((role) => role === "stella_ingestion")).toBe(true);
          expect(rootRoles.length).toBeGreaterThan(1);
          expect(
            rootRoles.every(
              (role) => role !== "stella_ingestion" && role !== "missing",
            ),
          ).toBe(true);
          const row = (
            await db
              .select()
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, id))
          ).at(0);
          expect(row).toMatchObject({
            parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ],
            fulltext: "Fixture judgment rederived from stored bytes.",
            corpusMirrorStatus: "settled",
          });
          expect(row?.sourceRawS3Key).toBe(rawKey);
          expect(row?.parsedSourceRawS3Key).toBe(rawKey);
          expect(
            (
              await db
                .select()
                .from(caseLawReplayBatches)
                .where(eq(caseLawReplayBatches.sourceId, state.source.id))
            ).at(0),
          ).toMatchObject({ status: "completed", applied: 1, attempts: 1 });
          expect(
            fake.requests.some((request) => request.method === "PUT"),
          ).toBe(true);
          expect(
            (
              await db
                .select()
                .from(caseLawSources)
                .where(eq(caseLawSources.id, state.source.id))
            ).at(0)?.ingestionLeaseToken,
          ).toBeNull();
        } finally {
          fake.stop();
          if (oldEnabled === undefined) {
            testState.deleteEnv("CASE_LAW_REPLAY_ENABLED");
          } else {
            testState.setEnv("CASE_LAW_REPLAY_ENABLED", oldEnabled);
          }
          if (oldKill === undefined) {
            testState.deleteEnv("CASE_LAW_REPLAY_KILL_SWITCH");
          } else {
            testState.setEnv("CASE_LAW_REPLAY_KILL_SWITCH", oldKill);
          }
          if (oldDisabled === undefined) {
            testState.deleteEnv("CASE_LAW_REPLAY_DISABLED_SOURCES");
          } else {
            testState.setEnv("CASE_LAW_REPLAY_DISABLED_SOURCES", oldDisabled);
          }
          await db
            .delete(databaseBackfillStates)
            .where(
              eq(
                databaseBackfillStates.name,
                `case-law-replay:${state.source.id}:${PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ]}`,
              ),
            );
          await db
            .update(caseLawSources)
            .set({ adapterKey: `engine-${state.source.id}` })
            .where(eq(caseLawSources.id, state.source.id));
        }
      },
    );

    test("two ticks use real source leases and session slots to admit one writer", async () => {
      const state = await fixture(3);
      await withSlots({
        run: async ([firstSlot, secondSlot]) => {
          const entered = Promise.withResolvers<undefined>();
          const resume = Promise.withResolvers<undefined>();
          const first = tick({
            fixture: state,
            slot: firstSlot,
            maxRows: 1,
            beforeReplay: async () => {
              entered.resolve(undefined);
              await resume.promise;
            },
          });
          await entered.promise;
          try {
            expect(
              (await tick({ fixture: state, slot: secondSlot, maxRows: 1 }))
                .status,
            ).toBe("lease-unavailable");
            const contender = await secondSlot.tryAcquire();
            expect(contender.isOk() && contender.value).toBe(false);
            expect(await state.checkpoint()).toMatchObject({ cursor: null });
          } finally {
            resume.resolve(undefined);
            await first;
          }
          expect((await first).applied).toBe(1);
          const receipts = await db
            .select()
            .from(caseLawReplayBatches)
            .where(eq(caseLawReplayBatches.sourceId, state.source.id));
          expect(receipts).toHaveLength(1);
          expect(receipts.at(0)?.status).toBe("completed");
          expect((await state.checkpoint())?.cursor).toBe(state.ids.at(0));
          expect(state.metrics.map((report) => report.status)).toEqual([
            "lease-unavailable",
            "row-limit",
          ]);
        },
      });
    });

    test("index build and repair intents let the current replay row finish and prevent another reservation", async () => {
      for (const contenderKind of ["index_build", "index_repair"] as const) {
        const state = await fixture(3);
        const firstId = state.ids.at(0);
        if (firstId === undefined) {
          throw new TypeError("Expected first replay decision");
        }
        await withSlots({
          contenderKind,
          run: async ([replaySlot, indexSlot]) => {
            const acquire = async (slot: typeof replaySlot) => {
              const result = await slot.tryAcquire();
              if (result.isErr()) {
                throw result.error;
              }
              return result.value;
            };
            let batches = 0;
            const report = await tick({
              fixture: state,
              slot: replaySlot,
              beforeReplay: async () => {
                batches += 1;
                expect(await acquire(indexSlot)).toBe(false);
                expect((await state.checkpoint())?.cursor).toBeNull();
              },
            });
            expect(batches).toBe(1);
            expect(report).toMatchObject({
              status: "slot-unavailable",
              attempted: 1,
              applied: 1,
            });
            expect((await state.checkpoint())?.cursor).toBe(state.ids.at(0));
            const receipts = await db
              .select()
              .from(caseLawReplayBatches)
              .where(eq(caseLawReplayBatches.sourceId, state.source.id));
            expect(receipts).toHaveLength(1);
            expect(receipts.at(0)).toMatchObject({
              status: "completed",
              firstDecisionId: state.ids.at(0),
            });
            expect(
              await db
                .select()
                .from(caseLawReplayDailyRows)
                .where(eq(caseLawReplayDailyRows.sourceId, state.source.id)),
            ).toHaveLength(1);
            const decisions = await db
              .select({
                id: caseLawDecisions.id,
                parserVersion: caseLawDecisions.parserVersion,
              })
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, state.source.id));
            expect(
              decisions
                .filter(({ parserVersion }) => parserVersion === 2)
                .map(({ id }) => id),
            ).toEqual([firstId]);
            expect(await acquire(indexSlot)).toBe(true);
            const held = await tick({ fixture: state, slot: replaySlot });
            expect(held).toMatchObject({
              status: "slot-unavailable",
              attempted: 0,
              applied: 0,
            });
            expect(
              await db
                .select()
                .from(caseLawReplayBatches)
                .where(eq(caseLawReplayBatches.sourceId, state.source.id)),
            ).toEqual(receipts);
            expect((await state.checkpoint())?.cursor).toBe(state.ids.at(0));
            await indexSlot.close();
            const resumed = await tick({
              fixture: state,
              slot: replaySlot,
              maxRows: 1,
            });
            expect(resumed.applied).toBe(1);
            expect((await state.checkpoint())?.cursor).toBe(state.ids.at(1));
          },
        });
      }
    });

    test("a gate trip preserves the committed cursor and creates no next reservation", async () => {
      const state = await fixture(3);
      let batches = 0;
      await withSlots({
        run: async ([slot]) => {
          const report = await tick({
            fixture: state,
            slot,
            beforeReplay: async () => {
              batches += 1;
            },
            gate: async () => ({
              kind: batches === 0 ? "normal" : "unknown",
              signals: [],
            }),
          });
          expect(report.status).toBe("held");
          expect(report.applied).toBe(1);
          expect((await state.checkpoint())?.cursor).toBe(state.ids.at(0));
          expect(
            await db
              .select()
              .from(caseLawReplayBatches)
              .where(eq(caseLawReplayBatches.sourceId, state.source.id)),
          ).toHaveLength(1);
        },
      });
    });

    test("daily exhaustion stops writes and a UTC rollover resumes after the durable cursor", async () => {
      const state = await fixture(1);
      await withSlots({
        run: async ([slot]) => {
          expect((await tick({ fixture: state, slot })).status).toBe(
            "budget-exhausted",
          );
          expect((await tick({ fixture: state, slot })).applied).toBe(0);
          state.nextDay();
          expect((await tick({ fixture: state, slot })).applied).toBe(1);
          expect((await state.checkpoint())?.cursor).toBe(state.ids.at(1));
          const charges = await db
            .select()
            .from(caseLawReplayDailyRows)
            .where(eq(caseLawReplayDailyRows.sourceId, state.source.id));
          expect(
            charges.map((row) => row.budgetDay).toSorted(compareCodeUnit),
          ).toEqual(["2026-10-01", "2026-10-02"]);
        },
      });
    });
  });
}

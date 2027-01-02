import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { PL_COURTS_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/pl-courts.metadata-urls";
import { plSnAdapter } from "@stll/case-law-adapters/pl-sn";
import { plTkAdapter } from "@stll/case-law-adapters/pl-tk";
import type { PlTkListingRow } from "@stll/case-law-adapters/pl-tk";
import { plUodoHeldWithoutDetail } from "@stll/case-law-adapters/pl-uodo";
import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  LISTING_EXCLUSION_EVIDENCE,
  LISTING_EXCLUSION_REASON,
  listingIdentityKey,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  ReconciliationBuildOutcome,
  ReconciliationSlicePage,
  ReconciliationSlicePageOptions,
  SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { deferPublisherGate } from "@stll/case-law-ingestion-core/publisher-policy";
import {
  PUBLISHER_REFUSAL_UNTIL,
  PUBLISHER_REFUSED_ITEM,
  storedPublisherRefusalDeadline,
} from "@stll/case-law-ingestion-core/publisher-refusal-hold";
import { publisherSourceRefusalError } from "@stll/case-law-ingestion-core/publisher-refusal.test-helper";
import {
  getPublisherRequestGate,
  registerPublisherRequestGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { fetchPublisher } from "@stll/case-law-ingestion-core/publisher-retry";
import {
  decodeSourceRawEnvelopeObjects,
  encodeSourceRawEnvelope,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
import { defaultConfig } from "@stll/db-load-gate/health";
import { createReconciliationLoadGovernor } from "@stll/db-load-gate/reconciliation-governor";
import { ZipArchive } from "@stll/docx-core/zip";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createSha256 } from "@stll/sha256/node";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCompletenessCensus,
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawDecisionSupplements,
  caseLawReconciliationItems,
  caseLawReconciliationWalkPages,
  caseLawReconciliationWalks,
  caseLawSources,
  caseLawWholeSourceRolloverCharges,
  RECONCILIATION_ITEM_STATUS,
  relations,
  systemAuditRuns,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { envBase } from "@/api/env-base";
import { abortableSleep } from "@/api/handlers/case-law/ingestion/abortable-sleep";
import { listAdapters } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { coeEchrAdapter } from "@/api/handlers/case-law/ingestion/adapters/coe-echr";
import { HUDOC_RAW_PART } from "@/api/handlers/case-law/ingestion/adapters/coe-echr-record";
import {
  czIsirAdapter,
  czIsirListingOnlyDecision,
} from "@/api/handlers/case-law/ingestion/adapters/cz-isir";
import {
  CZ_ISIR_DECISION_SCOPE,
  czIsirDecisionAction,
  readCzIsirActionPage,
} from "@/api/handlers/case-law/ingestion/adapters/cz-isir-feed";
import * as coverageLedger from "@/api/handlers/case-law/ingestion/coverage-ledger";
import {
  recordSlicesOwed,
  recordSliceUnfinished,
  SLICE_LISTING_UNFINISHED,
} from "@/api/handlers/case-law/ingestion/coverage-ledger";
import { metadataUrlSchemaForAdapter } from "@/api/handlers/case-law/ingestion/metadata-url-schemas";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { readSourceContract } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { extendPublisherRefusalHold } from "@/api/handlers/case-law/ingestion/publisher-refusal-hold";
import { readReconciliationAttempts } from "@/api/handlers/case-law/ingestion/reconciliation-attempts";
import {
  countParkedItem,
  expireReconciliationContinuations,
  MAX_SLICE_INGEST_BUDGET,
  readerRevisionOf,
  RECONCILIATION_INGEST_BUDGET_MS,
  runReconciliationWorkUnit,
  textlessHeldRecheckSelection,
} from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import type {
  ReconciliationWorkUnitOptions,
  SliceRetrySchedule,
} from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { ReconciliationRepeatedInternalFailure } from "@/api/handlers/case-law/ingestion/reconciliation-internal-failures";
import {
  RECONCILIATION_CANDIDATE,
  RECONCILIATION_FAILED_SLICE_RETRY_MS,
  RECONCILIATION_SETTLED_RECHECK_MS,
  RECONCILIATION_SLICE_STALE_MS,
  SLICE_WALK_REASON,
  tipCandidateKey,
  tipWindowSlices,
} from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import * as walkStore from "@/api/handlers/case-law/ingestion/reconciliation-walk-store";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { metadataWithDecisionAbsorption } from "@/api/lib/case-law/decision-absorption";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { reserveWholeSourceDocumentRequests } from "@/api/lib/case-law/whole-source-request-ledger";
import {
  advanceCorpusIngestionCheckpoint,
  CORPUS_SOURCE_TYPE,
  INGESTION_CHECKPOINT_STATUS,
  PUBLISHER_CHECK,
  type PublisherCheck,
} from "@/api/lib/corpus-ingestion-checkpoint";
import { addUtcDays, toUtcDateString } from "@/api/lib/dates";
import {
  AdapterFetchError,
  ConcurrentModificationError,
} from "@/api/lib/errors/tagged-errors";
import {
  acquireCaseLawSourceIngestionLease,
  withCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { rememberIsirStrikeOffs } from "@/api/lib/legal-search/cz-isir-proceeding-store";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import {
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
  sourceBinaryRef,
} from "@/api/lib/legal-search/raw-source-storage";
import * as reconciliationStore from "@/api/lib/legal-search/reconciliation-store";
import type { ParkReconciliationItemResult } from "@/api/lib/legal-search/reconciliation-store";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";
import {
  REMOVALS_ENABLED_CONFIG,
  WITHHELD_DESCRIPTOR,
} from "@/api/tests/helpers/controlled-source-row";
import { DAMAGED_PAYLOADS } from "@/api/tests/helpers/damaged-payload";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { publisherRemovalProbe } from "@/api/tests/helpers/publisher-removal-probe";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import { reconcilePublisherRemovals } from "./removal-reconciliation";

const testFetchState = createTestFetch();

// A full window of slices settled through retirement must not hide a genuinely
// short slice. The real planner filters the settled rows before it takes its window.

const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations: { ...relations, ...authRelationsPart } });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

const scopedDb: ScopedDb = async (callback) =>
  await transactionScopedDb(db)(callback);

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
}, 120_000);

afterAll(async () => {
  await client.close();
});

// Keep ordinary hold backoffs on the staged UTC day. Rollover cases
// advance their own clock across midnight explicitly.
const NOW = new Date("2026-12-16T12:00:00.000Z");
const day = (offset: number): string =>
  toUtcDateString(addUtcDays(NOW, offset));
const stepDay = (slice: string, offset: number): string =>
  toUtcDateString(addUtcDays(new Date(`${slice}T00:00:00.000Z`), offset));

/** Matches SHORT_SLICE_CANDIDATES in the engine: one full candidate window. */
const WINDOW = 25;

const TIP_WINDOW_DAYS = 2;
/** The one slice that still owes decisions; also the feed's first slice. */
const OWED_SLICE = day(-(WINDOW + 2));
/** A full window of slices that look short but owe nothing. */
const SETTLED_SLICES = Array.from({ length: WINDOW }, (_, index) =>
  day(-(index + TIP_WINDOW_DAYS)),
);

const listed: ReconciliationSlicePageOptions[] = [];

// Synthetic identities and docket-shaped values; no publisher records are fetched.
const LISTING_ITEMS = [
  {
    jednaciCislo: "999 C 1/2099-1",
    soud: "Krajský soud v Brně",
    odkaz:
      "https://case-law.example.test/api/finaldoc/00000000-0000-4000-8000-000000000001",
  },
  {
    jednaciCislo: "999 Cm 2/2099-1",
    soud: "Krajský soud v Praze",
    odkaz:
      "https://case-law.example.test/api/finaldoc/00000000-0000-4000-8000-000000000002",
  },
] satisfies [unknown, unknown];
const DOCUMENT_KEYS = LISTING_ITEMS.map(
  ({ odkaz }) =>
    listingIdentityKey({
      type: "document",
      sourceDocumentId:
        odkaz.split("/").at(-1) ??
        panic("Fixture URL needs a document identity"),
    }) ?? panic("Fixture document identity must be keyable"),
);
const FIXTURE_CASE_NUMBERS = ["999 C 1/2099", "999 Cm 2/2099"] as const;
const FIXTURE_COURT = "Krajský soud v Brně";
const FIXTURE_LANGUAGE = "cs";

/**
 * A publisher that lists two decisions and serves neither document. Enough to
 * drive a real walk without a pipeline write: what is under test is which
 * slice the engine chose, not what it stored.
 */
/** Page count the stub claims; overridden per test to drive the page cap. */
const listing = { totalPages: 1 };

/** Every payload the engine asked to build, so a test can assert none was. */
const builds: unknown[] = [];

// Both arrays are module state the stub writes to, and tests assert their
// exact contents. Reset per test so the order tests run in cannot decide
// whether they pass.
let logs: RecordingLogger;

beforeEach(async () => {
  // The expiry sweep works across every source, oldest walk first, so a walk
  // left by another test would take this test's sweep.
  await db.delete(caseLawReconciliationWalks).where(sql`true`);
  logs = installRecordingLogger();
  listed.length = 0;
  builds.length = 0;
  listing.totalPages = 1;
});

afterEach(() => {
  // Spies created in a test stay attached if it fails before restoring them.
  mock.restore();
  logs.restore();
});

const stubReconciliation: SourceReconciliation = {
  heldRequiresDetail: false,
  revisionOf: (payload) => payload,
  firstSlice: OWED_SLICE,
  sliceOf: toUtcDateString,
  nextSlice: (slice) => {
    const next = stepDay(slice, 1);
    return next > day(0) ? null : next;
  },
  previousSlice: (slice) => {
    const previous = stepDay(slice, -1);
    return previous < OWED_SLICE ? null : previous;
  },
  tipWindowDays: TIP_WINDOW_DAYS,
  listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
    listed.push(options);
    return await Promise.resolve({
      items: LISTING_ITEMS.map((item) => ({
        identity: {
          type: "document",
          sourceDocumentId: item.odkaz.split("/").at(-1) ?? "",
        },
        payload: item,
      })),
      totalPages: listing.totalPages,
    });
  },
  buildDecision: async (payload) => {
    builds.push(payload);
    return await Promise.resolve({ type: "detail-unavailable" });
  },
};

/** The same publisher, with one slice it will not serve. */
const unwalkableSliceStub: SourceReconciliation = {
  ...stubReconciliation,
  listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
    listed.push(options);
    if (options.slice === OWED_SLICE) {
      throw new AdapterFetchError({
        message: "listing refused",
        adapterKey: "engine-fixture",
        cursor: options.slice,
      });
    }
    return await Promise.resolve({ items: [], totalPages: 1 });
  },
};

/**
 * The same publisher, with a build that fails the way a database driver does:
 * the whole failed statement in the outer message and the SQLSTATE one
 * `cause` hop down, which is the shape a query wrapper produces.
 */
const drivenFailureStub: SourceReconciliation = {
  ...stubReconciliation,
  buildDecision: async () => {
    const cause = Object.assign(new Error('column "reason" does not exist'), {
      errno: "42703",
    });
    return await Promise.reject(
      new Error(`Failed query: select ${"a, ".repeat(300)}from x`, { cause }),
    );
  },
};

/**
 * A build that throws the way a helper does when a value is not the shape the
 * code assumed: a bare `TypeError`, carrying no code, no cause and no syscall.
 *
 * The distinguishing property, and the reason this stub exists beside the
 * driven one above: every field the fixed vocabulary reports is empty here.
 * `errorSystemFields` states the tag and stops, and `pgErrorFields` has
 * nothing to say, so the whole record reduces to `error.type: "TypeError"` —
 * a class of defect with no site attached.
 */
const bareThrowStub: SourceReconciliation = {
  ...stubReconciliation,
  buildDecision: async () =>
    await Promise.reject(
      // What a helper raises when a value is not the shape the code assumed.
      // The message names the expression that failed, which is why the guard
      // below reads every attribute rather than a named key.
      new TypeError("undefined is not an object (evaluating 'row.shape')"),
    ),
};

/**
 * The same publisher, listing dockets instead of document ids: the other half
 * of the identity index, which is answered by its own held query.
 */
const caseNumberStub: SourceReconciliation = {
  ...stubReconciliation,
  listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
    listed.push(options);
    return await Promise.resolve({
      items: FIXTURE_CASE_NUMBERS.map((caseNumber) => ({
        identity: {
          type: "case-number",
          caseNumber,
          language: FIXTURE_LANGUAGE,
        },
        payload: { caseNumber },
      })),
      totalPages: listing.totalPages,
    });
  },
};

/** `config` is what an operator states about this source; `{}` is the default. */
const seedSource = async (
  config: Record<string, unknown> = {},
): Promise<SafeId<"caseLawSource">> => {
  const id = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id,
    adapterKey: `reconciliation-${id}`,
    name: "engine fixture",
    config,
  });
  return id;
};

type SeedSliceInput = {
  sourceId: SafeId<"caseLawSource">;
  slice: string;
  reported: number;
  collected: number;
  checkedAt: Date;
};

const seedSlice = async ({
  sourceId,
  slice,
  reported,
  collected,
  checkedAt,
}: SeedSliceInput): Promise<void> => {
  await db.insert(caseLawCoverageSlices).values({
    id: createSafeId<"caseLawCoverageSlice">(),
    sourceId,
    slice,
    reported,
    collected,
    checkedAt,
  });
};

/** A retired item, which is what makes a short slice settled. */
const seedTerminalItem = async (
  sourceId: SafeId<"caseLawSource">,
  slice: string,
): Promise<void> => {
  await db.insert(caseLawReconciliationItems).values({
    id: createSafeId<"caseLawReconciliationItem">(),
    sourceId,
    slice,
    identityKey:
      listingIdentityKey({ type: "document", sourceDocumentId: slice }) ??
      slice,
    payload: {},
    status: RECONCILIATION_ITEM_STATUS.TERMINAL,
    attempts: 6,
    nextAttemptAt: null,
  });
};

const checkedAtBySlice = async (
  sourceId: SafeId<"caseLawSource">,
  slices: readonly string[],
): Promise<Map<string, Date>> =>
  new Map(
    (
      await db
        .select({
          slice: caseLawCoverageSlices.slice,
          checkedAt: caseLawCoverageSlices.checkedAt,
        })
        .from(caseLawCoverageSlices)
        .where(
          and(
            eq(caseLawCoverageSlices.sourceId, sourceId),
            inArray(caseLawCoverageSlices.slice, [...slices]),
          ),
        )
        .limit(slices.length)
    ).map(({ slice, checkedAt }) => [slice, checkedAt]),
  );

type RunUnitOptions = {
  sourceId: SafeId<"caseLawSource">;
  /** The fixture key declares no source controls. */
  adapterKey?: string;
  reconciliation?: SourceReconciliation;
  sliceIngestBudget?: number;
  /** Shared across turns only where a test is about what a failure leaves. */
  sliceRetries?: SliceRetrySchedule;
  /** Frozen unless a test is about the unit's own wall-clock budget. */
  now?: () => Date;
  fetchDelayMs?: number;
  /** Instant unless a test needs the politeness pause to consume the budget. */
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal | undefined;
  scope?: ScopedDb;
  onPlan?: ReconciliationWorkUnitOptions["onPlan"];
  owedBatchLimits?: ReconciliationWorkUnitOptions["owedBatchLimits"];
  admitOwedBatch?: ReconciliationWorkUnitOptions["admitOwedBatch"];
  listingAdmission?: ReconciliationWorkUnitOptions["listingAdmission"];
};

const runUnitWith = async ({
  adapterKey = "engine-fixture",
  now = () => NOW,
  reconciliation = stubReconciliation,
  fetchDelayMs = 0,
  sleep = async () => {
    await Promise.resolve();
  },
  sliceIngestBudget,
  sliceRetries = new Map(),
  sourceId,
  signal,
  scope = scopedDb,
  onPlan,
  owedBatchLimits,
  admitOwedBatch,
  listingAdmission,
}: RunUnitOptions) =>
  await runReconciliationWorkUnit({
    publisherGate: getPublisherRequestGate(),
    adapterKey,
    sourceId,
    reconciliation,
    reparseStoredRaw: undefined,
    scopedDb: scope,
    now,
    fetchDelayMs,
    sleep,
    sliceIngestBudget,
    sliceRetries,
    signal,
    onPlan,
    owedBatchLimits,
    admitOwedBatch,
    listingAdmission,
  });

/** The test database follows the system time, which the work runs at. */
const atSystemTime = async <T>(
  at: Date,
  work: () => Promise<T>,
): Promise<T> => {
  setSystemTime(at);
  try {
    return await work();
  } finally {
    setSystemTime();
  }
};

/** One unit with the database's clock and the worker's at the same time. */
const runUnitAt = async (at: Date, options: Omit<RunUnitOptions, "now">) =>
  await atSystemTime(
    at,
    async () => await runUnitWith({ ...options, now: () => at }),
  );

test("the maintenance sweep discards expired pages for a disabled source", async () => {
  const sourceId = await seedSource();
  await db
    .update(caseLawSources)
    .set({ enabled: false })
    .where(eq(caseLawSources.id, sourceId));
  const walkId = createSafeId<"caseLawReconciliationWalk">();
  await db.insert(caseLawReconciliationWalks).values({
    id: walkId,
    sourceId,
    slice: "2025",
    reason: "retry",
    readerRevision: "1:0",
    observedAt: new Date(NOW.getTime() - DAY_IN_MS),
    expiresAt: NOW,
    phase: "listing",
    pagesDone: 1,
    totalPages: 2,
    appliedThrough: 0,
  });
  await db.insert(caseLawReconciliationWalkPages).values({
    walkId,
    pass: "listing",
    page: 0,
    payload: { totalPages: 2, items: [] },
  });
  await expireReconciliationContinuations(
    createIngestionRoleScopedDb(db),
    NOW,
    null,
  );
  expect(
    await db
      .select()
      .from(caseLawReconciliationWalks)
      .where(eq(caseLawReconciliationWalks.id, walkId))
      .limit(1),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(caseLawReconciliationWalkPages)
      .where(eq(caseLawReconciliationWalkPages.walkId, walkId))
      .limit(1),
  ).toEqual([]);
  expect(
    logs.records.some(
      ({ message, attributes }) =>
        message === "case_law.reconciliation.continuation_discarded" &&
        attributes?.["sourceId"] === sourceId &&
        attributes["reason"] === "expired",
    ),
  ).toBe(true);
});

test("an unsurveyed slice whose first walk wedges moves to durable retry", async () => {
  const sourceId = await seedSource();
  const startedAt = new Date("2026-01-10T12:00:00Z");
  await seedFreshTip(sourceId, startedAt);
  const refused = toUtcDateString(addUtcDays(startedAt, -TIP_WINDOW_DAYS));
  const scope = createIngestionRoleScopedDb(db);
  let nowMs = startedAt.getTime();
  const nextSlice = {
    ...stubReconciliation,
    firstSlice: "2026-01-01",
    previousSlice: (slice: string) =>
      slice === "2026-01-01" ? null : stepDay(slice, -1),
    nextSlice: (slice: string) =>
      slice === "2026-01-10" ? null : stepDay(slice, 1),
  } satisfies SourceReconciliation;
  const request = Promise.withResolvers<undefined>();
  const timers = new Map<() => void, number>();
  const sliceRetries: SliceRetrySchedule = new Map();
  const turn = runReconciliationWorkUnit({
    publisherGate: getPublisherRequestGate(),
    adapterKey: "engine-fixture",
    sourceId,
    scopedDb: scope,
    now: () => new Date(nowMs),
    fetchDelayMs: 0,
    sleep: async () => {},
    reparseStoredRaw: undefined,
    sliceRetries,
    waitForTurnTimer: async (delay, signal) => {
      await new Promise<void>((resolve) => {
        const wake = () => {
          timers.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        timers.set(wake, nowMs + delay);
        signal.addEventListener("abort", wake, { once: true });
      });
    },
    reconciliation: {
      ...nextSlice,
      listSlicePage: async ({ slice, signal }) => {
        expect(slice).toBe(refused);
        await new Promise<void>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
          request.resolve(undefined);
        });
        signal?.throwIfAborted();
        return { totalPages: 1, items: [] };
      },
    },
  });
  await request.promise;
  nowMs += 5 * 60_000;
  for (const [wake, at] of [...timers]) {
    if (at <= nowMs) {
      wake();
    }
  }
  expect(await turn).toMatchObject({
    type: "aborted",
    cause: { type: "phase-wedge", slice: refused },
    // The slice rests below, so the source keeps its turns.
    retrySource: false,
  });
  expect(await ledgerRow(sourceId, refused)).toEqual({
    reported: null,
    collected: null,
    walkError: "phase-wedge:listing",
  });
  expect([...sliceRetries.keys()]).toEqual([refused]);
  expect(
    await runUnitWith({
      sourceId,
      scope,
      now: () => new Date(nowMs),
      reconciliation: nextSlice,
    }),
  ).toMatchObject({
    type: "worked",
    summary: { slice: stepDay(refused, -1) },
  });
});

test.each(["stable", "changed"] as const)(
  "a slow annual listing resumes across source turns and certifies only %s evidence",
  async (edition) => {
    const sourceId = await seedSource();
    const peerId = await seedSource();
    const scope = createIngestionRoleScopedDb(db);
    const year = "2025";
    const tip = "2026";
    const totalPages = 20;
    const elapsedPerPageMs = 4 * 60_000;
    let clockMs = NOW.getTime();
    const now = () => new Date(clockMs);
    // PostgreSQL compares lease expiry with now(). Advance from the live
    // lease epoch by the same elapsed time as the simulated listing.
    const leaseStart = Temporal.Now.instant();
    spyOn(Temporal.Now, "instant").mockImplementation(() =>
      leaseStart.add({ milliseconds: clockMs - NOW.getTime() }),
    );
    await seedSlice({
      sourceId,
      slice: tip,
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
    await db.insert(caseLawCoverageSlices).values({
      sourceId,
      slice: year,
      walkError: "previous-attempt",
      checkedAt: new Date(clockMs - 2 * DAY_IN_MS),
    });
    const requests: number[] = [];
    const reconciliation = {
      ...stubReconciliation,
      firstSlice: year,
      sliceOf: () => tip,
      previousSlice: (slice) => (slice === tip ? year : null),
      nextSlice: (slice) => (slice === year ? tip : null),
      listSlicePage: async ({ page, slice }) => {
        expect(slice).toBe(year);
        const replacement =
          edition === "changed" && requests.length === totalPages;
        requests.push(page);
        clockMs += elapsedPerPageMs;
        return {
          totalPages,
          publisherCount: totalPages,
          items: [
            {
              identity: {
                type: "document",
                sourceDocumentId: `annual-${replacement ? "replacement" : page}`,
              },
              payload: { page },
            },
          ],
        };
      },
    } satisfies SourceReconciliation;
    const peer = {
      ...stubReconciliation,
      listSlicePage: async () => ({
        items: [],
        totalPages: 1,
        publisherCount: 0,
      }),
    };
    const run = async () =>
      await runUnitWith({
        sourceId,
        reconciliation,
        scope,
        now,
      });
    for (let turn = 0; turn < 5; turn += 1) {
      // db-await-in-loop: each real lease turn must yield and a different source can run before it resumes
      expect(await run()).toMatchObject({ type: "yielded" });
      expect(requests).toHaveLength((turn + 1) * 7);
      // db-await-in-loop: compare the persisted rows between turns rather than accepting a final count alone
      const [progress] = await db
        .select()
        .from(caseLawReconciliationWalks)
        .where(eq(caseLawReconciliationWalks.sourceId, sourceId))
        .limit(1);
      expect(progress).toMatchObject({
        slice: year,
        pagesDone: (((turn + 1) * 7 - 1) % totalPages) + 1,
        totalPages,
      });
      // db-await-in-loop: confirm a separate source actually takes its turn
      expect(
        (
          await runUnitWith({
            sourceId: peerId,
            reconciliation: peer,
            scope,
            now,
          })
        ).type,
      ).not.toBe("leased");
      // db-await-in-loop: no partial listing may certify completeness
      expect(
        await db
          .select()
          .from(caseLawCompletenessCensus)
          .where(eq(caseLawCompletenessCensus.sourceId, sourceId))
          .limit(1),
      ).toEqual([]);
    }
    if (edition === "changed") {
      expect(await rejectionOf(run())).toBeInstanceOf(AdapterFetchError);
      expect(
        await db
          .select()
          .from(caseLawCompletenessCensus)
          .where(eq(caseLawCompletenessCensus.sourceId, sourceId))
          .limit(1),
      ).toEqual([]);
    } else {
      expect(await run()).toMatchObject({
        type: "worked",
        summary: { listed: totalPages, keyable: totalPages },
      });
    }
    expect(requests).toEqual(
      Array.from({ length: totalPages * 2 }, (_, index) => index % totalPages),
    );
    expect(
      await db
        .select()
        .from(caseLawReconciliationWalks)
        .where(eq(caseLawReconciliationWalks.sourceId, sourceId))
        .limit(1),
    ).toEqual([]);
    expect(
      await db
        .select({ walk: caseLawReconciliationWalkPages.walkId })
        .from(caseLawReconciliationWalkPages)
        .limit(1),
    ).toEqual([]);
  },
);

test("a planned continuation that expires while taking the lease is discarded", async () => {
  const sourceId = await seedSource();
  // Fresh tips leave the continuation as the only owed work to plan.
  await seedFreshTip(sourceId);
  const expiresAt = new Date(NOW.getTime() + 1000);
  const scope = createIngestionRoleScopedDb(db);
  const continuationId = createSafeId<"caseLawReconciliationWalk">();
  await db.insert(caseLawReconciliationWalks).values({
    id: continuationId,
    sourceId,
    slice: OWED_SLICE,
    reason: "retry",
    readerRevision: "owed:engine-fixture",
    observedAt: NOW,
    expiresAt,
    phase: "listing",
    pagesDone: 1,
    totalPages: 2,
    appliedThrough: 0,
  });
  await db.insert(caseLawReconciliationWalkPages).values({
    walkId: continuationId,
    pass: "listing",
    page: 0,
    payload: { totalPages: 2, items: [] },
  });
  let observedAt = NOW;
  const leaseClock = Temporal.Now.instant();
  spyOn(Temporal.Now, "instant").mockImplementation(() => {
    observedAt = expiresAt;
    return leaseClock;
  });

  expect(await runUnitWith({ sourceId, scope, now: () => observedAt })).toEqual(
    {
      type: "idle",
    },
  );
  expect(listed).toEqual([]);
  expect(
    await db
      .select()
      .from(caseLawReconciliationWalks)
      .where(eq(caseLawReconciliationWalks.id, continuationId))
      .limit(1),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(caseLawReconciliationWalkPages)
      .where(eq(caseLawReconciliationWalkPages.walkId, continuationId))
      .limit(1),
  ).toEqual([]);
});

test("an aborted unit stops a pending publisher fetch without another request", async () => {
  const sourceId = await seedSource();
  const controller = new AbortController();
  let fetches = 0;
  const listingStarted = Promise.withResolvers<boolean>();
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async ({ signal }) => {
      fetches += 1;
      if (signal === undefined) {
        return panic("reconciliation listing signal was not provided");
      }
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new Error("Listing aborted")),
          {
            once: true,
          },
        );
        listingStarted.resolve(true);
      });
      return panic("aborted listing fetch resolved");
    },
  };

  const pending = runUnitWith({
    sourceId,
    reconciliation,
    signal: controller.signal,
  });
  await listingStarted.promise;
  controller.abort();

  expect(await pending).toEqual({ type: "aborted" });
  expect(fetches).toBe(1);
});

test("an aborted reconciliation backoff sleep returns immediately", async () => {
  const sourceId = await seedSource();
  const controller = new AbortController();
  let fetches = 0;
  const sleepStarted = Promise.withResolvers<boolean>();
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async () => {
      fetches += 1;
      return { items: [], totalPages: 2 };
    },
  };
  const pending = runUnitWith({
    sourceId,
    reconciliation,
    signal: controller.signal,
    sleep: async () => {
      sleepStarted.resolve(true);
      await new Promise<void>(() => {
        // Intentionally pending: the abort signal must end the raced wait.
      });
    },
  });
  await sleepStarted.promise;
  controller.abort();

  expect(await pending).toEqual({ type: "aborted" });
  expect(fetches).toBe(1);
});

test("completed reconciliation sleeps remove their aborted-signal listeners", async () => {
  const controller = new AbortController();
  const addListener = spyOn(controller.signal, "addEventListener");
  const removeListener = spyOn(controller.signal, "removeEventListener");

  for (let completed = 0; completed < 5; completed += 1) {
    await abortableSleep(
      async () => {
        await Promise.resolve();
      },
      0,
      controller.signal,
    );
  }

  expect(addListener).toHaveBeenCalledTimes(5);
  expect(removeListener).toHaveBeenCalledTimes(5);
});

const runUnit = async (
  sourceId: SafeId<"caseLawSource">,
  reconciliation: SourceReconciliation = stubReconciliation,
) => await runUnitWith({ sourceId, reconciliation });

test("the HUDOC crawl observes a reconciliation refusal hold before contacting the publisher", async () => {
  // The crawl checks the live clock, independent of the reconciliation slice date.
  const heldUntilMs = Temporal.Now.instant().epochMilliseconds + DAY_IN_MS;
  const sourceId = await seedSource({
    reconciliationPublisherRefusedUntil: heldUntilMs,
  });
  await db
    .update(caseLawSources)
    .set({ adapterKey: ADAPTER_KEYS.COE_ECHR })
    .where(eq(caseLawSources.id, sourceId));

  const fetch = mock(async () => new Response(null, { status: 403 }));
  testFetchState.set(asFetchMock(fetch));
  const ingestionScopedDb = createIngestionRoleScopedDb(db);
  try {
    const outcome = await withCaseLawSourceIngestionLease(
      { scopedDb: ingestionScopedDb, sourceId },
      async (sourceLease) =>
        await runIngestionPipeline({
          publisherGate: getPublisherRequestGate(),
          checkPublisherProceedings: undefined,
          source: sourceLease.source,
          sourceLease,
          scopedDb: ingestionScopedDb,
        }),
    );
    expect(outcome).toMatchObject({
      outcome: "held",
      heldUntilMs,
      pagesProcessed: 0,
    });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    testFetchState.restore();
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

const MINUTE_IN_MS = 60_000;

const publisherHoldLogs = () =>
  logs.records
    .filter(({ message }) => message.startsWith("case_law.publisher_hold."))
    .map(({ attributes, message }) => ({
      event: message.split(".").at(-1),
      adapterKey: attributes?.["adapterKey"],
      until: attributes?.["until"],
      ending: attributes?.["ending"],
      consecutiveRefusals: attributes?.["consecutiveRefusals"],
    }));

test("a bot challenge holds pl-sn for longer each time, across restarts, crawl and reconciliation", async () => {
  const sourceId = await seedSource();
  const month = NOW.toISOString().slice(0, 7);
  await db
    .update(caseLawSources)
    .set({ adapterKey: ADAPTER_KEYS.PL_SN, syncCursor: `${month}:0` })
    .where(eq(caseLawSources.id, sourceId));
  const ingestionScopedDb = createIngestionRoleScopedDb(db);
  let challenged = true;
  const fetch = mock(async () =>
    challenged
      ? new Response(
          '<html><head><script src="/_Incapsula_Resource?SWJIYLWA=0"></script></head><body></body></html>',
          { headers: { "Content-Type": "text/html" } },
        )
      : Response.json({ success: true, data: [{ success: true, data: [] }] }),
  );
  testFetchState.set(asFetchMock(fetch));
  let at = NOW.getTime();
  const moveTo = (ms: number) => {
    at = ms;
    setSystemTime(new Date(ms));
  };
  // Each turn claims the lease afresh, so all it knows of a hold is the row:
  // what a restarted worker starts from.
  const crawl = async () =>
    await withCaseLawSourceIngestionLease(
      { scopedDb: ingestionScopedDb, sourceId },
      async (sourceLease) =>
        await runIngestionPipeline({
          publisherGate: getPublisherRequestGate(),
          checkPublisherProceedings: undefined,
          source: sourceLease.source,
          sourceLease,
          scopedDb: ingestionScopedDb,
          maxPages: 1,
        }),
    );
  const reconcile = async () =>
    await runUnitWith({
      adapterKey: ADAPTER_KEYS.PL_SN,
      sourceId,
      reconciliation: plSnAdapter.reconciliation,
      now: () => new Date(at),
    });
  try {
    moveTo(at);
    let asked = 0;
    for (const minutes of [15, 30, 60]) {
      const untilMs = at + minutes * MINUTE_IN_MS;
      // db-await-in-loop: each hold starts where the one before it ended
      expect(await crawl()).toMatchObject({
        outcome: "failed",
        stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
      });
      asked += 1;
      for (const heldAt of [at, untilMs - 1]) {
        moveTo(heldAt);
        expect(await crawl()).toMatchObject({
          outcome: "held",
          heldUntilMs: untilMs,
        });
        expect(await reconcile()).toEqual({ type: "idle" });
      }
      expect(fetch).toHaveBeenCalledTimes(asked);
      moveTo(untilMs);
    }

    challenged = false;
    expect(await crawl()).toMatchObject({ outcome: "completed" });
    const [served] = await db
      .select({ config: caseLawSources.config })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId));
    expect(served?.config).toEqual({});

    challenged = true;
    const again = at;
    expect(await crawl()).toMatchObject({ outcome: "failed" });
    expect(await crawl()).toMatchObject({
      outcome: "held",
      heldUntilMs: again + 15 * MINUTE_IN_MS,
    });

    const start = NOW.getTime();
    const iso = (minutes: number) =>
      new Date(start + minutes * MINUTE_IN_MS).toISOString();
    const hold = { adapterKey: ADAPTER_KEYS.PL_SN, ending: undefined };
    expect(publisherHoldLogs()).toEqual([
      { ...hold, event: "started", until: iso(15), consecutiveRefusals: 1 },
      {
        ...hold,
        event: "ended",
        until: iso(15),
        ending: "refused-again",
        consecutiveRefusals: 1,
      },
      { ...hold, event: "started", until: iso(45), consecutiveRefusals: 2 },
      {
        ...hold,
        event: "ended",
        until: iso(45),
        ending: "refused-again",
        consecutiveRefusals: 2,
      },
      { ...hold, event: "started", until: iso(105), consecutiveRefusals: 3 },
      {
        ...hold,
        event: "ended",
        until: iso(105),
        ending: "served",
        consecutiveRefusals: 3,
      },
      { ...hold, event: "started", until: iso(120), consecutiveRefusals: 1 },
    ]);
  } finally {
    setSystemTime();
    testFetchState.restore();
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

test.each([-1, 1])(
  "a refused listing holds the source by the database's clock, with the worker's off by %i hours",
  async (hoursOff) => {
    const sourceId = await seedSource();
    const runAt = async (at: Date) =>
      await atSystemTime(
        at,
        async () =>
          await runUnitWith({
            sourceId,
            reconciliation,
            now: () => new Date(at.getTime() + hoursOff * 60 * MINUTE_IN_MS),
          }),
      );
    const refusal = await publisherSourceRefusalError({
      adapterKey: ADAPTER_KEYS.PL_SN,
      message: "Publisher refused the listing",
    });
    let requests = 0;
    const reconciliation: SourceReconciliation = {
      ...stubReconciliation,
      listSlicePage: async () => {
        requests += 1;
        return await Promise.reject(refusal);
      },
    };
    const until = new Date(NOW.getTime() + 15 * MINUTE_IN_MS);
    expect(await rejectionOf(runAt(NOW))).toBe(refusal);
    const [source] = await db
      .select({ config: caseLawSources.config })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId));
    expect(storedPublisherRefusalDeadline(source?.config)).toBe(
      until.getTime(),
    );
    expect(await runAt(new Date(until.getTime() - 1))).toEqual({
      type: "idle",
    });
    expect(requests).toBe(1);

    await rejectionOf(runAt(until));
    expect(requests).toBe(2);
  },
);

test("a hold two loops meet at once is started once", async () => {
  const sourceId = await seedSource();
  const ingestionScopedDb = createIngestionRoleScopedDb(db);
  const source = { id: sourceId, adapterKey: ADAPTER_KEYS.PL_SN };
  const refuse = async (retryAfter?: string) =>
    await extendPublisherRefusalHold({
      error: await publisherSourceRefusalError({
        adapterKey: ADAPTER_KEYS.PL_SN,
        message: "Publisher refused the listing",
        ...(retryAfter === undefined ? {} : { retryAfter }),
      }),
      minimumHoldMs: undefined,
      scopedDb: ingestionScopedDb,
      source,
    });
  try {
    // A still clock: the second refusal finds the same hold and writes nothing.
    setSystemTime(NOW);
    const [first, second] = await Promise.all([refuse(), refuse()]);
    expect(second?.untilMs).toBe(first?.untilMs);
    // One that asks for longer moves the deadline of the hold already open.
    const longer = await refuse("7200");
    expect(longer?.untilMs).toBe(NOW.getTime() + 7_200_000);
    expect(publisherHoldLogs()).toEqual([
      {
        event: "started",
        adapterKey: ADAPTER_KEYS.PL_SN,
        until: new Date(NOW.getTime() + 15 * MINUTE_IN_MS).toISOString(),
        ending: undefined,
        consecutiveRefusals: 1,
      },
    ]);
  } finally {
    setSystemTime();
  }
});

test("a document refused twice in a row is parked, and the rest of its source goes on", async () => {
  const sourceId = await seedSource();
  const refusal = await publisherSourceRefusalError({
    adapterKey: ADAPTER_KEYS.PL_SN,
    message: "Publisher refused the document",
  });
  const asked: unknown[] = [];
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    buildDecision: async (payload) => {
      asked.push(payload);
      // A resumed walk reads its items back from the database.
      return Bun.deepEquals(payload, LISTING_ITEMS[0])
        ? await Promise.reject(refusal)
        : { type: "unkeyable" };
    },
  };
  let at = NOW;
  const run = async () => await runUnitAt(at, { sourceId, reconciliation });
  /** Turns until `count` documents were asked; the last turn's outcome. */
  const runUntilAsked = async (count: number) => {
    for (let turn = 0; turn < 4; turn += 1) {
      // db-await-in-loop: each turn plans from what the last one stored
      const outcome = await run();
      if (asked.length >= count) {
        return outcome;
      }
    }
    return panic(`Expected ${count} documents asked`);
  };
  // The walk lists and owes both documents; it asks for neither.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "slice", scheduled: 2, written: 0 },
  });
  // The first refusal holds the source and parks the document; the hold
  // defers the one after it.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", failed: 0, parked: 1, deferred: 1 },
  });
  expect(await run()).toEqual({ type: "idle" });
  at = new Date(NOW.getTime() + 15 * MINUTE_IN_MS);
  expect(await runUntilAsked(2)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", deferred: 0 },
  });
  expect(asked).toEqual([LISTING_ITEMS[0], LISTING_ITEMS[1]]);
  // Refused again once its retry is due, the document fails alone and the
  // source is not held.
  const retry = (
    await db
      .select({ nextAttemptAt: caseLawReconciliationItems.nextAttemptAt })
      .from(caseLawReconciliationItems)
      .where(
        and(
          eq(caseLawReconciliationItems.sourceId, sourceId),
          eq(caseLawReconciliationItems.identityKey, DOCUMENT_KEYS[0] ?? ""),
        ),
      )
  ).at(0)?.nextAttemptAt;
  at = retry ?? panic("Expected the refused document's retry");
  expect(await runUntilAsked(3)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", failed: 1 },
  });
  expect(asked).toEqual([LISTING_ITEMS[0], LISTING_ITEMS[1], LISTING_ITEMS[0]]);
  const config = (
    await db
      .select({ config: caseLawSources.config })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
  ).at(0)?.config;
  expect(storedPublisherRefusalDeadline(config) ?? 0).toBeLessThanOrEqual(
    at.getTime(),
  );
  expect(
    await db
      .select({ identityKey: caseLawReconciliationItems.identityKey })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
  ).toContainEqual({ identityKey: DOCUMENT_KEYS[0] ?? "" });
});

test.each([
  [0, 0],
  [0, 10],
  [20, 10],
])(
  "publisher refusal checkpoints completed work (stored %i, publisher %i days)",
  async (storedDays, requestedDays) => {
    const sourceId = await seedSource();
    await seedWalkableSlice(sourceId);
    const first = hudocListing("001-181820");
    const refused = hudocListing("001-181821");
    const last = hudocListing("001-181822");
    const deadlineKey = "reconciliationPublisherRefusedUntil";
    const refusal = await publisherSourceRefusalError({
      adapterKey: ADAPTER_KEYS.COE_ECHR,
      message: "Publisher stopped the reconciliation request",
      retryAfter: String((requestedDays * DAY_IN_MS) / 1000),
    });
    expect(refusal.stopKind).toBe(INGESTION_STOP_KIND.PUBLISHER_REFUSAL);
    const attempted: unknown[] = [];
    const policy = { publisherRefusalHoldMs: 7 * DAY_IN_MS };
    const reconciliation: SourceReconciliation = {
      ...hudocReviewWalk([first, refused, last]),
      ...policy,
      buildDecision: async (payload) => {
        attempted.push(payload);
        if (payload === refused) {
          await db
            .update(caseLawSources)
            .set({
              config: { [deadlineKey]: addUtcDays(NOW, storedDays).getTime() },
            })
            .where(eq(caseLawSources.id, sourceId));
          throw refusal;
        }
        return { type: "built", decision: plainDecision(first.columns.itemid) };
      },
    };
    // The walk lists and owes all three; it asks for no document.
    expect(await runUnitAt(NOW, { sourceId, reconciliation })).toMatchObject({
      type: "worked",
      summary: { slice: OWED_SLICE, scheduled: 3, written: 0, parked: 0 },
    });
    expect(attempted).toEqual([]);
    const outcome = await runUnitAt(NOW, { sourceId, reconciliation });
    expect(attempted).toEqual([first, refused]);
    // The refused document parks, so the next due-retry turn goes on past it;
    // the hold defers only the one after it: built, parked and deferred add
    // up to the three due.
    expect(outcome).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", written: 1, deferred: 1, parked: 1 },
    });
    // Coverage is what the walk found held; the later write does not restamp it.
    expect(await ledgerRow(sourceId, OWED_SLICE)).toMatchObject({
      reported: 3,
      collected: 0,
    });
    const source = (
      await db
        .select({ config: caseLawSources.config })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
    ).at(0);
    const expectedUntil = addUtcDays(
      NOW,
      Math.max(7, storedDays, requestedDays),
    );
    expect(source?.config).toMatchObject({
      [deadlineKey]: expectedUntil.getTime(),
    });
    expect(
      await runUnitAt(new Date(expectedUntil.getTime() - 1), {
        sourceId,
        reconciliation,
      }),
    ).toEqual({ type: "idle" });
    expect(attempted).toEqual([first, refused]);
    const rows = await db
      .select({
        id: caseLawReconciliationItems.identityKey,
        status: caseLawReconciliationItems.status,
        lastError: caseLawReconciliationItems.lastError,
      })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId));
    // The written item's row is resolved; the one behind the refusal is still
    // owed, never attempted.
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          id: `document:${refused.columns.itemid}`,
          status: RECONCILIATION_ITEM_STATUS.PARKED,
          lastError: "publisher-refusal",
        },
        {
          id: `document:${last.columns.itemid}`,
          status: RECONCILIATION_ITEM_STATUS.OWED,
          lastError: null,
        },
      ]),
    );
  },
);

test("settled slices do not fill the short window or change their check times", async () => {
  const config = { decisionScope: "fixture-scope" };
  const sourceId = await seedSource(config);

  // The tip is already fresh, so priority 2 never fires and the short-slice
  // arm is what the unit actually exercises.
  const staleAt = addUtcDays(NOW, -30);
  for (const offset of [0, -1]) {
    await seedSlice({
      sourceId,
      slice: day(offset),
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }

  // A full candidate window of slices that are short on paper and settled in
  // fact, every one checked longer ago than the slice that still owes work.
  for (const slice of SETTLED_SLICES) {
    await seedSlice({
      sourceId,
      slice,
      reported: 2,
      collected: 1,
      checkedAt: staleAt,
    });
    await seedTerminalItem(sourceId, slice);
  }

  // Stale, but newer than all of them, so it sorts 26th in an oldest-first
  // read of 25 rows unless it filters out the settled slices first.
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 1,
    checkedAt: addUtcDays(NOW, -2),
  });

  const before = await checkedAtBySlice(sourceId, SETTLED_SLICES);

  const first = await runUnit(sourceId);
  expect(first).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, reason: SLICE_WALK_REASON.SHORT },
  });
  expect(await checkedAtBySlice(sourceId, SETTLED_SLICES)).toEqual(before);
  const [untouchedCounts] = await db
    .select({
      reported: caseLawCoverageSlices.reported,
      collected: caseLawCoverageSlices.collected,
    })
    .from(caseLawCoverageSlices)
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, SETTLED_SLICES[0] ?? ""),
      ),
    )
    .limit(1);
  expect(untouchedCounts).toEqual({ reported: 2, collected: 1 });

  expect(
    listed.map(({ slice, config: listingConfig }) => ({
      slice,
      config: listingConfig,
    })),
  ).toEqual([
    { slice: OWED_SLICE, config },
    { slice: OWED_SLICE, config },
  ]);
});

test("a walk of the slice that lists the whole source records its total", async () => {
  // One source names the tip slice as its whole holding, the other names a
  // slice this unit does not walk; both walk the tip.
  const readTotal = async (sourceId: SafeId<"caseLawSource">) =>
    (
      await db
        .select({
          total: caseLawSources.reportedTotal,
          origin: caseLawSources.reportedTotalOrigin,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
    ).at(0);
  const walkTip = async (wholeSourceSlice: string) => {
    const sourceId = await seedSource();
    const summary = await runReconciliationWorkUnit({
      publisherGate: getPublisherRequestGate(),
      adapterKey: `reconciliation-${sourceId}`,
      sourceId,
      reconciliation: {
        ...stubReconciliation,
        wholeSource: {
          slice: wholeSourceSlice,
          ingestBudget: 50,
          dailyDocumentRequests: 4000,
          documentRequestsOf: () => 1,
        },
      },
      reparseStoredRaw: undefined,
      scopedDb,
      now: () => NOW,
      fetchDelayMs: 0,
      sleep: async () => {
        await Promise.resolve();
      },
      sliceRetries: new Map(),
    });
    expect(summary).toMatchObject({
      type: "worked",
      summary: { slice: day(0), reason: SLICE_WALK_REASON.TIP },
    });
    return await readTotal(sourceId);
  };

  expect(await walkTip(day(0))).toEqual({
    total: LISTING_ITEMS.length,
    origin: "listing-census",
  });
  expect(await walkTip(OWED_SLICE)).toEqual({ total: null, origin: null });
});

test("a walk dates the whole source's total by when its listing finished", async () => {
  // Every clock reading is a second after the one before. The total carries
  // the first reading after the last listing page answered, not one the walk
  // takes later, after the listing.
  let readings = 0;
  let readingsAtLastPage: number | undefined;
  let listedAt: Date | undefined;
  const sourceId = await seedSource();
  await runReconciliationWorkUnit({
    publisherGate: getPublisherRequestGate(),
    adapterKey: `reconciliation-${sourceId}`,
    sourceId,
    reconciliation: {
      ...stubReconciliation,
      listSlicePage: async (options) => {
        const page = await stubReconciliation.listSlicePage(options);
        readingsAtLastPage = readings;
        return page;
      },
      wholeSource: {
        slice: day(0),
        ingestBudget: 50,
        dailyDocumentRequests: 4000,
        documentRequestsOf: () => 1,
      },
    },
    reparseStoredRaw: undefined,
    scopedDb,
    now: () => {
      readings += 1;
      const at = new Date(NOW.getTime() + readings * 1000);
      if (readingsAtLastPage === readings - 1) {
        listedAt = at;
      }
      return at;
    },
    fetchDelayMs: 0,
    sleep: async () => {
      await Promise.resolve();
    },
    sliceRetries: new Map(),
  });
  const [row] = await db
    .select({
      asOf: caseLawSources.reportedTotalAsOf,
      readAt: caseLawSources.reportedTotalReadAt,
    })
    .from(caseLawSources)
    .where(eq(caseLawSources.id, sourceId));
  const listingDate = listedAt ?? panic("expected the listing to be read");
  // The walk read the clock again after the listing, so a later date was
  // there to take.
  expect(readings).toBeGreaterThan((readingsAtLastPage ?? readings) + 1);
  expect(row).toEqual({ asOf: listingDate, readAt: listingDate });
});

test("a due-retry turn fetches no more than the unit's slice budget and leaves the rest owed", async () => {
  const sourceId = await seedSource();
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  for (const offset of [0, -1]) {
    await seedSlice({
      sourceId,
      slice: day(offset),
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }

  // The walk owes both misses whatever the budget, and fetches neither.
  expect(await runUnitWith({ sourceId, sliceIngestBudget: 1 })).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      keyable: 2,
      scheduled: 2,
      parked: 0,
      deferred: 0,
    },
  });
  expect(builds).toEqual([]);

  const outcome = await runUnitWith({ sourceId, sliceIngestBudget: 1 });

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 1, parked: 1, deferred: 0 },
  });
  expect(builds).toHaveLength(1);
  // The miss the budget did not reach is still owed, its first attempt unspent.
  const states = await itemStates(sourceId);
  expect(
    states.filter(
      ({ status, attempts }) =>
        status === RECONCILIATION_ITEM_STATUS.OWED && attempts === 0,
    ),
  ).toHaveLength(1);
  expect(
    states.filter(({ status }) => status === RECONCILIATION_ITEM_STATUS.PARKED),
  ).toHaveLength(1);
  expect(
    logs.records.some(
      ({ message, attributes }) =>
        message === "case_law.reconciliation.turn_finished" &&
        attributes?.["unit"] === "parked-retries" &&
        attributes["recordBudget"] === 1,
    ),
  ).toBe(true);
});

test("a whole-source slice that owes decisions is walked next, and its due retries use its own declared budget", async () => {
  // The unit's default budget is one; the source declares two for the slice
  // that lists its whole holding, so the due-retry turn takes both misses and
  // defers none. The walk is chosen as owed even though its ledger row is not
  // stale.
  const sourceId = await seedSource();
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    // Last counted the day before: a census today would rest the backlog.
    checkedAt: addUtcDays(NOW, -1),
  });
  for (const offset of [0, -1]) {
    await seedSlice({
      sourceId,
      slice: day(offset),
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }

  const run = async () =>
    await runUnitWith({
      sourceId,
      sliceIngestBudget: 1,
      reconciliation: {
        ...stubReconciliation,
        wholeSource: {
          slice: OWED_SLICE,
          ingestBudget: 2,
          dailyDocumentRequests: 4000,
          documentRequestsOf: () => 1,
        },
      },
    });

  expect(await run()).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      reason: SLICE_WALK_REASON.BACKLOG,
      keyable: 2,
      scheduled: 2,
      deferred: 0,
    },
  });
  expect(builds).toEqual([]);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 2, deferred: 0 },
  });
  expect(builds).toHaveLength(2);
});

const recoveryReconciliation: SourceReconciliation = {
  ...stubReconciliation,
  firstSlice: "all",
  sliceOf: () => "all",
  previousSlice: () => null,
  nextSlice: () => null,
  listSlicePage: async (options) => {
    listed.push(options);
    return await Promise.resolve({ items: [], totalPages: 0 });
  },
  wholeSource: {
    slice: "all",
    crawlRecovery: "same-complete-listing",
    ingestBudget: 1,
    dailyDocumentRequests: 1,
    documentRequestsOf: () => 1,
  },
};

const seedWholeSourceFailure = async (sourceId: SafeId<"caseLawSource">) => {
  await db.insert(caseLawCoverageSlices).values({
    sourceId,
    slice: "all",
    walkError: "unread listing",
    checkedAt: new Date(NOW.getTime() - 60_000),
  });
};

const commitRecoveryCheckpoint = async (
  sourceId: SafeId<"caseLawSource">,
  publisherCheck: PublisherCheck,
) => {
  const ingestionDb = createIngestionRoleScopedDb(db);
  const lease = await acquireCaseLawSourceIngestionLease({
    scopedDb: ingestionDb,
    sourceId,
  });
  if (lease === null) {
    panic("The crawl checkpoint fixture must hold the ingestion lease");
  }
  try {
    const checkpoint = await advanceCorpusIngestionCheckpoint({
      expectedCursor: lease.source.syncCursor,
      nextCursor: "recovery-cursor",
      scopedDb: ingestionDb,
      source: {
        id: sourceId,
        leaseToken: lease.leaseToken,
        observationOrder: lease.source.checkpointObservationOrder,
        publisherCheck,
        type: CORPUS_SOURCE_TYPE.CASE_LAW,
      },
    });
    expect(checkpoint.status).toBe(INGESTION_CHECKPOINT_STATUS.ADVANCED);
    // An ordinary heartbeat must leave the committed proof available.
    await lease.beforeDatabaseMark();
  } finally {
    await lease.release();
  }
};

test("a failed whole-source slice releases once after a committed listing observation", async () => {
  const sourceId = await seedSource();
  const run = async () =>
    await runUnitWith({ sourceId, reconciliation: recoveryReconciliation });
  await seedWholeSourceFailure(sourceId);

  expect(await run()).toEqual({ type: "idle" });
  await commitRecoveryCheckpoint(sourceId, PUBLISHER_CHECK.NOT_ASKED_OR_FAILED);
  expect(await run()).toEqual({ type: "idle" });
  await commitRecoveryCheckpoint(sourceId, PUBLISHER_CHECK.ANSWERED);
  expect(await run()).toEqual({ type: "idle" });
  expect(listed).toHaveLength(0);

  await commitRecoveryCheckpoint(sourceId, PUBLISHER_CHECK.COMPLETE_LISTING);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: "all", reason: SLICE_WALK_REASON.CRAWL_RECOVERY },
  });
  expect(await run()).toEqual({ type: "idle" });
  expect(listed).toHaveLength(1);
});

test("a failed recovery restamps the slice and the same checkpoint cannot retry it", async () => {
  const sourceId = await seedSource();
  await seedWholeSourceFailure(sourceId);
  const before = await checkedAtBySlice(sourceId, ["all"]);
  await commitRecoveryCheckpoint(sourceId, PUBLISHER_CHECK.COMPLETE_LISTING);
  const failure = new Error("listing failed again");
  const failingWalk: SourceReconciliation = {
    ...recoveryReconciliation,
    listSlicePage: async (options) => {
      listed.push(options);
      return await Promise.reject(failure);
    },
  };
  expect(
    await rejectionOf(runUnitWith({ sourceId, reconciliation: failingWalk })),
  ).toBe(failure);
  const after = await checkedAtBySlice(sourceId, ["all"]);
  expect(after.get("all")?.getTime()).toBeGreaterThan(
    before.get("all")?.getTime() ?? 0,
  );
  // A fresh worker has no local retry hold and still respects the new stamp.
  expect(await runUnitWith({ sourceId, reconciliation: failingWalk })).toEqual({
    type: "idle",
  });
  expect(listed).toHaveLength(1);
});

test("a recovery planned before the day's last request was spent cannot fetch under the lease", async () => {
  const sourceId = await seedSource();
  await seedWholeSourceFailure(sourceId);
  const before = await checkedAtBySlice(sourceId, ["all"]);
  await commitRecoveryCheckpoint(sourceId, PUBLISHER_CHECK.COMPLETE_LISTING);

  let spent = false;
  const interleavedDb: ScopedDb = async (callback) => {
    const result = await scopedDb(callback);
    if (
      !spent &&
      Array.isArray(result) &&
      result.some(
        (row) =>
          row !== null &&
          typeof row === "object" &&
          "observedAt" in row &&
          "requestDay" in row,
      )
    ) {
      const competingLease = await acquireCaseLawSourceIngestionLease({
        scopedDb,
        sourceId,
      });
      if (competingLease === null) {
        return panic(
          "The competing request must spend its allowance before the recovery lease",
        );
      }
      try {
        spent = await reserveWholeSourceDocumentRequests(scopedDb, {
          sourceId,
          slice: "all",
          day: day(0),
          ceiling: 1,
          cost: 1,
        });
      } finally {
        await competingLease.release();
      }
    }
    return result;
  };

  expect(
    await runUnitWith({
      sourceId,
      reconciliation: recoveryReconciliation,
      scope: interleavedDb,
    }),
  ).toEqual({ type: "idle" });
  expect(spent).toBe(true);
  expect(listed).toHaveLength(0);
  expect(await checkedAtBySlice(sourceId, ["all"])).toEqual(before);
});

test.each(["abort", "lease loss"] as const)(
  "a recovery stopped by %s cannot reuse its committed crawl proof",
  async (stop) => {
    const sourceId = await seedSource();
    await seedWholeSourceFailure(sourceId);
    const before = await checkedAtBySlice(sourceId, ["all"]);
    await commitRecoveryCheckpoint(sourceId, PUBLISHER_CHECK.COMPLETE_LISTING);
    const controller = new AbortController();
    const interruptedWalk: SourceReconciliation = {
      ...recoveryReconciliation,
      listSlicePage: async (options) => {
        listed.push(options);
        if (stop === "abort") {
          controller.abort();
        } else {
          await db
            .update(caseLawSources)
            .set({
              ingestionLeaseToken:
                createSafeId<"caseLawSourceIngestionLease">(),
              ingestionLeaseExpiresAt: addUtcDays(NOW, -1),
            })
            .where(eq(caseLawSources.id, sourceId));
        }
        return { items: [], totalPages: 0 };
      },
    };
    expect(
      await runUnitWith({
        sourceId,
        reconciliation: interruptedWalk,
        signal: controller.signal,
      }),
    ).toMatchObject({ type: "aborted" });
    expect(await checkedAtBySlice(sourceId, ["all"])).toEqual(before);
    // A replacement worker starts with a new signal and no local hold.
    expect(
      await runUnitWith({ sourceId, reconciliation: recoveryReconciliation }),
    ).toEqual({
      type: "idle",
    });
    expect(listed).toHaveLength(1);
  },
);

const wholeSourceSpend = async (
  sourceId: SafeId<"caseLawSource">,
  slice: string,
) =>
  (
    await db
      .select({
        day: caseLawCoverageSlices.documentRequestDay,
        requests: caseLawCoverageSlices.documentRequests,
      })
      .from(caseLawCoverageSlices)
      .where(
        and(
          eq(caseLawCoverageSlices.sourceId, sourceId),
          eq(caseLawCoverageSlices.slice, slice),
        ),
      )
  ).at(0);

/** A whole-source tip slice owing two items, and the tip's other slice fresh. */
const seedOwingTip = async (sourceId: SafeId<"caseLawSource">) => {
  await seedSlice({
    sourceId,
    slice: day(0),
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  await seedSlice({
    sourceId,
    slice: day(-1),
    reported: 0,
    collected: 0,
    checkedAt: NOW,
  });
};

test("the first repeated internal failures stop a whole-source backlog without closing its request day", async () => {
  const sourceId = await seedSource();
  const slice = "all";
  const itemCount = 80;
  const checkedAt = new Date("2026-01-11T12:00:00Z");
  await seedSlice({
    sourceId,
    slice,
    reported: itemCount,
    collected: 0,
    // Last counted the day before: a census today would rest the backlog.
    checkedAt: addUtcDays(checkedAt, -1),
  });
  let attempted = 0;
  const run = async () =>
    await runUnitWith({
      sourceId,
      now: () => checkedAt,
      reconciliation: {
        ...stubReconciliation,
        firstSlice: slice,
        sliceOf: () => slice,
        nextSlice: () => null,
        previousSlice: () => null,
        wholeSource: {
          slice,
          ingestBudget: 50,
          dailyDocumentRequests: itemCount,
          documentRequestsOf: () => 1,
        },
        listSlicePage: async () => ({
          items: Array.from({ length: itemCount }, (_, index) => ({
            identity: {
              type: "document",
              sourceDocumentId: `document-${index}`,
            },
            payload: { index },
          })),
          publisherCount: itemCount,
          totalPages: 1,
        }),
        buildDecision: async () => {
          attempted += 1;
          return await Promise.reject(
            new TypeError("fixture failed in the decision path"),
          );
        },
      },
    });
  // The walk owes every item and fetches none.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice, scheduled: itemCount },
  });
  expect(attempted).toBe(0);
  const outcome = await rejectionOf(run());
  expect(outcome).toBeInstanceOf(ReconciliationRepeatedInternalFailure);
  expect(outcome).toMatchObject({ failedItems: 25, failureClass: "TypeError" });
  expect(attempted).toBe(25);
  const items = await db
    .select({ status: caseLawReconciliationItems.status })
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));
  // The first 25 attempts parked; the stopped batch left the rest owed.
  expect(
    items.filter(({ status }) => status === RECONCILIATION_ITEM_STATUS.PARKED),
  ).toHaveLength(25);
  expect(
    items.filter(({ status }) => status === RECONCILIATION_ITEM_STATUS.OWED),
  ).toHaveLength(itemCount - 25);
  expect(await wholeSourceSpend(sourceId, slice)).toEqual({
    day: "2026-01-11",
    requests: 25,
  });
  // The walk counted the listing; the stopped due-retry turn reads no listing
  // and leaves the slice's row as the walk wrote it.
  expect(await ledgerRow(sourceId, slice)).toEqual({
    reported: itemCount,
    collected: 0,
    walkError: null,
  });
});

test("a whole-source slice spends at most its declared document requests in a UTC day", async () => {
  // Each listed item costs two requests and the day allows three: the walk
  // owes both and spends nothing; the due-retry turn reserves the first
  // item's two, cannot cover the second, and spends the rest of the day
  // rather than leave one request that no item fits. Nothing of the slice is
  // asked for again that day.
  const sourceId = await seedSource();
  await seedOwingTip(sourceId);
  // Nothing else is owed, so a spent day leaves the source idle.
  await settleHistory(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    wholeSource: {
      slice: day(0),
      ingestBudget: 50,
      dailyDocumentRequests: 3,
      documentRequestsOf: () => 2,
    },
  };

  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: {
      slice: day(0),
      reason: SLICE_WALK_REASON.TIP,
      keyable: 2,
      scheduled: 2,
      parked: 0,
      deferred: 0,
    },
  });
  expect(builds).toEqual([]);
  expect(await wholeSourceSpend(sourceId, day(0))).toEqual({
    day: null,
    requests: null,
  });
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 1, deferred: 1 },
  });
  expect(builds).toEqual([LISTING_ITEMS[0]]);
  expect(await wholeSourceSpend(sourceId, day(0))).toEqual({
    day: toUtcDateString(NOW),
    requests: 3,
  });

  expect(await runUnitWith({ sourceId, reconciliation })).toEqual({
    type: "idle",
  });
  expect(listed).toHaveLength(2);
  // The next day's new tip owes nothing, and the slice is no backlog while
  // its items are owed or parked. The parked first item and the still-owed
  // second share the new day's three requests: the owed one, due first,
  // takes two, and the parked one cannot fit in the one left and spends the
  // day.
  await seedSlice({
    sourceId,
    slice: day(1),
    reported: 0,
    collected: 0,
    checkedAt: new Date(day(1)),
  });
  // Never before the parked item is due: in the day's last hour its first
  // retry comes after midnight.
  const nextDay = () =>
    new Date(
      Math.max(
        new Date(day(1)).getTime(),
        NOW.getTime() + reconciliationStore.RECONCILIATION_RETRY_DELAYS_MS[0],
      ),
    );
  expect(
    await runUnitWith({ sourceId, reconciliation, now: nextDay }),
  ).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 1, deferred: 1 },
  });
  expect(builds).toEqual([LISTING_ITEMS[0], LISTING_ITEMS[1]]);
  expect(await wholeSourceSpend(sourceId, day(0))).toEqual({
    day: day(1),
    requests: 3,
  });
  expect(await runUnitWith({ sourceId, reconciliation, now: nextDay })).toEqual(
    { type: "idle" },
  );
});

test("a durable park advances the backlog without spending the whole day", async () => {
  const sourceId = await seedSource();
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    // Last counted the day before: a census today would rest the backlog.
    checkedAt: addUtcDays(NOW, -1),
  });
  for (const offset of [0, -1]) {
    await seedSlice({
      sourceId,
      slice: day(offset),
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    wholeSource: {
      slice: OWED_SLICE,
      ingestBudget: 1,
      dailyDocumentRequests: 100,
      documentRequestsOf: () => 1,
    },
  };

  // The backlog walk owes both items and leaves the day open without asking
  // for a document.
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      reason: SLICE_WALK_REASON.BACKLOG,
      scheduled: 2,
      written: 0,
      parked: 0,
      deferred: 0,
    },
  });
  expect(await wholeSourceSpend(sourceId, OWED_SLICE)).toEqual({
    day: null,
    requests: null,
  });
  // Each durable park spends one request, not the rest of the day.
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 2, deferred: 0 },
  });
  expect(await wholeSourceSpend(sourceId, OWED_SLICE)).toEqual({
    day: toUtcDateString(NOW),
    requests: 2,
  });
  expect(listed).toHaveLength(2);
});

const readRollover = async (sourceId: SafeId<"caseLawSource">) =>
  await db
    .select({
      day: caseLawWholeSourceRolloverCharges.day,
      cost: caseLawWholeSourceRolloverCharges.cost,
    })
    .from(caseLawWholeSourceRolloverCharges)
    .where(eq(caseLawWholeSourceRolloverCharges.sourceId, sourceId))
    .limit(2);

test("a build whose requests run past UTC midnight counts on the new day too", async () => {
  // The first item's two requests are reserved a millisecond before midnight
  // and answered after it, so they also count on the new day. The second
  // item would make that day four of three, and is not fetched.
  const sourceId = await seedSource();
  await seedOwingTip(sourceId);
  let atMs = Date.parse(`${toUtcDateString(NOW)}T23:59:59.999Z`);
  const run = async () =>
    await runUnitWith({
      sourceId,
      now: () => new Date(atMs),
      reconciliation: {
        ...stubReconciliation,
        wholeSource: {
          slice: day(0),
          ingestBudget: 50,
          dailyDocumentRequests: 3,
          documentRequestsOf: () => 2,
        },
        buildDecision: async (payload) => {
          builds.push(payload);
          atMs += 1000;
          return await Promise.resolve({ type: "detail-unavailable" });
        },
      },
    });
  // The walk owes both items before midnight and asks for no document.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: day(0), scheduled: 2 },
  });
  expect(builds).toEqual([]);
  const outcome = await run();

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", deferred: 1 },
  });
  expect(builds).toHaveLength(1);
  expect(await wholeSourceSpend(sourceId, day(0))).toEqual({
    day: toUtcDateString(addUtcDays(NOW, 1)),
    requests: 3,
  });
});

test("a build aborted after its requests ran past UTC midnight still counts on the new day", async () => {
  // The unit is stopped mid-build; the requests it made after midnight were
  // made all the same, and the new day's allowance has to count them.
  const sourceId = await seedSource();
  await seedOwingTip(sourceId);
  const controller = new AbortController();
  let atMs = Date.parse(`${toUtcDateString(NOW)}T23:59:59.999Z`);
  const run = async () =>
    await runUnitWith({
      sourceId,
      signal: controller.signal,
      now: () => new Date(atMs),
      reconciliation: {
        ...stubReconciliation,
        wholeSource: {
          slice: day(0),
          ingestBudget: 50,
          dailyDocumentRequests: 4,
          documentRequestsOf: () => 2,
        },
        buildDecision: async (payload) => {
          builds.push(payload);
          atMs += 1000;
          controller.abort();
          return await Promise.reject(new Error("stopped mid-build"));
        },
      },
    });
  // The walk owes both items and builds nothing, so nothing stops it.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: day(0), scheduled: 2 },
  });
  expect(builds).toEqual([]);
  const outcome = await run();

  expect(outcome).toEqual({ type: "aborted" });
  expect(builds).toHaveLength(1);
  expect(await wholeSourceSpend(sourceId, day(0))).toEqual({
    day: toUtcDateString(NOW),
    requests: 2,
  });
  expect(await readRollover(sourceId)).toEqual([{ day: day(1), cost: 2 }]);
});

test("two attempts abandoned at midnight leave one next-day charge per source", async () => {
  const sourceId = await seedSource();
  const scope = createIngestionRoleScopedDb(db);
  await seedOwingTip(sourceId);
  const beforeMidnight = new Date(`${day(0)}T23:59:59.999Z`);
  const firstStop = new AbortController();
  const secondStop = new AbortController();
  let dispatched = 0;
  const wholeSource = {
    slice: day(0),
    ingestBudget: 50,
    dailyDocumentRequests: 4,
    documentRequestsOf: () => 2,
  };
  const start = async (stop?: AbortController) =>
    await runUnitWith({
      sourceId,
      scope,
      signal: stop?.signal,
      now: () => beforeMidnight,
      reconciliation: {
        ...stubReconciliation,
        wholeSource,
        buildDecision: async () => {
          dispatched += 1;
          stop?.abort();
          return { type: "detail-unavailable" };
        },
      },
    });
  // The walk owes both items and dispatches nothing.
  expect(await start()).toMatchObject({
    type: "worked",
    summary: { slice: day(0), scheduled: 2 },
  });
  expect(dispatched).toBe(0);
  expect(await start(firstStop)).toMatchObject({ type: "aborted" });
  expect(await readRollover(sourceId)).toEqual([{ day: day(1), cost: 2 }]);
  // History, never attempted, takes the next turn: a sweep walk below the
  // oldest row lists the same items, owes nothing new and dispatches nothing.
  expect(await start()).toMatchObject({
    type: "worked",
    summary: { unit: "slice", reason: "sweep", slice: day(-2), scheduled: 0 },
  });
  expect(dispatched).toBe(1);
  // The following lease holder sees the abandoned reservation. It cannot
  // dispatch a second request in the same crossing window, even while the
  // current day still has space for its cost.
  expect(await start(secondStop)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", deferred: 2 },
  });
  expect(dispatched).toBe(1);
  expect(await readRollover(sourceId)).toEqual([{ day: day(1), cost: 2 }]);
  expect(
    await reserveWholeSourceDocumentRequests(scope, {
      sourceId,
      slice: day(0),
      day: day(1),
      ceiling: 4,
      cost: 3,
    }),
  ).toBe(false);
  expect(
    await reserveWholeSourceDocumentRequests(scope, {
      sourceId,
      slice: day(0),
      day: day(1),
      ceiling: 4,
      cost: 2,
    }),
  ).toBe(true);
});

test("an item that alone needs more than the daily ceiling is charged an untouched day", async () => {
  // Refused for good, it would keep its slice owed forever.
  const sourceId = await seedSource();
  await seedOwingTip(sourceId);
  const request = {
    ceiling: 4,
    cost: 9,
    day: toUtcDateString(NOW),
    slice: day(0),
    sourceId,
  };
  expect(await reserveWholeSourceDocumentRequests(scopedDb, request)).toBe(
    true,
  );
  expect(await wholeSourceSpend(sourceId, day(0))).toEqual({
    day: toUtcDateString(NOW),
    requests: 4,
  });
  expect(
    await reserveWholeSourceDocumentRequests(scopedDb, { ...request, cost: 1 }),
  ).toBe(false);
});

test("a whole-source slice cannot be declared beside the textless held recheck", async () => {
  // The recheck builds from a stored row, which states no listing payload
  // to count requests from.
  const sourceId = await seedSource();
  const rejected = await rejectionOf(
    runUnitWith({
      sourceId,
      reconciliation: {
        ...stubReconciliation,
        wholeSource: {
          slice: day(0),
          ingestBudget: 50,
          dailyDocumentRequests: 4,
          documentRequestsOf: () => 1,
        },
        textlessHeldRecheck: {
          metadataKey: "documentAbsence",
          values: ["unread"],
          minimumAgeDays: 7,
          perWorkUnitLimit: 1,
          buildDecisionFromStored: async () =>
            await Promise.resolve({ type: "detail-unavailable" }),
        },
      },
    }),
  );
  expect(String(rejected)).toContain("textless held recheck");
  expect(builds).toEqual([]);
});

/**
 * A clock the publisher moves: the unit's budget is wall-clock, and only a
 * publisher that takes time to answer can exhaust it. Each response ages the
 * clock by `stepMs`, so a test places the expiry at an exact point in the walk
 * instead of guessing at real durations.
 */
const publisherPacedClock = (stepMs: number) => {
  let atMs = NOW.getTime();
  return {
    now: () => new Date(atMs),
    age: () => {
      atMs += stepMs;
    },
  };
};

test("a due-retry turn out of clock defers the rest of its budget rather than overrunning", async () => {
  // The count budget is untouched here: two owed misses and room for fifty.
  // What stops the turn is the unit's own wall clock, and the miss it did not
  // reach has to stay owed exactly as one past the count budget does.
  const sourceId = await seedSource();
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  for (const offset of [0, -1]) {
    await seedSlice({
      sourceId,
      slice: day(offset),
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }

  // One document costs the whole budget, so the due-retry turn has the clock
  // for the first miss and not for the second.
  const clock = publisherPacedClock(RECONCILIATION_INGEST_BUDGET_MS + 1);
  const run = async () =>
    await runUnitWith({
      sourceId,
      now: clock.now,
      reconciliation: {
        ...stubReconciliation,
        buildDecision: async (payload) => {
          builds.push(payload);
          clock.age();
          return await Promise.resolve({ type: "detail-unavailable" });
        },
      },
    });
  // The walk owes both and spends no clock on documents.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, scheduled: 2, deferred: 0 },
  });
  expect(builds).toEqual([]);
  const outcome = await run();

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 2, deferred: 1 },
  });
  expect(builds).toHaveLength(1);
  expect(
    (await itemStates(sourceId)).filter(
      ({ status, attempts }) =>
        status === RECONCILIATION_ITEM_STATUS.OWED && attempts === 0,
    ),
  ).toHaveLength(1);
});

test("the politeness pause cannot carry a fetch past the budget", async () => {
  // The budget has to guard the request, not the decision to wait: the pause
  // between documents runs on the same clock, so a check taken before it can
  // approve a fetch that only starts after the budget is spent. Two misses and
  // room for fifty, so only the clock can stop this turn -- and it is the
  // pause, not the fetch, that spends it. The walk fetches nothing, so the
  // due-retry turn after it is where the pause runs.
  const sourceId = await seedSource();
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  for (const offset of [0, -1]) {
    await seedSlice({
      sourceId,
      slice: day(offset),
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }

  const clock = publisherPacedClock(RECONCILIATION_INGEST_BUDGET_MS + 1);
  const run = async () =>
    await runUnitWith({
      sourceId,
      now: clock.now,
      // Only the pause moves the clock here. The first document is fetched
      // inside the budget; the pause before the second exhausts it.
      fetchDelayMs: 773,
      sleep: async (ms) => {
        if (ms === 773) {
          clock.age();
        }
        await Promise.resolve();
      },
    });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, scheduled: 2, deferred: 0 },
  });
  expect(builds).toEqual([]);
  const outcome = await run();

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 2, deferred: 1 },
  });
  expect(builds).toHaveLength(1);
});

test("a slow two-pass listing with time left settles in one turn, and the next turn fetches what it owed", async () => {
  const sourceId = await seedSource();
  // Seeded counts differ from what the stub lists, so a coverage row matching
  // the listing proves this walk wrote it rather than leaving the old one.
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 5,
    collected: 3,
    checkedAt: addUtcDays(NOW, -2),
  });
  for (const offset of [0, -1]) {
    await seedSlice({
      sourceId,
      slice: day(offset),
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }
  listing.totalPages = 2;

  const clock = publisherPacedClock(4 * 60_000);
  const outcome = await runUnitWith({
    sourceId,
    now: clock.now,
    reconciliation: {
      ...stubReconciliation,
      // Delegating rather than re-listing: the stub already records the call,
      // so this only ages the clock around it.
      listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
        const page = await stubReconciliation.listSlicePage(options);
        clock.age();
        return page;
      },
    },
  });

  // Sixteen minutes of verified listing still leaves work time to owe both
  // items and settle.
  expect(listed).toHaveLength(4);
  expect(outcome).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      listed: 4,
      keyable: 2,
      scheduled: 2,
      deferred: 0,
    },
  });
  expect(builds).toEqual([]);
  const [coverage] = await db
    .select()
    .from(caseLawCoverageSlices)
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, OWED_SLICE),
      ),
    );
  expect(coverage).toMatchObject({ reported: 2, collected: 0 });
  expect(await runUnitWith({ sourceId, now: clock.now })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 2, deferred: 0 },
  });
  expect(builds).toHaveLength(2);
  expect(listed).toHaveLength(4);
});

test("a slice budget outside 1..MAX is refused before any work", async () => {
  const sourceId = await seedSource();
  for (const sliceIngestBudget of [0, MAX_SLICE_INGEST_BUDGET + 1, 1.5]) {
    // Bun's matcher type declares `.rejects.toThrow` as void; capture the
    // rejection explicitly so type-aware lint and the runtime agree.
    const rejection: unknown = await Promise.allSettled([
      runUnitWith({
        sourceId,
        sliceIngestBudget,
      }),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection).toMatchObject({
      message: expect.stringContaining("slice ingest budget"),
    });
  }
  expect(listed).toHaveLength(0);
});

test("a slice the publisher will not serve parks its items rather than storing them", async () => {
  // The same walk, read from the other side: nothing was written, so the
  // slice records collected 0 and stays huntable, and both listed decisions
  // are carried by the item store, owed by the walk and parked by the
  // due-retry turn, instead of being re-listed forever.
  const sourceId = await seedSource();
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  for (const offset of [0, -1]) {
    await seedSlice({
      sourceId,
      slice: day(offset),
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }

  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      keyable: 2,
      heldBefore: 0,
      scheduled: 2,
      written: 0,
      parked: 0,
    },
  });
  expect((await itemStates(sourceId)).map(({ status }) => status)).toEqual([
    RECONCILIATION_ITEM_STATUS.OWED,
    RECONCILIATION_ITEM_STATUS.OWED,
  ]);

  const outcome = await runUnit(sourceId);

  expect(outcome).toMatchObject({
    type: "worked",
    summary: {
      unit: "parked-retries",
      keyable: 2,
      written: 0,
      parked: 2,
    },
  });

  const [ledger] = await db
    .select({
      reported: caseLawCoverageSlices.reported,
      collected: caseLawCoverageSlices.collected,
    })
    .from(caseLawCoverageSlices)
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, OWED_SLICE),
      ),
    )
    .limit(1);
  expect(ledger).toEqual({ reported: 2, collected: 0 });

  const parked = await db
    .select({ status: caseLawReconciliationItems.status })
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId))
    .limit(10);
  expect(parked).toEqual([
    { status: RECONCILIATION_ITEM_STATUS.PARKED },
    { status: RECONCILIATION_ITEM_STATUS.PARKED },
  ]);
});

test("a body refused as an error page stays owed and is stored once the publisher serves the text", async () => {
  // The refusal writes no decision row, so the walk parks the listed
  // identity, and the due retry asks the publisher again rather than
  // replaying what it served before.
  const fake = startFakeS3();
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const documentId = "00000000-0000-4000-8000-0000000000e1";
  let served = "404 Not Found\nnginx/1.24.0";
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
      listed.push(options);
      return await Promise.resolve({
        items: [
          {
            identity: { type: "document", sourceDocumentId: documentId },
            payload: { unid: documentId },
          },
        ],
        totalPages: 1,
      });
    },
    buildDecision: async (payload) => {
      builds.push(payload);
      return await Promise.resolve({
        type: "built",
        decision: plainTextIngestionResult({
          caseNumber: FIXTURE_CASE_NUMBERS[0],
          sourceDocumentId: documentId,
          court: FIXTURE_COURT,
          country: "CZE",
          language: FIXTURE_LANGUAGE,
          metadata: {},
          textFields: absentDecisionTextFields(
            TEXT_ABSENCE_REASON.NOT_PUBLISHED,
          ),
          rawHash: String(builds.length).padEnd(64, "0"),
          fulltext: served,
          documentAst: EMPTY_AST,
        }),
      });
    },
  };
  const decisionRows = async () =>
    await db
      .select({ fulltext: caseLawDecisions.fulltext })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId))
      .limit(10);
  const itemRows = async () =>
    await db
      .select({
        status: caseLawReconciliationItems.status,
        nextAttemptAt: caseLawReconciliationItems.nextAttemptAt,
      })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId))
      .limit(10);
  try {
    // The walk only lists and owes the identity; the first due retry meets
    // the error page.
    expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
      type: "worked",
      summary: { slice: OWED_SLICE, scheduled: 1, written: 0, parked: 0 },
    });
    expect(builds).toEqual([]);
    const refused = await runUnitWith({ sourceId, reconciliation });
    expect(refused).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", written: 0, parked: 1 },
    });
    expect(await decisionRows()).toEqual([]);
    const [parked] = await itemRows();
    expect(parked?.status).toBe(RECONCILIATION_ITEM_STATUS.PARKED);
    const due = parked?.nextAttemptAt ?? panic("A refused body must stay due");

    served = "Soud rozhodl takto: žaloba se zamítá.";
    // Due listing work may take its turn first: the rotation goes by last
    // attempt, and the retries ran last.
    let fetched: Awaited<ReturnType<typeof runUnitWith>> | undefined;
    for (let turn = 0; turn < 4; turn += 1) {
      // db-await-in-loop: one turn of the source after another
      const outcome = await runUnitWith({
        sourceId,
        reconciliation,
        now: () => due,
      });
      if (
        outcome.type === "worked" &&
        outcome.summary.unit === "parked-retries"
      ) {
        fetched = outcome;
        break;
      }
    }
    expect(fetched).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", written: 1 },
    });
    expect(builds).toEqual([{ unid: documentId }, { unid: documentId }]);
    expect(await decisionRows()).toEqual([{ fulltext: served }]);
    expect(
      (await itemRows()).filter(
        ({ status }) => status === RECONCILIATION_ITEM_STATUS.PARKED,
      ),
    ).toEqual([]);
  } finally {
    fake.stop();
  }
});

/** A fresh tip, so priority 2 never fires and the short arm is exercised. */
const seedFreshTip = async (
  sourceId: SafeId<"caseLawSource">,
  checkedAt = NOW,
): Promise<void> => {
  for (const offset of [0, -1]) {
    await seedSlice({
      sourceId,
      slice: toUtcDateString(addUtcDays(checkedAt, offset)),
      reported: 0,
      collected: 0,
      checkedAt,
    });
  }
};

/**
 * Settled, just-checked rows for the tip window as of `at`. A test about other
 * owed work moves its clock on without handing the new tips the next turn.
 */
const freshenTips = async (
  sourceId: SafeId<"caseLawSource">,
  at: Date,
): Promise<void> => {
  const settled = { reported: 0, collected: 0, walkError: null, checkedAt: at };
  await db
    .insert(caseLawCoverageSlices)
    .values(
      Array.from({ length: TIP_WINDOW_DAYS }, (_, back) => ({
        id: createSafeId<"caseLawCoverageSlice">(),
        sourceId,
        slice: toUtcDateString(addUtcDays(at, -back)),
        ...settled,
      })),
    )
    .onConflictDoUpdate({
      target: [caseLawCoverageSlices.sourceId, caseLawCoverageSlices.slice],
      set: settled,
    });
};

/**
 * Settled, just-checked rows for every history slice below the tip window,
 * so the tips, parked items and staged walks are the only owed work.
 */
const settleHistory = async (
  sourceId: SafeId<"caseLawSource">,
  newest = day(-TIP_WINDOW_DAYS),
): Promise<void> => {
  const slices: string[] = [];
  for (
    let slice: string | null = newest;
    slice !== null;
    slice = stubReconciliation.previousSlice(slice)
  ) {
    slices.push(slice);
  }
  await db
    .insert(caseLawCoverageSlices)
    .values(
      slices.map((slice) => ({
        id: createSafeId<"caseLawCoverageSlice">(),
        sourceId,
        slice,
        reported: 0,
        collected: 0,
        checkedAt: NOW,
      })),
    )
    .onConflictDoNothing();
};

/**
 * Settles everything but today's tip, so a walk of today that yields is the
 * only owed work and its next turn continues it.
 */
const settleAllButNewestTip = async (
  sourceId: SafeId<"caseLawSource">,
): Promise<void> => {
  await seedSlice({
    sourceId,
    slice: day(-1),
    reported: 0,
    collected: 0,
    checkedAt: NOW,
  });
  await settleHistory(sourceId);
};

const seedItem = async (
  sourceId: SafeId<"caseLawSource">,
  identityKey: string,
  row: {
    status: (typeof RECONCILIATION_ITEM_STATUS)[keyof typeof RECONCILIATION_ITEM_STATUS];
    attempts: number;
    nextAttemptAt: Date | null;
    payload?: unknown;
  },
): Promise<void> => {
  await db.insert(caseLawReconciliationItems).values({
    id: createSafeId<"caseLawReconciliationItem">(),
    sourceId,
    slice: OWED_SLICE,
    identityKey,
    firstSeenAt: addUtcDays(NOW, -1),
    ...row,
    payload: row.payload ?? {},
  });
};

/**
 * The earliest parked retry after `at`. Compared here, not in SQL: the
 * engine wrote each from a millisecond clock, and the fixture's clock is the
 * same one.
 */
const nextParkedAttemptAfter = async (
  sourceId: SafeId<"caseLawSource">,
  at: Date,
): Promise<Date | undefined> =>
  (
    await db
      .select({ at: caseLawReconciliationItems.nextAttemptAt })
      .from(caseLawReconciliationItems)
      .where(
        and(
          eq(caseLawReconciliationItems.sourceId, sourceId),
          eq(
            caseLawReconciliationItems.status,
            RECONCILIATION_ITEM_STATUS.PARKED,
          ),
        ),
      )
  )
    .flatMap((row) =>
      row.at !== null && row.at.getTime() > at.getTime() ? [row.at] : [],
    )
    .toSorted((a, b) => a.getTime() - b.getTime())
    .at(0);

test("a parked retry of a whole-source item spends the same daily allowance, and a spent day leaves it due", async () => {
  // Two due parked items of one request each, with one request left today:
  // the retry builds the first and cannot reserve the second, which stays
  // due. The next turn sees the day spent and gives the parked arm no turn.
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: NOW,
  });
  const atSlice = and(
    eq(caseLawCoverageSlices.sourceId, sourceId),
    eq(caseLawCoverageSlices.slice, OWED_SLICE),
  );
  await db
    .update(caseLawCoverageSlices)
    .set({ documentRequestDay: toUtcDateString(NOW), documentRequests: 3 })
    .where(atSlice);
  for (const [index, identityKey] of DOCUMENT_KEYS.entries()) {
    await seedItem(sourceId, identityKey, {
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 1,
      payload: LISTING_ITEMS[index],
      // Distinct due times fix the order the retry takes them in.
      nextAttemptAt: addUtcDays(NOW, index - 2),
    });
  }
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    wholeSource: {
      slice: OWED_SLICE,
      ingestBudget: 50,
      dailyDocumentRequests: 4,
      documentRequestsOf: () => 1,
    },
  };

  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", deferred: 1 },
  });
  expect(builds).toHaveLength(1);
  expect(
    (
      await db
        .select({ requests: caseLawCoverageSlices.documentRequests })
        .from(caseLawCoverageSlices)
        .where(atSlice)
    ).at(0)?.requests,
  ).toBe(4);

  expect(await runUnitWith({ sourceId, reconciliation })).not.toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });

  // The next UTC day the item still due is asked for first, beside the one
  // whose backoff has run by then.
  const nextDay = addUtcDays(NOW, 1);
  await freshenTips(sourceId, nextDay);
  expect(
    await runUnitWith({ sourceId, reconciliation, now: () => nextDay }),
  ).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(builds.at(1)).toEqual(LISTING_ITEMS[1]);
});

test("a walk leaves unchanged tracked payloads to the retry path", async () => {
  // The widening backoff is the whole reason a park exists. A tip slice is
  // re-walked daily, so a walk that re-fetched everything it found missing
  // would serve none of that schedule — and would drag terminal items back
  // into the hunt they have already left, which is the unbounded loop the
  // disposition exists to end.
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });

  const parkedKey = DOCUMENT_KEYS[0] ?? "";
  const terminalKey = DOCUMENT_KEYS[1] ?? "";
  // One item mid-schedule and not yet due; one already retired.
  await seedItem(sourceId, parkedKey, {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 2,
    payload: LISTING_ITEMS[0],
    nextAttemptAt: new Date(NOW.getTime() + 60 * 60 * 1000),
  });
  await seedItem(sourceId, terminalKey, {
    status: RECONCILIATION_ITEM_STATUS.TERMINAL,
    attempts: 6,
    payload: LISTING_ITEMS[1],
    nextAttemptAt: null,
  });

  const outcome = await runUnit(sourceId);

  // Both listed identities are missing and both are tracked, so the walk
  // fetched neither.
  expect(outcome).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, scheduled: 2, deferred: 0 },
  });
  expect(builds).toEqual([]);

  // The parked item's schedule is untouched: no extra attempt was charged.
  const [stillParked] = await db
    .select({
      attempts: caseLawReconciliationItems.attempts,
      status: caseLawReconciliationItems.status,
    })
    .from(caseLawReconciliationItems)
    .where(
      and(
        eq(caseLawReconciliationItems.sourceId, sourceId),
        eq(caseLawReconciliationItems.identityKey, parkedKey),
      ),
    )
    .limit(1);
  expect(stillParked).toEqual({
    attempts: 2,
    status: RECONCILIATION_ITEM_STATUS.PARKED,
  });
});

test.each(Object.values(RECONCILIATION_ITEM_STATUS))(
  "a completed walk drops withdrawn %s rows before their payload can be retried",
  async (status) => {
    // Settledness weighs the terminal count against `reported`/`collected`,
    // which describe the listing as it is now. A retired row for an identity the
    // publisher has since dropped would otherwise keep vouching for a shortfall
    // it has nothing to do with, and could mark a slice settled while a
    // genuinely missing decision sits behind the ingest budget.
    const sourceId = await seedSource();
    await seedFreshTip(sourceId);
    await seedSlice({
      sourceId,
      slice: OWED_SLICE,
      reported: 3,
      collected: 0,
      checkedAt: addUtcDays(NOW, -2),
    });

    const staleTerminalKey =
      listingIdentityKey({
        type: "document",
        sourceDocumentId: "0d9e3a11-7c52-4c88-b6f4-9a1b2c3d4e5f",
      }) ?? "";
    // The retained payload could still build, but the publisher withdrew it.
    const withdrawnPayload = { withdrawn: true };
    const originalDueAt = addUtcDays(NOW, 1);
    await seedItem(sourceId, staleTerminalKey, {
      status,
      attempts: 6,
      payload: withdrawnPayload,
      nextAttemptAt:
        status === RECONCILIATION_ITEM_STATUS.PARKED ? originalDueAt : null,
    });

    const outcome = await runUnit(sourceId);

    expect(outcome).toMatchObject({
      type: "worked",
      summary: { slice: OWED_SLICE, pruned: 1 },
    });
    expect(
      await db
        .select({ identityKey: caseLawReconciliationItems.identityKey })
        .from(caseLawReconciliationItems)
        .where(
          and(
            eq(caseLawReconciliationItems.sourceId, sourceId),
            eq(caseLawReconciliationItems.identityKey, staleTerminalKey),
          ),
        )
        .limit(1),
    ).toEqual([]);

    // The two identities the slice does list were owed by this walk and are
    // deliberately kept: they still describe the listing.
    expect(
      await db
        .select({ identityKey: caseLawReconciliationItems.identityKey })
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId))
        .limit(10),
    ).toHaveLength(2);
    builds.length = 0;
    expect(
      await runUnitWith({ sourceId, now: () => originalDueAt }),
    ).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries" },
    });
    expect(builds).toEqual(LISTING_ITEMS);
    expect(builds).not.toContainEqual(withdrawnPayload);
  },
);

test("a complete listing with repeated docket rows still prunes a withdrawn identity", async () => {
  const sourceId = await seedSource();
  const slice = "2026-09-10";
  const startedAt = new Date("2026-09-11T12:00:00Z");
  const later = new Date("2026-09-11T12:01:00Z");
  const repeated = {
    identity: {
      type: "document" as const,
      sourceDocumentId: "repeated-docket",
    },
    payload: { docket: "repeated" },
  };
  const withdrawn = {
    identity: {
      type: "document" as const,
      sourceDocumentId: "withdrawn-docket",
    },
    payload: { docket: "withdrawn" },
  };
  let items = [repeated, withdrawn, repeated];
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    firstSlice: slice,
    sliceOf: () => slice,
    nextSlice: () => null,
    previousSlice: () => null,
    listSlicePage: async () => ({
      items,
      publisherCount: items.length,
      totalPages: 1,
    }),
  };
  expect(
    await runUnitWith({ sourceId, now: () => startedAt, reconciliation }),
  ).toMatchObject({
    type: "worked",
    summary: { listed: 3, duplicate: 1, scheduled: 2, parked: 0 },
  });
  // The due-retry turn parks both owed identities, so the pruning walk below
  // meets the same tracked rows as before.
  expect(
    await runUnitWith({ sourceId, now: () => startedAt, reconciliation }),
  ).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 2 },
  });
  items = [repeated, repeated];
  await db
    .update(caseLawCoverageSlices)
    .set({ checkedAt: addUtcDays(startedAt, -2) })
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, slice),
      ),
    );
  expect(
    await runUnitWith({ sourceId, now: () => later, reconciliation }),
  ).toMatchObject({
    type: "worked",
    summary: { listed: 2, keyable: 1, duplicate: 1, pruned: 1 },
  });
  expect(
    await db
      .select({ identityKey: caseLawReconciliationItems.identityKey })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId))
      .limit(2),
  ).toEqual([{ identityKey: "document:repeated-docket" }]);
});

test.each([
  {
    order: "an entry repeated on a later page hides one the pages skipped",
    pages: [
      ["first", "boundary"],
      ["boundary", "last"],
    ],
    publisherCount: 4,
    pruned: 0,
  },
  {
    order: "no stated count, and an entry repeated on a later page",
    pages: [
      ["first", "boundary"],
      ["boundary", "last"],
    ],
    publisherCount: undefined,
    pruned: 0,
  },
  {
    order: "every document the publisher states was listed",
    pages: [
      ["first", "boundary"],
      ["boundary", "last"],
    ],
    publisherCount: 3,
    pruned: 1,
  },
  {
    order: "a repeat inside one page",
    pages: [
      ["first", "first"],
      ["boundary", "last"],
    ],
    publisherCount: 4,
    pruned: 1,
  },
])(
  "an unlisted item is pruned only on a proven absence: $order",
  async ({ pages, publisherCount, pruned }) => {
    const sourceId = await seedSource();
    await seedFreshTip(sourceId);
    await seedSlice({
      sourceId,
      slice: OWED_SLICE,
      reported: 4,
      collected: 0,
      checkedAt: addUtcDays(NOW, -2),
    });
    const unlistedKey = "document:unlisted";
    await seedItem(sourceId, unlistedKey, {
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 1,
      payload: {},
      nextAttemptAt: addUtcDays(NOW, 1),
    });
    const reconciliation: SourceReconciliation = {
      ...stubReconciliation,
      listSlicePage: async ({ page }) =>
        await Promise.resolve({
          items: (pages[page] ?? []).map((sourceDocumentId) => ({
            identity: { type: "document" as const, sourceDocumentId },
            payload: { sourceDocumentId },
          })),
          publisherCount,
          totalPages: pages.length,
        }),
    };

    expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
      type: "worked",
      summary: { slice: OWED_SLICE, listed: 4, keyable: 3, pruned },
    });
    const kept = await db
      .select({ identityKey: caseLawReconciliationItems.identityKey })
      .from(caseLawReconciliationItems)
      .where(
        and(
          eq(caseLawReconciliationItems.sourceId, sourceId),
          eq(caseLawReconciliationItems.identityKey, unlistedKey),
        ),
      )
      .limit(1);
    expect(kept).toHaveLength(1 - pruned);
  },
);

test("a lower-ranked listing accounts for an item through its owning slice", async () => {
  const sourceId = await seedSource();
  const slice = "2026-09-10";
  const owner = "2026-09-11";
  const now = new Date("2026-09-12T12:00:00Z");
  const item = {
    identity: { type: "document" as const, sourceDocumentId: "shared-docket" },
    payload: { docket: "shared" },
  };
  await db.insert(caseLawReconciliationItems).values({
    sourceId,
    slice: owner,
    identityKey: "document:shared-docket",
    payload: item.payload,
    firstSeenAt: addUtcDays(now, -1),
    nextAttemptAt: addUtcDays(now, 1),
  });
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    firstSlice: slice,
    sliceOf: () => slice,
    nextSlice: () => null,
    previousSlice: () => null,
    listSlicePage: async () => ({ items: [item], totalPages: 1 }),
  };
  expect(
    await runUnitWith({ sourceId, now: () => now, reconciliation }),
  ).toMatchObject({
    type: "worked",
    summary: { listed: 1, heldBefore: 0, scheduled: 0, written: 0 },
  });
  expect(
    await db
      .select({
        collected: caseLawCoverageSlices.collected,
        reported: caseLawCoverageSlices.reported,
      })
      .from(caseLawCoverageSlices)
      .where(
        and(
          eq(caseLawCoverageSlices.sourceId, sourceId),
          eq(caseLawCoverageSlices.slice, slice),
        ),
      )
      .limit(1),
  ).toEqual([{ collected: 1, reported: 1 }]);
  expect(
    await db
      .select({ slice: caseLawReconciliationItems.slice })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId))
      .limit(1),
  ).toEqual([{ slice: owner }]);
});

test("a completed walk drops every withdrawn parked row past one prune batch", async () => {
  // Pruning deletes in bounded batches. One batch more than the bound proves
  // the walk keeps pruning instead of leaving the remainder due for a retry.
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 3,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  const dueAt = addUtcDays(NOW, 1);
  const withdrawnCount = 1001;
  await db.insert(caseLawReconciliationItems).values(
    Array.from({ length: withdrawnCount }, (_, index) => ({
      id: createSafeId<"caseLawReconciliationItem">(),
      sourceId,
      slice: OWED_SLICE,
      identityKey: `document:withdrawn-${index}`,
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 2,
      firstSeenAt: addUtcDays(NOW, -1),
      nextAttemptAt: dueAt,
      payload: { withdrawn: index },
    })),
  );

  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, pruned: withdrawnCount },
  });
  builds.length = 0;
  expect(await runUnitWith({ sourceId, now: () => dueAt })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(builds).toEqual(LISTING_ITEMS);
});

test.each(Object.values(RECONCILIATION_ITEM_STATUS))(
  "a failed partial listing preserves tracked %s rows",
  async (status) => {
    const sourceId = await seedSource();
    await seedFreshTip(sourceId);
    await seedSlice({
      sourceId,
      slice: OWED_SLICE,
      reported: 3,
      collected: 0,
      checkedAt: addUtcDays(NOW, -2),
    });
    const identityKey = "document:possibly-withdrawn";
    await seedItem(sourceId, identityKey, {
      status,
      attempts: 6,
      nextAttemptAt:
        status === RECONCILIATION_ITEM_STATUS.PARKED
          ? addUtcDays(NOW, 1)
          : null,
      payload: { retained: true },
    });
    const read = async () =>
      await db
        .select()
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId));
    const before = await read();
    const reconciliation: SourceReconciliation = {
      ...stubReconciliation,
      listSlicePage: async ({ page }) => {
        if (page > 0) {
          throw new AdapterFetchError({
            message: "listing interrupted",
            adapterKey: "engine-fixture",
            cursor: OWED_SLICE,
          });
        }
        return { items: [], totalPages: 2 };
      },
    };
    const rejected = await rejectionOf(runUnit(sourceId, reconciliation));
    expect(rejected).toBeInstanceOf(AdapterFetchError);
    expect(rejected).toMatchObject({ message: "listing interrupted" });
    expect(await read()).toEqual(before);
    expect(builds).toEqual([]);
  },
);

test("a publisher claiming an absurd page count is refused, not walked", async () => {
  // `totalPages` is the publisher's own number and the response validators
  // only require it to be a number. Unbounded, one wrong value turns a single
  // unit into an endless request sequence that only the runner's hard deadline
  // ends — by killing the process, after which the replacement starts the same
  // walk again.
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });

  listing.totalPages = Number.MAX_SAFE_INTEGER;
  // bun-types declares `.rejects.toThrow` as void, so awaiting it trips
  // type-aware lint; capture the rejection explicitly instead.
  const rejection = await Promise.allSettled([runUnit(sourceId)]).then(
    ([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
  );
  expect(rejection).toBeInstanceOf(AdapterFetchError);

  // The declared total exceeds the cap on the first page, so no next page is requested.
  expect(listed).toHaveLength(1);

  // Nothing was recorded for a listing that was never fully read: the slice
  // keeps its previous row rather than banking a truncated one as complete.
  const [ledger] = await db
    .select({
      reported: caseLawCoverageSlices.reported,
      collected: caseLawCoverageSlices.collected,
    })
    .from(caseLawCoverageSlices)
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, OWED_SLICE),
      ),
    )
    .limit(1);
  expect(ledger).toEqual({ reported: 2, collected: 0 });
});

test("a slice the publisher will not serve does not hold the ones behind it", async () => {
  // The other half of the test above. A failed walk writes nothing, so every
  // input the selection reads is exactly what it was before — and the same
  // slice comes back on the next turn, and on every turn after it, while the
  // rest of the source's backlog is never reached. The loop's error backoff
  // does not help: it paces the retries, it does not change what is retried.
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  const reachable = stepDay(OWED_SLICE, 1);
  for (const [slice, checkedAt] of [
    [OWED_SLICE, addUtcDays(NOW, -3)],
    [reachable, addUtcDays(NOW, -2)],
  ] as const) {
    await seedSlice({ sourceId, slice, reported: 2, collected: 0, checkedAt });
  }

  // One schedule across both turns, as the runner holds one per source.
  const sliceRetries: SliceRetrySchedule = new Map();
  const options = {
    sourceId,
    reconciliation: unwalkableSliceStub,
    sliceRetries,
  };

  const rejection = await rejectionOf(runUnitWith(options));
  expect(rejection).toBeInstanceOf(AdapterFetchError);
  expect(listed.map(({ slice }) => slice)).toEqual([OWED_SLICE]);

  // The next turn spends itself on the slice behind it rather than on the one
  // that just refused.
  expect(await runUnitWith(options)).toMatchObject({ type: "worked" });
  expect(listed.map(({ slice }) => slice)).toEqual([OWED_SLICE, reachable]);
});

/** The stub publisher, refusing to list exactly one slice. */
const refusingSlice = (refused: string): SourceReconciliation => ({
  ...stubReconciliation,
  listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
    listed.push(options);
    if (options.slice === refused) {
      throw new AdapterFetchError({
        message: "listing refused",
        adapterKey: "engine-fixture",
        cursor: options.slice,
      });
    }
    return await Promise.resolve({ items: [], totalPages: 1 });
  },
});

test("a slice the publisher will not list is recorded, and the sweep moves past it", async () => {
  // The sweep fills downward from the newest surveyed slice. Without a row
  // for the refused slice it stays the frontier, and the sweep offers it on
  // every turn its hold allows and nothing else in between: one slice the
  // publisher cannot serve ends the survey of everything older. Recording
  // the failure moves the frontier past it.
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  const refused = day(-TIP_WINDOW_DAYS);
  const behind = stepDay(refused, -1);
  const options = {
    sourceId,
    now: () => NOW,
    reconciliation: refusingSlice(refused),
    sliceRetries: new Map(),
  };

  const rejection = await rejectionOf(runUnitWith(options));
  expect(rejection).toBeInstanceOf(AdapterFetchError);
  expect(await ledgerRow(sourceId, refused)).toEqual({
    reported: null,
    collected: null,
    walkError: "AdapterFetchError: listing refused",
  });

  // The next turn sweeps the slice behind the refused one.
  expect(await runUnitWith(options)).toMatchObject({
    type: "worked",
    summary: { slice: behind, reason: SLICE_WALK_REASON.SWEEP },
  });
  expect(listed.map(({ slice }) => slice)).toEqual([refused, behind]);
});

test("slices without a row between surveyed ones are swept before older history", async () => {
  // A crawl records a slice it could not read wherever it lies, also far below
  // everything the sweep has reached. That row is the source's oldest, yet the
  // slices above it were never surveyed.
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  const surveyed = day(-TIP_WINDOW_DAYS);
  const owed = stepDay(surveyed, -4);
  for (const slice of [surveyed, owed]) {
    // db-await-in-loop: two rows through the file's one seeding helper
    await seedSlice({
      sourceId,
      slice,
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }

  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async () =>
      await Promise.resolve({ items: [], totalPages: 0, publisherCount: 0 }),
  };
  const expected = [-1, -2, -3, -5].map((days) => stepDay(surveyed, days));
  for (const slice of expected) {
    // db-await-in-loop: each turn plans from the row the turn before wrote
    expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
      type: "worked",
      summary: { slice, reason: SLICE_WALK_REASON.SWEEP },
    });
  }
});

test("a configured floor is where the sweep stops, and nothing below it is owed", async () => {
  // The floor an operator puts under a source: the publisher serves older
  // history, this deployment does not sweep it. Asserted against the same
  // stub without one, because a source with nothing to sweep either way
  // would pass whatever the floor did.
  const swept = day(-TIP_WINDOW_DAYS);
  const unfloored = await seedSource();
  await seedFreshTip(unfloored);

  expect(await runUnit(unfloored)).toMatchObject({
    type: "worked",
    summary: { slice: swept, reason: SLICE_WALK_REASON.SWEEP },
  });

  const floored = await seedSource({
    reconciliation: { firstSlice: day(-(TIP_WINDOW_DAYS - 1)) },
  });
  await seedFreshTip(floored);

  // Idle rather than short: the excluded range is not history this source
  // owes, so no row is written for it and nothing reports it uncovered.
  expect(await runUnit(floored)).toEqual({ type: "idle" });
  expect(await ledgerRow(floored, swept)).toBeUndefined();
});

test("rows below a configured floor are no longer the source's backlog", async () => {
  // Raising the floor leaves behind whatever the source swept under the old
  // one. Those rows are still work to every read of the ledger: a short row
  // below the floor can never settle, so it would be re-listed on every turn
  // and the excluded range would be crawled forever by the backlog instead of
  // the sweep. One row of each kind the ledger can offer, all below the floor.
  // The tip window's own start, so the sweep is exhausted at the floor and
  // the rows below it are the only work anything could still offer.
  const floor = day(-(TIP_WINDOW_DAYS - 1));
  const sourceId = await seedSource({
    reconciliation: { firstSlice: floor },
  });
  await seedFreshTip(sourceId);
  const long = new Date(
    NOW.getTime() - RECONCILIATION_SETTLED_RECHECK_MS - DAY_IN_MS,
  );
  const rested = new Date(
    NOW.getTime() - RECONCILIATION_FAILED_SLICE_RETRY_MS - DAY_IN_MS,
  );
  // Short and stale: priority 3 would take it.
  await seedSlice({
    sourceId,
    slice: stepDay(floor, -1),
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  // Failed and rested: priority 4 would take it.
  await db.insert(caseLawCoverageSlices).values({
    id: createSafeId<"caseLawCoverageSlice">(),
    sourceId,
    slice: stepDay(floor, -2),
    reported: null,
    collected: null,
    walkError: "AdapterFetchError: listing refused",
    checkedAt: rested,
  });
  // Settled long ago: priority 6 would take it.
  await seedSlice({
    sourceId,
    slice: stepDay(floor, -3),
    reported: 2,
    collected: 2,
    checkedAt: long,
  });

  // Idle covers all three at once: any read still reaching below the floor
  // would answer this turn with one of them.
  expect(await runUnit(sourceId)).toEqual({ type: "idle" });
  expect(listed).toEqual([]);
});

/** Frees the cz-isir key, which one source row may hold at a time. */
const retireIsirRows = async () =>
  await db
    .update(caseLawSources)
    .set({ adapterKey: sql`'retired-' || ${caseLawSources.id}` })
    .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.CZ_ISIR));

/** A source row under the cz-isir key, which declares source controls. */
const seedIsirSource = async (
  controlled: boolean,
): Promise<SafeId<"caseLawSource">> => {
  await retireIsirRows();
  const sourceId = await seedSource(controlled ? REMOVALS_ENABLED_CONFIG : {});
  await db
    .update(caseLawSources)
    .set({
      adapterKey: ADAPTER_KEYS.CZ_ISIR,
      ...(controlled ? { descriptor: WITHHELD_DESCRIPTOR } : {}),
    })
    .where(eq(caseLawSources.id, sourceId));
  return sourceId;
};

test.each(["a bare row", "no row", "a controlled row of another key"] as const)(
  "an adapter that declares source controls lists nothing for %s",
  async (row) => {
    const sourceId = await {
      "a bare row": async () => await seedIsirSource(false),
      "no row": async () =>
        await Promise.resolve(createSafeId<"caseLawSource">()),
      "a controlled row of another key": async () => {
        const id = await seedSource(REMOVALS_ENABLED_CONFIG);
        await db
          .update(caseLawSources)
          .set({ descriptor: WITHHELD_DESCRIPTOR })
          .where(eq(caseLawSources.id, id));
        return id;
      },
    }[row]();

    const outcome = await runUnitWith({
      sourceId,
      adapterKey: ADAPTER_KEYS.CZ_ISIR,
    });

    expect(outcome).toEqual({ type: "misconfigured" });
    expect(listed).toEqual([]);
  },
);

test("a source row that carries its controls is walked behind the proceeding check", async () => {
  const sourceId = await seedIsirSource(true);

  const outcome = await runUnitWith({
    sourceId,
    adapterKey: ADAPTER_KEYS.CZ_ISIR,
  });

  expect(outcome.type).not.toBe("misconfigured");
  expect(listed).not.toEqual([]);
  for (const request of listed) {
    expect(request.checkPublisherProceedings).toBeFunction();
  }
});

test("a floor nothing can walk holds the source rather than being ignored", async () => {
  const sourceId = await seedSource({
    reconciliation: { firstSlice: "the last two years" },
  });
  await seedFreshTip(sourceId);

  const outcome = await runUnit(sourceId);

  // Not idle: an idle turn says the source is surveyed and settled, which is
  // what a mistyped floor must never be mistaken for.
  expect(outcome).toEqual({ type: "misconfigured" });
  // Nothing listed and nothing recorded: the turn ends before any work is
  // chosen, so a floor an operator mistyped cannot sweep the wrong range.
  expect(listed).toEqual([]);
  expect(await ledgerRow(sourceId, day(-TIP_WINDOW_DAYS))).toBeUndefined();
  // The tally counts these turns without naming the value behind them, so
  // this record is the only place it reaches an operator.
  const rejected = logs
    .at("ERROR")
    .find(
      ({ message }) => message === "case_law.reconciliation.floor_rejected",
    );
  expect(String(rejected?.attributes?.["reason"])).toContain(
    "the last two years",
  );
});

test("a failed walk of a counted slice keeps its counts and marks it failed", async () => {
  // A short row the backlog owes, whose publisher then refuses it: the row
  // must not lose what the last successful listing said, and it must leave
  // the backlog's window for the retry arm's.
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  // The days between it and the tip window owe nothing.
  await settleHistory(sourceId);

  const rejection = await rejectionOf(
    runUnitWith({
      sourceId,
      reconciliation: unwalkableSliceStub,
    }),
  );
  expect(rejection).toBeInstanceOf(AdapterFetchError);
  expect(await ledgerRow(sourceId, OWED_SLICE)).toEqual({
    reported: 2,
    collected: 0,
    walkError: "AdapterFetchError: listing refused",
  });

  // A fresh process (no hold) with the same publisher: the failed row is
  // resting, the backlog no longer offers it, and the source is idle.
  expect(
    await runUnitWith({
      sourceId,
      reconciliation: unwalkableSliceStub,
      sliceRetries: new Map(),
    }),
  ).toEqual({ type: "idle" });
});

test("a failed slice is walked again once it has rested, and a listing clears it", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  // The feed's first slice, so the sweep has nothing left to offer and the
  // retry arm is what answers the turn.
  await db.insert(caseLawCoverageSlices).values({
    id: createSafeId<"caseLawCoverageSlice">(),
    sourceId,
    slice: OWED_SLICE,
    reported: null,
    collected: null,
    walkError: "AdapterFetchError: listing refused",
    checkedAt: new Date(
      NOW.getTime() - RECONCILIATION_FAILED_SLICE_RETRY_MS - DAY_IN_MS,
    ),
  });
  await settleHistory(sourceId);

  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, reason: SLICE_WALK_REASON.RETRY, keyable: 2 },
  });
  // Listed again: counted, no longer failed.
  expect(await ledgerRow(sourceId, OWED_SLICE)).toEqual({
    reported: 2,
    collected: 0,
    walkError: null,
  });
});

test("a failed slice still resting is left alone", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await db.insert(caseLawCoverageSlices).values({
    id: createSafeId<"caseLawCoverageSlice">(),
    sourceId,
    slice: OWED_SLICE,
    reported: null,
    collected: null,
    walkError: "AdapterFetchError: listing refused",
    checkedAt: addUtcDays(NOW, 0),
  });
  await settleHistory(sourceId);

  expect(await runUnit(sourceId)).toEqual({ type: "idle" });
  expect(listed).toHaveLength(0);
});

describe("a slice a crawl page marked owed for an item it passed unread", () => {
  /** Settled history and fresh tips, then the crawl's mark on one slice. */
  const seedMarkedSlice = async () => {
    const sourceId = await seedSource();
    await seedFreshTip(sourceId);
    await settleHistory(sourceId);
    // The owner call the crawl pipeline makes as its page passes the item.
    await recordSliceUnfinished(scopedDb, { sourceId, slices: [OWED_SLICE] });
    return sourceId;
  };

  test("stays owed after a walk the publisher cut short", async () => {
    const sourceId = await seedMarkedSlice();
    // The mark leaves the settled counts and owes the slice a walk.
    expect(await ledgerRow(sourceId, OWED_SLICE)).toEqual({
      reported: 0,
      collected: 0,
      walkError: SLICE_LISTING_UNFINISHED,
    });

    const rejection = await rejectionOf(
      runUnitWith({ sourceId, reconciliation: unwalkableSliceStub }),
    );

    expect(rejection).toBeInstanceOf(AdapterFetchError);
    expect(listed.map(({ slice }) => slice)).toEqual([OWED_SLICE]);
    expect(await ledgerRow(sourceId, OWED_SLICE)).toEqual({
      reported: 0,
      collected: 0,
      walkError: "AdapterFetchError: listing refused",
    });
  });

  test("is walked again, cleared by the whole read, and the item it lists comes back stored", async () => {
    const fake = startFakeS3();
    const sourceId = await seedMarkedSlice();
    const documentId = "00000000-0000-4000-8000-0000000000f1";
    const reconciliation: SourceReconciliation = {
      ...stubReconciliation,
      // Only the marked slice lists the item, so nothing else can recover it.
      listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
        listed.push(options);
        return await Promise.resolve({
          items:
            options.slice === OWED_SLICE
              ? [
                  {
                    identity: {
                      type: "document",
                      sourceDocumentId: documentId,
                    },
                    payload: { unid: documentId },
                  },
                ]
              : [],
          totalPages: 1,
        });
      },
      buildDecision: async (payload) => {
        builds.push(payload);
        return await Promise.resolve({
          type: "built",
          decision: plainTextIngestionResult({
            caseNumber: FIXTURE_CASE_NUMBERS[0],
            sourceDocumentId: documentId,
            court: FIXTURE_COURT,
            country: "CZE",
            language: FIXTURE_LANGUAGE,
            metadata: {},
            textFields: absentDecisionTextFields(
              TEXT_ABSENCE_REASON.NOT_PUBLISHED,
            ),
            rawHash: "f1".padEnd(64, "0"),
            fulltext: "Soud rozhodl takto: žaloba se zamítá.",
            documentAst: EMPTY_AST,
          }),
        });
      },
    };
    try {
      expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
        type: "worked",
        summary: { unit: "slice", slice: OWED_SLICE, scheduled: 1 },
      });
      expect(await ledgerRow(sourceId, OWED_SLICE)).toEqual({
        reported: 1,
        collected: 0,
        walkError: null,
      });
      expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
        type: "worked",
        summary: { unit: "parked-retries", written: 1 },
      });
      expect(builds).toEqual([{ unid: documentId }]);
      expect(
        await db
          .select({ fulltext: caseLawDecisions.fulltext })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId))
          .limit(10),
      ).toEqual([{ fulltext: "Soud rozhodl takto: žaloba se zamítá." }]);
    } finally {
      fake.stop();
    }
  });
});

test("held slices are excluded from the backlog window, not filtered after it", async () => {
  // The backlog read is a bounded oldest-first window. A held row filtered
  // out afterwards still occupies a place in it, so a full window of held
  // rows hides every short slice behind them — the same starvation the
  // settled-row touch exists to prevent, arriving by a different route. The
  // holds renew as they expire, so it does not clear on its own.
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  const sliceRetries: SliceRetrySchedule = new Map();
  for (const [index, slice] of SETTLED_SLICES.entries()) {
    sliceRetries.set(slice, NOW.getTime() + DAY_IN_MS);
    await seedSlice({
      sourceId,
      slice,
      reported: 2,
      collected: 0,
      // Oldest-checked, so these fill the window ahead of the one behind them.
      checkedAt: addUtcDays(NOW, -10 - index),
    });
  }
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  expect(sliceRetries.size).toBe(SETTLED_SLICES.length);

  expect(await runUnitWith({ sourceId, sliceRetries })).toMatchObject({
    type: "worked",
  });
  expect(listed.map(({ slice }) => slice)).toEqual([OWED_SLICE, OWED_SLICE]);
});

// ── Rechecking a settled slice ──────────────────────────

/**
 * A settled ledger row is the loop's blind spot. It records what the publisher
 * listed on the day of the walk, nothing re-selects it, and a publisher that
 * goes on adding to the slice for months makes that number quietly wrong, with
 * no short row, no parked item and no failure to show for it. Both halves are
 * asserted: that the recheck fires at all, and that it fires only once the row
 * is old enough to be worth an otherwise-idle turn.
 */
const seedSettledHistory = async (
  sourceId: SafeId<"caseLawSource">,
  checkedAt: Date,
): Promise<void> => {
  await seedFreshTip(sourceId);
  // Also the feed's first slice, so the historical sweep is exhausted and
  // cannot answer the turn ahead of the recheck.
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 1,
    collected: 1,
    checkedAt,
  });
};

type LedgerRowRead = {
  reported: number | null;
  collected: number | null;
  walkError: string | null;
};

/** A slice listed but not finished: owed, and certifying no counts. */
const UNFINISHED_LEDGER_ROW: LedgerRowRead = {
  reported: null,
  collected: null,
  walkError: SLICE_LISTING_UNFINISHED,
};

const ledgerRow = async (
  sourceId: SafeId<"caseLawSource">,
  slice: string,
): Promise<LedgerRowRead | undefined> =>
  (
    await db
      .select({
        reported: caseLawCoverageSlices.reported,
        collected: caseLawCoverageSlices.collected,
        walkError: caseLawCoverageSlices.walkError,
      })
      .from(caseLawCoverageSlices)
      .where(
        and(
          eq(caseLawCoverageSlices.sourceId, sourceId),
          eq(caseLawCoverageSlices.slice, slice),
        ),
      )
      .limit(1)
  ).at(0);

test("a settled slice past the recheck window is re-walked, and a grown listing re-opens it", async () => {
  const sourceId = await seedSource();
  await seedSettledHistory(
    sourceId,
    new Date(NOW.getTime() - RECONCILIATION_SETTLED_RECHECK_MS - DAY_IN_MS),
  );
  await settleHistory(sourceId);

  const outcome = await runUnit(sourceId);

  expect(outcome).toMatchObject({
    type: "worked",
    summary: {
      unit: "slice",
      slice: OWED_SLICE,
      reason: SLICE_WALK_REASON.RECHECK,
    },
  });
  expect(listed.map(({ slice }) => slice)).toEqual([OWED_SLICE, OWED_SLICE]);

  // The publisher now lists two where the row claimed one, and the walk held
  // neither: the row records short and the slice rejoins the ordinary cycle at
  // priority 3. The recheck itself repairs nothing; it only re-states.
  expect(await ledgerRow(sourceId, OWED_SLICE)).toEqual({
    reported: 2,
    collected: 0,
    walkError: null,
  });
});

test("a held recheck candidate yields to the next settled row, not to idle", async () => {
  // The recheck read is `LIMIT 1` on the oldest settled row, so a held row
  // filtered after the query is the whole candidate set and the source reports
  // idle with a later settled row due. Unlike the sweep frontier, skipping one
  // costs nothing: a settled slice keeps its ledger row and is selectable on a
  // later turn, so the only thing the hold changes is which row this turn
  // proves.
  const sourceId = await seedSource();
  const longSettled = new Date(
    NOW.getTime() - RECONCILIATION_SETTLED_RECHECK_MS - DAY_IN_MS,
  );
  await seedSettledHistory(sourceId, longSettled);
  const behind = stepDay(OWED_SLICE, 1);
  await seedSlice({
    sourceId,
    slice: behind,
    reported: 1,
    collected: 1,
    // Younger than the held row, so it is only reached once that one is out,
    // and still the wrong side of the recheck cutoff so it is genuinely due.
    checkedAt: new Date(longSettled.getTime() + DAY_IN_MS / 2),
  });
  await settleHistory(sourceId);

  const sliceRetries: SliceRetrySchedule = new Map([
    [OWED_SLICE, NOW.getTime() + DAY_IN_MS],
  ]);

  expect(await runUnitWith({ sourceId, sliceRetries })).toMatchObject({
    type: "worked",
    summary: {
      unit: "slice",
      slice: behind,
      reason: SLICE_WALK_REASON.RECHECK,
    },
  });
  expect(listed.map(({ slice }) => slice)).toEqual([behind, behind]);
});

test("a settled slice inside the recheck window is left alone", async () => {
  // Otherwise proved history is re-walked at nearly the tip's own cadence, and
  // the politeness budget spent on it is budget not spent on slices that are
  // actually short.
  const sourceId = await seedSource();
  await seedSettledHistory(
    sourceId,
    new Date(NOW.getTime() - RECONCILIATION_SETTLED_RECHECK_MS + DAY_IN_MS),
  );
  await settleHistory(sourceId);

  expect(await runUnit(sourceId)).toEqual({ type: "idle" });
  expect(listed).toEqual([]);
});

// ── Heldness that means detail-held ─────────────────────

/**
 * Metadata exactly as the pipeline writes it, produced by the pipeline's own
 * normalizer rather than spelled out here. The engine's filter reads a path
 * inside this blob; a hand-written stand-in could agree with the filter while
 * both disagreed with the column, and the test would prove nothing.
 */
const storedMetadata = (isListingOnly: boolean): Record<string, unknown> =>
  sanitizeResult(
    plainTextIngestionResult({
      caseNumber: FIXTURE_CASE_NUMBERS[0],
      court: FIXTURE_COURT,
      country: "CZE",
      language: FIXTURE_LANGUAGE,
      isListingOnly,
      metadata: {},
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      rawHash: "0".repeat(64),
      documentAst: EMPTY_AST,
    }) satisfies IngestionResult,
  ).unwrap().metadata;

type SeedDecisionInput = {
  sourceId: SafeId<"caseLawSource">;
  caseNumber: string;
  sourceDocumentId: string | null;
  isListingOnly: boolean;
  contentHash?: string | null | undefined;
  textS3Key?: string | null | undefined;
  normalizedS3Key?: string | null | undefined;
  astS3Key?: string | null | undefined;
  fulltext?: string | null | undefined;
  sourceHash?: string | null | undefined;
  sourceRawS3Key?: string | null | undefined;
  /** Further metadata the adapter stated on the row. */
  stated?: Record<string, unknown> | undefined;
};

const seedDecision = async ({
  caseNumber,
  contentHash,
  textS3Key,
  normalizedS3Key,
  astS3Key,
  fulltext,
  isListingOnly,
  sourceDocumentId,
  sourceId,
  sourceHash,
  sourceRawS3Key,
  stated,
}: SeedDecisionInput): Promise<void> => {
  await db.insert(caseLawDecisions).values({
    id: createSafeId<"caseLawDecision">(),
    sourceId,
    caseNumber,
    sourceDocumentId,
    court: FIXTURE_COURT,
    country: "CZE",
    language: FIXTURE_LANGUAGE,
    metadata: { ...storedMetadata(isListingOnly), ...stated },
    contentHash,
    textS3Key,
    normalizedS3Key,
    astS3Key,
    fulltext,
    sourceHash,
    sourceRawS3Key,
  });
};

/** A short, stale slice: the walk under test, with no other arm firing. */
const seedWalkableSlice = async (
  sourceId: SafeId<"caseLawSource">,
): Promise<void> => {
  await seedFreshTip(sourceId);
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
};

/** One row per listed document identity; only the second carries detail. */
const seedDocumentIdentityRows = async (
  sourceId: SafeId<"caseLawSource">,
): Promise<void> => {
  for (const [index, item] of LISTING_ITEMS.entries()) {
    await seedDecision({
      sourceId,
      caseNumber: FIXTURE_CASE_NUMBERS[index] ?? "",
      sourceDocumentId: item.odkaz.split("/").at(-1) ?? "",
      isListingOnly: index === 0,
    });
  }
};

// Use the registered builders themselves: a newly registered source enters
// this census automatically, including adapters that share one implementation.
test("only the office declares that its crawl validates the same whole-source listing", () => {
  expect(
    listAdapters().flatMap(({ key, reconciliation }) =>
      reconciliation.wholeSource?.crawlRecovery === "same-complete-listing"
        ? [key]
        : [],
    ),
  ).toEqual([ADAPTER_KEYS.CZ_UOHS]);
});

test.each(
  listAdapters().map(
    ({ key, reconciliation }) => [key, reconciliation] as const,
  ),
)(
  "%s: an explicit unkeyable build retires malformed input",
  async (key, reconciliation) => {
    const sourceId = await seedSource();
    const identityKey = `document:${key}-malformed-fixture`;
    const invalidPayload = "invalid retained listing payload";
    await seedItem(sourceId, identityKey, {
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 8,
      nextAttemptAt: new Date(NOW.getTime() - 1),
      payload: invalidPayload,
    });
    expect(await reconciliation.buildDecision(invalidPayload)).toEqual({
      type: "unkeyable",
    });
    const outcome = await runUnit(
      sourceId,
      reconciliation.storedListingRevisionKey !== undefined
        ? {
            ...reconciliation,
            listSlicePage: async () => ({
              items: [
                {
                  identity: {
                    type: "document",
                    sourceDocumentId: `${key}-malformed-fixture`,
                  },
                  payload: invalidPayload,
                },
              ],
              totalPages: 1,
            }),
          }
        : reconciliation,
    );
    expect(outcome).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", terminal: 1, parked: 0 },
    });
    const rows = await db
      .select({
        status: caseLawReconciliationItems.status,
        lastError: caseLawReconciliationItems.lastError,
        nextAttemptAt: caseLawReconciliationItems.nextAttemptAt,
      })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId));
    expect(rows).toEqual([
      {
        status: RECONCILIATION_ITEM_STATUS.TERMINAL,
        lastError: "unkeyable",
        nextAttemptAt: null,
      },
    ]);
  },
);

test("a real publisher session refusal never retires a listed document after repeated due retries", async () => {
  const sourceId = await seedSource();
  const payload = {
    stage: "merits",
    documentId: "25564",
    caseId: "29150",
    caseNumber: "K 2/26",
    decisionForm: "Wyrok",
    decisionDate: "2026-06-25",
    subject: undefined,
    rowHtml: undefined,
    defect: undefined,
  } satisfies PlTkListingRow;
  const identityKey = "document:25564";
  await seedItem(sourceId, identityKey, {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 5,
    nextAttemptAt: new Date(NOW.getTime() - 1),
    payload,
  });

  let requests = 0;
  testFetchState.set(
    asFetchMock(async () => {
      requests += 1;
      return new Response("publisher session refused", {
        status: 429,
        headers: { "Retry-After": "60" },
      });
    }),
  );
  try {
    let now = NOW;
    // A refusal holds the source; the next turn starts once the hold passed.
    const storedHold = async () => {
      const deadline = storedPublisherRefusalDeadline(
        (
          await db
            .select({ config: caseLawSources.config })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
        ).at(0)?.config,
      );
      return deadline !== undefined && deadline > now.getTime()
        ? deadline
        : undefined;
    };
    let retry = 0;
    // The candidates that went before the due retry since its last turn.
    const passedOverBy = new Set<string>();
    for (let turn = 0; turn < 64 && retry < 8; turn += 1) {
      let plan: { candidate: string | undefined; due: readonly string[] } = {
        candidate: undefined,
        due: [],
      };
      // db-await-in-loop: each turn plans from what the last one stored
      const outcome = await runUnitAt(now, {
        sourceId,
        reconciliation: plTkAdapter.reconciliation,
        onPlan: (planned) => {
          plan = planned;
        },
      }).catch((error: unknown) => error);
      const heldUntil = await storedHold();
      if (plan.candidate !== RECONCILIATION_CANDIDATE.PARKED_RETRIES) {
        // Listing work owed beside the retry meets the same refused session,
        // and none of it goes before the retry twice.
        expect(plan.due).toContain(RECONCILIATION_CANDIDATE.PARKED_RETRIES);
        const candidate = plan.candidate ?? panic("A due retry was skipped");
        expect(passedOverBy.has(candidate)).toBe(false);
        passedOverBy.add(candidate);
        if (outcome instanceof Error) {
          expect(outcome).toBeInstanceOf(AdapterFetchError);
        }
        now = heldUntil === undefined ? now : new Date(heldUntil);
        continue;
      }
      passedOverBy.clear();
      retry += 1;
      // Every 429 holds the source, even on a retry of the same identity.
      expect(heldUntil).toBeDefined();
      expect(outcome).toMatchObject({
        type: "worked",
        summary: {
          unit: "parked-retries",
          failed: 0,
          parked: 1,
          terminal: 0,
        },
      });
      const row = (
        await db
          .select()
          .from(caseLawReconciliationItems)
          .where(eq(caseLawReconciliationItems.sourceId, sourceId))
          .limit(1)
      ).at(0);
      expect(row).toMatchObject({
        status: RECONCILIATION_ITEM_STATUS.PARKED,
        attempts: 5 + retry,
        lastError: "publisher-refusal",
      });
      const next =
        row?.nextAttemptAt ??
        panic("A refused session must retain its durable retry");
      expect(next.getTime() - now.getTime()).toBe(7 * DAY_IN_MS);
      now = next;
    }
    expect(retry).toBe(8);
    expect(requests).toBeGreaterThan(0);
    expect(
      logs.records.filter(
        ({ message }) => message === "case_law.reconciliation.item_terminal",
      ),
    ).toEqual([]);
  } finally {
    setSystemTime();
    testFetchState.restore();
  }
});

test("due held identities resolve without fetching while listing-only identities retry", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await seedDocumentIdentityRows(sourceId);
  for (const [index, identityKey] of DOCUMENT_KEYS.entries()) {
    await seedItem(sourceId, identityKey, {
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 5,
      nextAttemptAt: new Date(NOW.getTime() - 1),
      payload: LISTING_ITEMS[index],
    });
  }
  const outcome = await runUnit(sourceId, {
    ...stubReconciliation,
    heldRequiresDetail: true,
  });
  expect(outcome).toMatchObject({
    type: "worked",
    summary: {
      unit: "parked-retries",
      keyable: 2,
      heldBefore: 1,
      parked: 1,
      terminal: 0,
    },
  });
  expect(builds).toEqual([LISTING_ITEMS[0]]);
  expect(listed).toEqual([]);
  const remaining = await db
    .select({
      identityKey: caseLawReconciliationItems.identityKey,
      status: caseLawReconciliationItems.status,
      attempts: caseLawReconciliationItems.attempts,
    })
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));
  expect(remaining).toEqual([
    {
      identityKey: DOCUMENT_KEYS[0] ?? "",
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 6,
    },
  ]);
});

test("a listing-only row is not held where the source requires detail", async () => {
  // Such a row exists because a document fetch failed: the identity is stored
  // and the document is not. Counting it as held is what takes the decision out
  // of every later reconciliation — the slice reads reconciled and nothing ever
  // asks the publisher for the document again.
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  await seedDocumentIdentityRows(sourceId);

  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    heldRequiresDetail: true,
  };
  const outcome = await runUnit(sourceId, reconciliation);

  expect(outcome).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      keyable: 2,
      heldBefore: 1,
      scheduled: 1,
      parked: 0,
    },
  });
  expect(builds).toEqual([]);
  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 1 },
  });
  // The stub row was hunted again; the row carrying detail was left alone.
  expect(builds).toHaveLength(1);
});

const NON_COURT_NONE = {
  reason: LISTING_EXCLUSION_REASON.NON_COURT_LISTING,
  evidence: LISTING_EXCLUSION_EVIDENCE.COURT_CODE_NONE,
} as const;

test("a slice holding an excluded record and a missing decision still reads short", async () => {
  // One listed record's build shows it excluded; the other's read stays
  // unavailable, so that decision is still missing and parked for a retry.
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const [excludedItem] = LISTING_ITEMS;
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    buildDecision: async (payload): Promise<ReconciliationBuildOutcome> => {
      builds.push(payload);
      // The build reads the stored copy of the listed payload.
      return await Promise.resolve(
        Bun.deepEquals(payload, excludedItem)
          ? { type: "excluded", ...NON_COURT_NONE }
          : { type: "detail-unavailable" },
      );
    },
  };
  await runUnit(sourceId, reconciliation);
  await runUnit(sourceId, reconciliation);
  expect(builds).toHaveLength(2);
  const fallDue = async () => {
    await db
      .update(caseLawCoverageSlices)
      .set({ checkedAt: addUtcDays(NOW, -2) })
      .where(
        and(
          eq(caseLawCoverageSlices.sourceId, sourceId),
          eq(caseLawCoverageSlices.slice, OWED_SLICE),
        ),
      );
  };

  // The re-walk reports only the decision: the excluded record is not one.
  await fallDue();
  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      reason: SLICE_WALK_REASON.SHORT,
      listed: 2,
      keyable: 1,
    },
  });
  // Its retired row must not stand in for the decision still missing: the
  // slice stays short and is walked again when it next falls due.
  await fallDue();
  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, reason: SLICE_WALK_REASON.SHORT },
  });
});

test("a record whose read shows it excluded is retired with that evidence", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const [item] = LISTING_ITEMS;
  const id = item.odkaz.split("/").at(-1) ?? panic("Fixture needs an id");
  // The listing keys it as any document; only its build reads the evidence.
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async (): Promise<ReconciliationSlicePage> =>
      await Promise.resolve({
        items: [
          {
            identity: { type: "document", sourceDocumentId: id },
            payload: item,
          },
        ],
        totalPages: 1,
      }),
    buildDecision: async (payload): Promise<ReconciliationBuildOutcome> => {
      builds.push(payload);
      return await Promise.resolve({
        type: "excluded",
        reason: LISTING_EXCLUSION_REASON.NON_COURT_LISTING,
        evidence: LISTING_EXCLUSION_EVIDENCE.COURT_CODE_ABSENT,
      });
    },
  };

  await runUnit(sourceId, reconciliation);
  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", terminal: 1 },
  });
  expect(builds).toEqual([item]);
  expect(
    await db
      .select({
        status: caseLawReconciliationItems.status,
        lastError: caseLawReconciliationItems.lastError,
      })
      .from(caseLawReconciliationItems)
      .where(
        and(
          eq(caseLawReconciliationItems.sourceId, sourceId),
          eq(
            caseLawReconciliationItems.identityKey,
            listingIdentityKey({ type: "document", sourceDocumentId: id }) ??
              panic("A document keys on its publisher id"),
          ),
        ),
      ),
  ).toEqual([
    {
      status: RECONCILIATION_ITEM_STATUS.TERMINAL,
      lastError: "non_court_listing:court_code_absent",
    },
  ]);
});

test("a record its build cannot key is quarantined with what its document stated", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const [item] = LISTING_ITEMS;
  const id = item.odkaz.split("/").at(-1) ?? panic("Fixture needs an id");
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async (): Promise<ReconciliationSlicePage> =>
      await Promise.resolve({
        items: [
          {
            identity: { type: "document", sourceDocumentId: id },
            payload: item,
          },
        ],
        totalPages: 1,
      }),
    buildDecision: async (): Promise<ReconciliationBuildOutcome> =>
      await Promise.resolve({
        type: "unkeyable",
        evidence: { kind: "court_code_unknown", courtCode: "ZZZZ" },
      }),
  };

  await runUnit(sourceId, reconciliation);
  await runUnit(sourceId, reconciliation);
  expect(
    await db
      .select({
        status: caseLawReconciliationItems.status,
        lastError: caseLawReconciliationItems.lastError,
      })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
  ).toEqual([
    {
      status: RECONCILIATION_ITEM_STATUS.TERMINAL,
      lastError: "unkeyable:court_code_unknown:ZZZZ",
    },
  ]);
});

test("a record its build retired as excluded is accounted for by every later walk", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const [item] = LISTING_ITEMS;
  const id = item.odkaz.split("/").at(-1) ?? panic("Fixture needs an id");
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async (): Promise<ReconciliationSlicePage> =>
      await Promise.resolve({
        items: [
          {
            identity: { type: "document", sourceDocumentId: id },
            payload: item,
          },
        ],
        totalPages: 1,
      }),
    buildDecision: async (payload): Promise<ReconciliationBuildOutcome> => {
      builds.push(payload);
      return await Promise.resolve({ type: "excluded", ...NON_COURT_NONE });
    },
  };
  // The first walk owes it, and its build reads it once and retires it.
  await runUnit(sourceId, reconciliation);
  await runUnit(sourceId, reconciliation);
  expect(builds).toEqual([item]);

  // The slice falls due again; the walk lists the record as before.
  await db
    .update(caseLawCoverageSlices)
    .set({ reported: 2, collected: 0, checkedAt: addUtcDays(NOW, -2) })
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, OWED_SLICE),
      ),
    );
  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: { unit: "slice", listed: 1, keyable: 0, scheduled: 0 },
  });
  expect(builds).toEqual([item]);
  const [coverage] = await db
    .select({
      reported: caseLawCoverageSlices.reported,
      collected: caseLawCoverageSlices.collected,
    })
    .from(caseLawCoverageSlices)
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, OWED_SLICE),
      ),
    )
    .limit(1);
  // Accounted for as a record the listing excludes: the slice reads whole.
  expect(coverage).toEqual({ reported: 0, collected: 0 });
});

test("without the declaration both rows count as held, whatever they carry", async () => {
  // The default, and it has to stay the default: a source that ingests
  // metadata first and drains documents later holds a large, legitimately
  // detail-less corpus, and filtering those rows out would report millions of
  // decisions missing and re-ingest every one of them.
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  await seedDocumentIdentityRows(sourceId);

  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 2, parked: 0 },
  });
  expect(builds).toEqual([]);
});

test("the docket half of the identity index applies the same filter", async () => {
  // Two queries answer "held", one per half of the identity index. A filter
  // added to one and not the other would make heldness mean two things for one
  // source, decided by whether the publisher happened to state a document id.
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  for (const [index, caseNumber] of FIXTURE_CASE_NUMBERS.entries()) {
    await seedDecision({
      sourceId,
      caseNumber,
      // The fallback half is exactly the rows stored without a publisher id.
      sourceDocumentId: null,
      isListingOnly: index === 0,
    });
  }

  const reconciliation: SourceReconciliation = {
    ...caseNumberStub,
    heldRequiresDetail: true,
  };
  const outcome = await runUnit(sourceId, reconciliation);

  expect(outcome).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      keyable: 2,
      heldBefore: 1,
      scheduled: 1,
      parked: 0,
    },
  });
  expect(builds).toEqual([]);
  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 1 },
  });
  expect(builds).toHaveLength(1);
});

/** The publisher ids of the two listed items, in listing order. */
const listedDocumentIds = (): [string, string] => [
  LISTING_ITEMS[0].odkaz.split("/").at(-1) ?? "",
  LISTING_ITEMS[1].odkaz.split("/").at(-1) ?? "",
];

type SeedSupplementInput = {
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string;
  /** The judgment whose stored document holds it, or none: parked. */
  judgmentId: SafeId<"caseLawDecision"> | null;
};

const seedSupplement = async ({
  judgmentId,
  sourceDocumentId,
  sourceId,
}: SeedSupplementInput): Promise<void> => {
  await db.insert(caseLawDecisionSupplements).values({
    sourceId,
    sourceDocumentId,
    kind: DECISION_SUPPLEMENT_KIND.REASONS,
    caseNumber: FIXTURE_CASE_NUMBERS[0],
    court: FIXTURE_COURT,
    language: FIXTURE_LANGUAGE,
    judgmentDecisionTypes: ["rozsudek"],
    documentAst: EMPTY_AST,
    sourceHash: "1".repeat(64),
    metadata: {},
    observedAt: NOW,
    decisionId: judgmentId,
    mergedSourceHash: judgmentId === null ? null : "1".repeat(64),
  });
};

/** A judgment under another publisher id, for supplements to be merged into. */
const seedJudgment = async (
  sourceId: SafeId<"caseLawSource">,
): Promise<SafeId<"caseLawDecision">> => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: FIXTURE_CASE_NUMBERS[0],
    sourceDocumentId: "judgment",
    court: FIXTURE_COURT,
    country: "CZE",
    language: FIXTURE_LANGUAGE,
    metadata: storedMetadata(false),
  });
  return id;
};

test.each(["parked", "merged without raw"] as const)(
  "a supplement %s is listed again",
  async (state) => {
    // Placement can stop before the merge or between the merge and the
    // pointer write. Either way the walk still owes the publisher's file.
    const sourceId = await seedSource();
    await seedWalkableSlice(sourceId);
    const [parked, merged] = listedDocumentIds();
    const judgmentId = await seedJudgment(sourceId);
    await seedSupplement({
      sourceId,
      sourceDocumentId: parked,
      judgmentId: state === "parked" ? null : judgmentId,
    });
    await seedSupplement({ sourceId, sourceDocumentId: merged, judgmentId });
    await db
      .update(caseLawDecisionSupplements)
      .set({
        sourceRawS3Key: "stored/reasons",
        sourceRawContentType: "text/plain",
      })
      .where(
        and(
          eq(caseLawDecisionSupplements.sourceId, sourceId),
          eq(caseLawDecisionSupplements.sourceDocumentId, merged),
        ),
      );

    expect(await runUnit(sourceId)).toMatchObject({
      type: "worked",
      summary: {
        slice: OWED_SLICE,
        keyable: 2,
        heldBefore: 1,
        scheduled: 1,
        parked: 0,
      },
    });
    expect(builds).toEqual([]);
    expect(await runUnit(sourceId)).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", parked: 1 },
    });
    expect(builds).toHaveLength(1);
  },
);

test.each(["unlinked", "linked elsewhere"] as const)(
  "a textless unmarked supplement row is re-listed when %s",
  async (placement) => {
    const sourceId = await seedSource();
    await seedWalkableSlice(sourceId);
    const [missing, normal] = listedDocumentIds();
    const judgmentId =
      placement === "unlinked" ? null : await seedJudgment(sourceId);
    await seedSupplement({
      sourceId,
      sourceDocumentId: missing,
      judgmentId,
    });
    await seedDecision({
      sourceId,
      caseNumber: FIXTURE_CASE_NUMBERS[0],
      sourceDocumentId: missing,
      isListingOnly: false,
      sourceHash: "1".repeat(64),
      sourceRawS3Key: "stale/raw-pointer",
    });
    await seedDecision({
      sourceId,
      caseNumber: FIXTURE_CASE_NUMBERS[1],
      sourceDocumentId: normal,
      isListingOnly: false,
    });

    expect(await runUnit(sourceId)).toMatchObject({
      type: "worked",
      summary: {
        slice: OWED_SLICE,
        keyable: 2,
        heldBefore: 1,
        scheduled: 1,
        parked: 0,
      },
    });
    expect(builds).toEqual([]);
    expect(await runUnit(sourceId)).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", parked: 1 },
    });
    expect(builds).toEqual([LISTING_ITEMS[0]]);
  },
);

test("a listing-only textless supplement row stays held", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const [listingOnly, normal] = listedDocumentIds();
  await seedSupplement({
    sourceId,
    sourceDocumentId: listingOnly,
    judgmentId: null,
  });
  await seedDecision({
    sourceId,
    caseNumber: FIXTURE_CASE_NUMBERS[0],
    sourceDocumentId: listingOnly,
    isListingOnly: true,
  });
  await seedDecision({
    sourceId,
    caseNumber: FIXTURE_CASE_NUMBERS[1],
    sourceDocumentId: normal,
    isListingOnly: false,
  });

  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 2, parked: 0 },
  });
  expect(builds).toEqual([]);
});

test("an incomplete corpus pointer tuple does not hold a supplement row", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const [missing, normal] = listedDocumentIds();
  await seedSupplement({
    sourceId,
    sourceDocumentId: missing,
    judgmentId: null,
  });
  await seedDecision({
    sourceId,
    caseNumber: FIXTURE_CASE_NUMBERS[0],
    sourceDocumentId: missing,
    isListingOnly: false,
    contentHash: "f".repeat(64),
    textS3Key: "corpus/text",
  });
  await seedDecision({
    sourceId,
    caseNumber: FIXTURE_CASE_NUMBERS[1],
    sourceDocumentId: normal,
    isListingOnly: false,
  });

  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      keyable: 2,
      heldBefore: 1,
      scheduled: 1,
      parked: 0,
    },
  });
  expect(builds).toEqual([]);
  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 1 },
  });
  expect(builds).toEqual([LISTING_ITEMS[0]]);
});

test.each(["inline", "corpus"] as const)(
  "an unlinked supplement with a stored %s document stays held",
  async (storage) => {
    const sourceId = await seedSource();
    await seedWalkableSlice(sourceId);
    const [stored, normal] = listedDocumentIds();
    await seedSupplement({
      sourceId,
      sourceDocumentId: stored,
      judgmentId: null,
    });
    await seedDecision({
      sourceId,
      caseNumber: FIXTURE_CASE_NUMBERS[0],
      sourceDocumentId: stored,
      isListingOnly: false,
      fulltext: storage === "inline" ? "stored decision text" : null,
      contentHash: storage === "corpus" ? "f".repeat(64) : null,
      textS3Key: storage === "corpus" ? "corpus/text" : null,
      normalizedS3Key: storage === "corpus" ? "corpus/sections" : null,
      astS3Key: storage === "corpus" ? "corpus/ast" : null,
    });
    await seedDecision({
      sourceId,
      caseNumber: FIXTURE_CASE_NUMBERS[1],
      sourceDocumentId: normal,
      isListingOnly: false,
    });

    expect(await runUnit(sourceId)).toMatchObject({
      type: "worked",
      summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 2, parked: 0 },
    });
    expect(builds).toEqual([]);
  },
);

test("marked and redacted textless rows stay held", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const [absorbed, redacted] = listedDocumentIds();
  for (const [sourceDocumentId, caseNumber] of [
    [absorbed, FIXTURE_CASE_NUMBERS[0]],
    [redacted, FIXTURE_CASE_NUMBERS[1]],
  ] as const) {
    await seedSupplement({ sourceId, sourceDocumentId, judgmentId: null });
    await seedDecision({
      sourceId,
      caseNumber,
      sourceDocumentId,
      isListingOnly: false,
    });
  }
  const judgmentId = await seedJudgment(sourceId);
  await db
    .update(caseLawDecisions)
    .set({
      metadata: metadataWithDecisionAbsorption(
        sql`${caseLawDecisions.metadata}`,
        {
          decisionId: judgmentId,
          kind: DECISION_SUPPLEMENT_KIND.REASONS,
          sourceDocumentId: absorbed,
        },
      ),
    })
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        eq(caseLawDecisions.sourceDocumentId, absorbed),
      ),
    );
  await db
    .update(caseLawDecisions)
    .set({ redactedAt: NOW })
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        eq(caseLawDecisions.sourceDocumentId, redacted),
      ),
    );

  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 2, parked: 0 },
  });
  expect(builds).toEqual([]);
});

test("a merged supplement whose standalone row still stands is listed again", async () => {
  // The absorption failed after the merge: two public copies of the text,
  // until a placement takes the row out.
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const [standing, absorbed] = listedDocumentIds();
  const judgmentId = await seedJudgment(sourceId);
  for (const [index, sourceDocumentId] of [standing, absorbed].entries()) {
    await seedSupplement({ sourceId, sourceDocumentId, judgmentId });
    await seedDecision({
      sourceId,
      caseNumber: FIXTURE_CASE_NUMBERS[index] ?? "",
      sourceDocumentId,
      isListingOnly: false,
    });
  }
  await db
    .update(caseLawDecisions)
    .set({
      metadata: metadataWithDecisionAbsorption(
        sql`${caseLawDecisions.metadata}`,
        {
          decisionId: judgmentId,
          kind: DECISION_SUPPLEMENT_KIND.REASONS,
          sourceDocumentId: absorbed,
        },
      ),
    })
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        eq(caseLawDecisions.sourceDocumentId, absorbed),
      ),
    );

  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      keyable: 2,
      heldBefore: 1,
      scheduled: 1,
      parked: 0,
    },
  });
  expect(builds).toEqual([]);
  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 1 },
  });
  expect(builds).toHaveLength(1);
});

test("a record kind declared complete without a document is held on its record alone", async () => {
  // The data-protection authority's portal lists decisions, whose bodies it
  // serves, beside court rulings it files as records only. Both are stored
  // under the no-document marker when they carry no text: the decision
  // because its body failed, the ruling by design. Only the first is missing.
  const decisionUrn = "urn:ndoc:gov:pl:uodo:2022:dkn_5131_45";
  const rulingUrn = "urn:ndoc:court:pl:sa:2023:ii_sa-wa_996";
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  for (const sourceDocumentId of [decisionUrn, rulingUrn]) {
    await seedDecision({
      sourceId,
      caseNumber: sourceDocumentId,
      sourceDocumentId,
      isListingOnly: true,
    });
  }

  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
      listed.push(options);
      return await Promise.resolve({
        items: [decisionUrn, rulingUrn].map((sourceDocumentId) => ({
          identity: { type: "document", sourceDocumentId },
          payload: { refid: sourceDocumentId },
        })),
        totalPages: 1,
      });
    },
    heldRequiresDetail: true,
    heldWithoutDetail: plUodoHeldWithoutDetail,
  };
  const outcome = await runUnit(sourceId, reconciliation);

  expect(outcome).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      keyable: 2,
      heldBefore: 1,
      scheduled: 1,
      parked: 0,
    },
  });
  expect(builds).toEqual([]);
  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 1 },
  });
  // The decision was hunted again; the ruling was left alone.
  expect(builds).toEqual([{ refid: decisionUrn }]);
});

test("a row stating a declared reason for holding no document is held on that reason", async () => {
  // The competition authority files some decisions only as scans, and some
  // with no file at all. Their rows hold no text by the publisher's doing and
  // carry the no-document marker a failed fetch leaves too; the reason the
  // adapter states on the row is what tells the two apart.
  const scanned = "0000000000000000000000000000000A";
  const failed = "0000000000000000000000000000000B";
  const otherReason = "0000000000000000000000000000000C";
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  await seedDecision({
    sourceId,
    caseNumber: scanned,
    sourceDocumentId: scanned,
    isListingOnly: true,
    stated: { documentAbsence: "scanned" },
  });
  await seedDecision({
    sourceId,
    caseNumber: failed,
    sourceDocumentId: failed,
    isListingOnly: true,
  });
  await seedDecision({
    sourceId,
    caseNumber: otherReason,
    sourceDocumentId: otherReason,
    isListingOnly: true,
    stated: { documentAbsence: "not-declared" },
  });

  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
      listed.push(options);
      return await Promise.resolve({
        items: [scanned, failed, otherReason].map((sourceDocumentId) => ({
          identity: { type: "document", sourceDocumentId },
          payload: { unid: sourceDocumentId },
        })),
        totalPages: 1,
      });
    },
    heldRequiresDetail: true,
    heldWithoutDocument: {
      metadataKey: "documentAbsence",
      reasons: ["scanned", "no-attachment"],
    },
  };
  const outcome = await runUnit(sourceId, reconciliation);

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 3, heldBefore: 1, scheduled: 2 },
  });
  expect(builds).toEqual([]);
  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 2 },
  });
  // The scan was left alone; the failed fetch and the undeclared reason were
  // hunted again.
  expect(builds).toEqual([{ unid: failed }, { unid: otherReason }]);
});

/** A decision with no document, as an adapter hands one over. */
const plainDecision = (
  sourceDocumentId: string,
  metadata: Record<string, string> = {},
): IngestionResult =>
  plainTextIngestionResult({
    caseNumber: sourceDocumentId,
    sourceDocumentId,
    court: FIXTURE_COURT,
    country: "CZE",
    language: FIXTURE_LANGUAGE,
    metadata,
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: sourceDocumentId.padEnd(64, "0").slice(0, 64),
    documentAst: EMPTY_AST,
  });

const hudocListing = (itemid: string) => ({
  columns: {
    itemid,
    kpdate: "2018-04-05",
    languageisocode: "ENG",
    doctype: "HEJUD",
    docname: "PUBLISHED TITLE",
  },
});

const hudocReviewWalk = (
  rows: readonly ReturnType<typeof hudocListing>[],
): SourceReconciliation => {
  const {
    heldRequiresDetail,
    heldWithoutDocument,
    storedListingRevisionKey,
    revisionOf,
  } = coeEchrAdapter.reconciliation;
  return {
    ...stubReconciliation,
    heldRequiresDetail,
    heldWithoutDocument,
    storedListingRevisionKey,
    revisionOf,
    listSlicePage: async () =>
      await Promise.resolve({
        items: rows.map((payload) => ({
          identity: {
            type: "document",
            sourceDocumentId: payload.columns.itemid,
          },
          payload,
        })),
        totalPages: 1,
      }),
  };
};

test("a withdrawn row whose stored listing revision changed is asked for again", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const changed = hudocListing("001-181901");
  const same = hudocListing("001-181902");
  const reconciliation = hudocReviewWalk([changed, same]);
  const revisionKey =
    reconciliation.storedListingRevisionKey ?? panic("A revision key");
  for (const [payload, revision] of [
    [changed, { docname: "AN EARLIER TITLE" }],
    [same, reconciliation.revisionOf(same)],
  ] as const) {
    // db-await-in-loop: two fixture rows
    await seedDecision({
      sourceId,
      caseNumber: payload.columns.itemid,
      sourceDocumentId: payload.columns.itemid,
      isListingOnly: false,
      stated: { [revisionKey]: revision },
    });
  }
  await db
    .update(caseLawDecisions)
    .set({ textWithdrawnAt: NOW })
    .where(eq(caseLawDecisions.sourceId, sourceId));

  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: { unit: "slice", keyable: 2, heldBefore: 1, scheduled: 1 },
  });
});

test.each(["fails", "changes"])(
  "parked HUDOC items back off across retry batches when their slice verification %s",
  async (verification) => {
    const sourceId = await seedSource();
    await seedFreshTip(sourceId);
    await settleHistory(sourceId);
    const nextSlice = stepDay(OWED_SLICE, 1);
    const healthy = hudocListing("001-181900");
    // One more than a due-retry turn's default record budget (50), so the
    // failing slice alone would fill every batch if it did not back off.
    const failed = Array.from({ length: 51 }, (_, index) =>
      hudocListing(`001-${181_821 + index}`),
    );
    const futureAt = addUtcDays(NOW, 1);
    const item = (
      payload: ReturnType<typeof hudocListing>,
      nextAttemptAt: Date,
    ) => ({
      id: createSafeId<"caseLawReconciliationItem">(),
      sourceId,
      slice: OWED_SLICE,
      identityKey: `document:${payload.columns.itemid}`,
      payload,
      attempts: 2,
      nextAttemptAt,
    });
    await db
      .insert(caseLawReconciliationItems)
      .values([
        ...failed.map((payload) => item(payload, new Date(NOW.getTime() - 2))),
        item(hudocListing("001-181899"), futureAt),
        { ...item(healthy, new Date(NOW.getTime() - 1)), slice: nextSlice },
      ]);

    const other = hudocReviewWalk([healthy]);
    const broken = hudocReviewWalk(failed);
    const badListing = mock(broken.listSlicePage)
      .mockImplementationOnce(broken.listSlicePage)
      .mockImplementationOnce(async ({ slice }) => {
        if (verification === "fails") {
          throw new AdapterFetchError({
            message: "Listing unavailable",
            adapterKey: "engine-fixture",
            cursor: slice,
          });
        }
        return { items: [], totalPages: 1 };
      });
    const reconciliation = {
      ...other,
      listSlicePage: async (options: ReconciliationSlicePageOptions) =>
        await (options.slice === OWED_SLICE
          ? badListing(options)
          : other.listSlicePage(options)),
    };

    expect(await rejectionOf(runUnit(sourceId, reconciliation))).toBeInstanceOf(
      AdapterFetchError,
    );
    expect(await runUnit(sourceId, reconciliation)).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", keyable: 1 },
    });
    expect(badListing).toHaveBeenCalledTimes(2);
    expect(builds).toEqual([healthy]);

    const rows = await db
      .select({
        attempts: caseLawReconciliationItems.attempts,
        nextAttemptAt: caseLawReconciliationItems.nextAttemptAt,
      })
      .from(caseLawReconciliationItems)
      .where(
        and(
          eq(caseLawReconciliationItems.sourceId, sourceId),
          eq(caseLawReconciliationItems.slice, OWED_SLICE),
        ),
      )
      .orderBy(caseLawReconciliationItems.nextAttemptAt);
    expect(rows).toEqual([
      ...failed.map(() => ({
        attempts: 2,
        nextAttemptAt: new Date(NOW.getTime() + 60 * 60_000),
      })),
      { attempts: 2, nextAttemptAt: futureAt },
    ]);
  },
);

test.each(["scope change", "strike-off"] as const)(
  "an ISIR %s clears an excluded parked listing without reading its PDF",
  async (reason) => {
    const broadScope = CZ_ISIR_DECISION_SCOPE.APPELLATE_AND_INSOLVENCY_COURT;
    const sourceId = await seedSource({ decisionScope: broadScope });
    const file = new URL(
      "adapters/__fixtures__/cz-isir-feed-page.xml",
      import.meta.url,
    );
    const page = readCzIsirActionPage(await Bun.file(file).text()).unwrap();
    const action =
      page.actions.find(({ id }) => id === 65_000_689) ??
      panic("fixture action missing");
    const order =
      reason === "scope change" ? { ...action, eventType: 66 } : action;
    expect(czIsirDecisionAction(order, broadScope)).toEqual({
      type: "decision",
      documentId: "65350048",
    });
    await seedItem(sourceId, "document:65350048", {
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() - 1),
      payload: order,
    });
    await db
      .update(caseLawSources)
      .set({
        config: {
          decisionScope:
            CZ_ISIR_DECISION_SCOPE.APPELLATE_AND_SUBSTANTIVE_INSOLVENCY,
        },
      })
      .where(eq(caseLawSources.id, sourceId));
    if (reason === "strike-off") {
      await retireIsirRows();
      await db
        .update(caseLawSources)
        .set({ adapterKey: ADAPTER_KEYS.CZ_ISIR })
        .where(eq(caseLawSources.id, sourceId));
      expect(
        await withCaseLawSourceIngestionLease(
          { scopedDb, sourceId },
          async (lease) => {
            const offered = czIsirListingOnlyDecision(action, "65350049");
            // Exercise the final writer with a usable issuing court; a listing
            // with an unstated court parks before it reaches the write turn.
            const attemptedSibling = plainTextIngestionResult({
              ...offered,
              caseNumber: "2 VSPH 100/2023",
              caseNumberIsPlaceholder: false,
              court: "Vrchní soud v Praze",
              decisionDate: "2023-10-24",
              sourceRaw: undefined,
              sourceRawContentType: undefined,
            });
            let writeTurns = 0;
            const outcome = (
              await processDecision({
                input: attemptedSibling,
                sourceId,
                scopedDb,
                observationOrder: 1n,
                observedAt: NOW,
                graphTurn: async (write) => {
                  writeTurns++;
                  // The writer already passed its early check and planned a write.
                  await rememberIsirStrikeOffs({
                    scopedDb,
                    sourceId,
                    leaseToken: lease.leaseToken,
                    strikeOffs: [
                      {
                        actionId: 81_530_365,
                        courtCode: "MSPHAAB",
                        fileMark: action.fileMark,
                      },
                    ],
                  });
                  return await write();
                },
              })
            ).unwrap();
            expect(writeTurns).toBe(1);
            const unreadSibling = (
              await processDecision({
                input: offered,
                sourceId,
                scopedDb,
                observationOrder: 2n,
                observedAt: NOW,
              })
            ).unwrap();
            expect(unreadSibling).toMatchObject({ inserted: false });
            return outcome;
          },
        ),
      ).toMatchObject({ inserted: false });
    }

    const requested = mock(
      async () => await Promise.resolve(new Response(null, { status: 404 })),
    );
    testFetchState.set(asFetchMock(requested));
    try {
      expect(
        await runUnitWith({
          sourceId,
          reconciliation: czIsirAdapter.reconciliation,
        }),
      ).toMatchObject({
        type: "worked",
        summary: {
          unit: "parked-retries",
          keyable: 1,
          parked: 0,
          terminal: 0,
          written: 0,
        },
      });
      expect(requested).not.toHaveBeenCalled();
      expect(
        await db
          .select({ id: caseLawReconciliationItems.id })
          .from(caseLawReconciliationItems)
          .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId)),
      ).toEqual([]);
    } finally {
      testFetchState.restore();
    }
  },
);

test("a parked HUDOC retry applies with time remaining after slow verification", async () => {
  const config = { decisionScope: "fixture-scope" };
  const sourceId = await seedSource(config);
  await seedFreshTip(sourceId);
  const row = hudocListing("001-181821");
  await seedItem(sourceId, `document:${row.columns.itemid}`, {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: new Date(NOW.getTime() - 1),
    payload: row,
  });
  const walk = hudocReviewWalk([row]);
  const clock = publisherPacedClock(4 * 60_000);
  const listSlicePage = mock(walk.listSlicePage).mockImplementationOnce(
    async (options) => {
      clock.age();
      return await walk.listSlicePage(options);
    },
  );
  expect(
    await runUnitWith({
      sourceId,
      now: clock.now,
      reconciliation: { ...walk, listSlicePage },
    }),
  ).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 1, deferred: 0 },
  });
  expect(listSlicePage).toHaveBeenCalledTimes(2);
  expect(listSlicePage.mock.calls.map(([options]) => options.config)).toEqual([
    config,
    config,
  ]);
  expect(builds).toEqual([row]);
});

test("parked HUDOC retries pause once for each build and skip pauses for held or withdrawn items", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  const first = hudocListing("001-181821");
  const held = hudocListing("001-181822");
  const withdrawn = hudocListing("001-181823");
  const last = hudocListing("001-181824");
  const due = [first, held, withdrawn, last];
  await seedDecision({
    sourceId,
    sourceDocumentId: held.columns.itemid,
    caseNumber: held.columns.itemid,
    fulltext: "Published judgment",
    isListingOnly: false,
    stated: { hudoc: held.columns },
  });
  await db.insert(caseLawReconciliationItems).values(
    due.map((payload, index) => ({
      id: createSafeId<"caseLawReconciliationItem">(),
      sourceId,
      slice: OWED_SLICE,
      identityKey: `document:${payload.columns.itemid}`,
      payload,
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() - due.length + index),
    })),
  );

  const walk = hudocReviewWalk([first, held, last]);
  const fetchDelayMs = RECONCILIATION_INGEST_BUDGET_MS / 3;
  const clock = publisherPacedClock(fetchDelayMs);
  const pacing: unknown[] = [];
  const outcome = await runReconciliationWorkUnit({
    publisherGate: getPublisherRequestGate(),
    adapterKey: "engine-fixture",
    sourceId,
    reparseStoredRaw: undefined,
    scopedDb,
    now: clock.now,
    sliceRetries: new Map(),
    fetchDelayMs,
    sleep: async (ms) => {
      if (ms === fetchDelayMs) {
        pacing.push(ms);
        clock.age();
      }
      await Promise.resolve();
    },
    reconciliation: {
      ...walk,
      buildDecision: async (payload, signal) => {
        pacing.push(payload);
        return await walk.buildDecision(payload, signal);
      },
    },
  });
  expect(pacing).toEqual([fetchDelayMs, first, fetchDelayMs, last]);
  expect(outcome).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 2, heldBefore: 1, deferred: 0 },
  });
});

test("a parked HUDOC retry resumes both listing passes before rebuilding", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await settleHistory(sourceId);
  const row = hudocListing("001-181821");
  await seedItem(sourceId, `document:${row.columns.itemid}`, {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: new Date(NOW.getTime() - 1),
    payload: row,
  });
  const walk = hudocReviewWalk([row]);
  const pagesPerPass = 8;
  const pageMinutes = 4;
  // The lease clock and its heartbeat timers advance with each page, as 16
  // bounded requests would, without a real wait.
  let nowMs = Temporal.Now.instant().epochMilliseconds;
  const clock = spyOn(Temporal.Now, "instant").mockImplementation(() =>
    Temporal.Instant.fromEpochMilliseconds(nowMs),
  );
  const timers = new Set<{ at: number; wake: () => void }>();
  const waitForLeaseTimer = async (ms: number, signal: AbortSignal) => {
    const tick = Promise.withResolvers<undefined>();
    const timer = {
      at: nowMs + ms,
      wake: () => {
        signal.removeEventListener("abort", timer.wake);
        timers.delete(timer);
        tick.resolve(undefined);
      },
    };
    timers.add(timer);
    signal.addEventListener("abort", timer.wake, { once: true });
    await tick.promise;
  };
  const listSlicePage = mock(
    async (options: ReconciliationSlicePageOptions) => {
      nowMs += pageMinutes * 60_000;
      // The stored lease ages by the same span, so only a renewal keeps it.
      await db
        .update(caseLawSources)
        .set({
          ingestionLeaseExpiresAt: sql`${caseLawSources.ingestionLeaseExpiresAt} - make_interval(mins => ${pageMinutes})`,
        })
        .where(eq(caseLawSources.id, sourceId));
      for (const timer of timers) {
        if (nowMs >= timer.at) {
          timer.wake();
        }
      }
      // Let a woken heartbeat renew before the next request.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      const listingPage = await walk.listSlicePage(options);
      return {
        items: options.page === 0 ? listingPage.items : [],
        totalPages: pagesPerPass,
      };
    },
  );
  try {
    const run = async () =>
      await runReconciliationWorkUnit({
        publisherGate: getPublisherRequestGate(),
        adapterKey: "engine-fixture",
        sourceId,
        reconciliation: { ...walk, listSlicePage },
        reparseStoredRaw: undefined,
        scopedDb,
        now: () => new Date(nowMs),
        fetchDelayMs: 0,
        sleep: async () => await Promise.resolve(),
        sliceRetries: new Map(),
        waitForLeaseTimer,
      });
    expect(await run()).toMatchObject({ type: "yielded" });
    expect(listSlicePage).toHaveBeenCalledTimes(7);
    expect(await run()).toMatchObject({ type: "yielded" });
    expect(listSlicePage).toHaveBeenCalledTimes(14);
    expect(await run()).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", parked: 1, deferred: 0 },
    });
  } finally {
    clock.mockRestore();
  }
  expect(listSlicePage).toHaveBeenCalledTimes(2 * pagesPerPass);
  expect(builds).toEqual([row]);
});

test("a parked HUDOC retry verifies one distinct slice per unit", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await settleHistory(sourceId);
  const nextSlice = stepDay(OWED_SLICE, 1);
  const first = hudocListing("001-181821");
  const other = hudocListing("001-181823");
  const last = hudocListing("001-181825");
  const due = [
    { payload: first, slice: OWED_SLICE },
    { payload: other, slice: nextSlice },
    { payload: last, slice: OWED_SLICE },
  ];
  await db.insert(caseLawReconciliationItems).values(
    due.map(({ payload, slice }, index) => ({
      id: createSafeId<"caseLawReconciliationItem">(),
      sourceId,
      slice,
      identityKey: `document:${payload.columns.itemid}`,
      payload,
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() - due.length + index),
    })),
  );

  const oldest = hudocReviewWalk([first, last]);
  const next = hudocReviewWalk([other]);
  const listSlicePage = mock(
    async (options: ReconciliationSlicePageOptions) =>
      await (options.slice === OWED_SLICE ? oldest : next).listSlicePage(
        options,
      ),
  );
  const walk = { ...oldest, listSlicePage };
  expect(await runUnit(sourceId, walk)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 2, deferred: 1 },
  });
  expect(listSlicePage.mock.calls.map(([{ slice }]) => slice)).toEqual([
    OWED_SLICE,
    OWED_SLICE,
  ]);
  expect(builds).toEqual([first, last]);

  expect(await runUnit(sourceId, walk)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 1, deferred: 0 },
  });
  expect(listSlicePage.mock.calls.map(([{ slice }]) => slice)).toEqual([
    OWED_SLICE,
    OWED_SLICE,
    nextSlice,
    nextSlice,
  ]);
  expect(builds).toEqual([first, last, other]);
});

test("a due HUDOC retry rechecks the listing before it can replace a held correction", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  const current = hudocListing("001-181821");
  const sourceDocumentId = current.columns.itemid;
  const stale = { columns: { ...current.columns, docname: "EARLIER TITLE" } };
  await seedDecision({
    sourceId,
    sourceDocumentId,
    caseNumber: sourceDocumentId,
    fulltext: "Published judgment",
    isListingOnly: false,
    stated: { hudoc: current.columns },
  });
  await seedItem(sourceId, `document:${sourceDocumentId}`, {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: new Date(NOW.getTime() - 1),
    payload: stale,
  });
  const walk = hudocReviewWalk([current]);
  const listSlicePage = mock(walk.listSlicePage);
  await runUnit(sourceId, { ...walk, listSlicePage });
  expect(listSlicePage).toHaveBeenCalled();
  expect(builds).toEqual([]);
  const rows = await db
    .select({ metadata: caseLawDecisions.metadata })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  expect(rows).toMatchObject([{ metadata: { hudoc: current.columns } }]);
  expect(
    await db
      .select({ key: caseLawReconciliationItems.identityKey })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
  ).toEqual([]);
});

test.each(["held", "unheld"])(
  "a due HUDOC retry with a %s row builds from the verification pass",
  async (state) => {
    const sourceId = await seedSource();
    await seedFreshTip(sourceId);
    const verified = hudocListing("001-181821");
    const sourceDocumentId = verified.columns.itemid;
    const stale = {
      columns: { ...verified.columns, docname: "EARLIER TITLE" },
    };
    const first = {
      columns: { ...verified.columns, docname: "INTERIM TITLE" },
    };
    const isHeld = state === "held";
    await seedDecision({
      sourceId,
      sourceDocumentId,
      caseNumber: sourceDocumentId,
      ...(isHeld ? { fulltext: "Published judgment" } : {}),
      isListingOnly: !isHeld,
      stated: { hudoc: isHeld ? stale.columns : first.columns },
    });
    await seedItem(sourceId, `document:${sourceDocumentId}`, {
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() - 1),
      payload: stale,
    });
    const firstWalk = hudocReviewWalk([first]);
    const finalWalk = hudocReviewWalk([verified]);
    const listSlicePage = mock(firstWalk.listSlicePage)
      .mockImplementationOnce(firstWalk.listSlicePage)
      .mockImplementationOnce(finalWalk.listSlicePage);
    await runUnit(sourceId, { ...firstWalk, listSlicePage });
    expect(builds).toEqual([verified]);
    expect(listSlicePage).toHaveBeenCalledTimes(2);
    const pending = await db
      .select({ payload: caseLawReconciliationItems.payload })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId));
    expect(pending).toEqual([{ payload: verified }]);
  },
);

test("a revised HUDOC listing with absent text parks without credit and leaves the next repair slot available", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const revised = hudocListing("001-181821");
  const next = hudocListing("001-181822");
  const sourceDocumentId = revised.columns.itemid;
  await seedDecision({
    sourceId,
    sourceDocumentId,
    caseNumber: sourceDocumentId,
    fulltext: "Published judgment",
    isListingOnly: false,
    stated: { hudoc: { ...revised.columns, docname: "EARLIER TITLE" } },
  });
  const walk = hudocReviewWalk([revised, next]);
  const reconciliation: SourceReconciliation = {
    ...walk,
    buildDecision: async (payload, signal) =>
      await (payload === revised
        ? coeEchrAdapter.reconciliation.buildDecision(payload, signal)
        : walk.buildDecision(payload, signal)),
  };
  // No other history is owed, so the due-retry turns follow the walk back to
  // back.
  await settleHistory(sourceId);
  expect(
    await runUnitWith({ sourceId, reconciliation, sliceIngestBudget: 1 }),
  ).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, scheduled: 2, written: 0, parked: 0 },
  });
  expect(builds).toEqual([]);
  testFetchState.set(
    asFetchMock(async () => new Response(null, { status: 404 })),
  );
  const first = await runUnitWith({
    sourceId,
    reconciliation,
    sliceIngestBudget: 1,
  }).finally(() => testFetchState.restore());
  expect(first).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", written: 0, parked: 1, deferred: 0 },
  });
  expect(
    await runUnitWith({ sourceId, reconciliation, sliceIngestBudget: 1 }),
  ).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", deferred: 0 },
  });
  expect(builds).toEqual([next]);
});

test("HUDOC reconciliation rebuilds a corrected held listing and leaves an unchanged judgment alone", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const changed = hudocListing("001-181821");
  const unchanged = hudocListing("001-181822");
  await seedDecision({
    sourceId,
    caseNumber: "40160/12",
    sourceDocumentId: changed.columns.itemid,
    fulltext: "Published judgment",
    isListingOnly: false,
    stated: { hudoc: { ...changed.columns, docname: "EARLIER TITLE" } },
  });
  await seedDecision({
    sourceId,
    caseNumber: "40161/12",
    sourceDocumentId: unchanged.columns.itemid,
    fulltext: "Published judgment",
    isListingOnly: false,
    stated: { hudoc: unchanged.columns },
  });
  const reconciliation = coeEchrAdapter.reconciliation;
  const walk: SourceReconciliation = {
    ...stubReconciliation,
    ...reconciliation,
    firstSlice: stubReconciliation.firstSlice,
    sliceOf: stubReconciliation.sliceOf,
    nextSlice: stubReconciliation.nextSlice,
    previousSlice: stubReconciliation.previousSlice,
    tipWindowDays: stubReconciliation.tipWindowDays,
    listSlicePage: async () =>
      await Promise.resolve({
        items: [changed, unchanged].map((payload) => ({
          identity: {
            type: "document",
            sourceDocumentId: payload.columns.itemid,
          },
          payload,
        })),
        totalPages: 1,
      }),
    buildDecision: stubReconciliation.buildDecision,
  };
  // The walk owes only the corrected listing; the due-retry turn rebuilds it.
  expect(await runUnit(sourceId, walk)).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, heldBefore: 1, scheduled: 1 },
  });
  expect(builds).toEqual([]);
  expect(await runUnit(sourceId, walk)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(builds).toEqual([changed]);
});

test("a confirmed HUDOC document absence does not spend the next slice's repair budget", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const absent = hudocListing("001-181821");
  const available = hudocListing("001-181822");
  await seedDecision({
    sourceId,
    caseNumber: "40160/12",
    sourceDocumentId: absent.columns.itemid,
    isListingOnly: true,
    stated: { hudoc: absent.columns, hudocTextState: "document-absent" },
  });
  const reconciliation = coeEchrAdapter.reconciliation;
  const run = async () =>
    await runUnitWith({
      sourceId,
      sliceIngestBudget: 1,
      reconciliation: {
        ...stubReconciliation,
        heldRequiresDetail: reconciliation.heldRequiresDetail,
        heldWithoutDocument: reconciliation.heldWithoutDocument,
        listSlicePage: async () =>
          await Promise.resolve({
            items: [absent, available].map((payload) => ({
              identity: {
                type: "document",
                sourceDocumentId: payload.columns.itemid,
              },
              payload,
            })),
            totalPages: 1,
          }),
      },
    });
  // The confirmed absence is held, so the walk owes only the available one.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, heldBefore: 1, scheduled: 1 },
  });
  expect(builds).toEqual([]);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(builds).toEqual([available]);
});

/** A well-formed ZIP the HUDOC conversion route accepts, without a Word body. */
const unreadableHudocDocx = async () => {
  const archive = new ZipArchive();
  archive.set("unrelated.xml", new TextEncoder().encode("<root/>"));
  return await archive.generate();
};

test("a HUDOC document the parser rejects is stored for replay and stays due for a recheck", async () => {
  const fake = startFakeS3();
  const sourceId = await seedSource();
  const row = hudocListing("001-181821");
  const docx = await unreadableHudocDocx();
  const recheck = coeEchrAdapter.reconciliation.textlessHeldRecheck;
  try {
    await seedWalkableSlice(sourceId);
    const reconciliation: SourceReconciliation = {
      ...hudocReviewWalk([row]),
      buildDecision: coeEchrAdapter.reconciliation.buildDecision,
    };
    expect(await runUnit(sourceId, reconciliation)).toMatchObject({
      type: "worked",
      summary: { slice: OWED_SLICE, scheduled: 1, written: 0 },
    });
    testFetchState.set(asFetchMock(async () => new Response(docx)));
    const outcome = await runUnit(sourceId, reconciliation).finally(() =>
      testFetchState.restore(),
    );
    expect(outcome).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", written: 1, parked: 0 },
    });
    const stored = (
      await db
        .select({
          fulltext: caseLawDecisions.fulltext,
          metadata: caseLawDecisions.metadata,
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
          updatedAt: caseLawDecisions.updatedAt,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
    ).at(0);
    expect(stored).toMatchObject({
      fulltext: null,
      metadata: { hudocTextState: "document-unreadable" },
    });
    const storedObject = (key: string | null | undefined) =>
      [...fake.objects.entries()]
        .find(
          ([path]) =>
            key !== null && key !== undefined && path.endsWith(`/${key}`),
        )
        ?.at(1);
    const envelope = storedObject(stored?.sourceRawS3Key);
    if (envelope === undefined || typeof envelope === "string") {
      panic("Expected the stored HUDOC envelope");
    }
    const document = decodeSourceRawEnvelopeObjects(
      new TextDecoder().decode(envelope.bytes),
    )[HUDOC_RAW_PART.DOCUMENT];
    expect(document).toMatchObject({
      sha256: createSha256().update(docx).digest("hex"),
      byteLength: docx.byteLength,
    });
    expect({ value: storedObject(document?.location) }).toHaveProperty(
      "value.bytes",
      docx,
    );
    expect(
      await db
        .select({ id: caseLawReconciliationItems.identityKey })
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
    ).toEqual([]);
    const updatedAt =
      stored?.updatedAt ?? panic("Expected the stored HUDOC row");
    const dueBefore = async (before: Date) =>
      await scopedDb(
        async (tx) =>
          await textlessHeldRecheckSelection({
            tx,
            sourceId,
            recheck,
            before,
            limit: 1,
          }),
      );
    expect(await dueBefore(updatedAt)).toEqual([]);
    expect(await dueBefore(new Date(updatedAt.getTime() + 1))).toHaveLength(1);
  } finally {
    fake.stop();
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

test("an unreadable HUDOC document never replaces a stored readable judgment", async () => {
  const fake = startFakeS3();
  const sourceId = await seedSource();
  const revised = hudocListing("001-181821");
  const docx = await unreadableHudocDocx();
  try {
    await seedWalkableSlice(sourceId);
    await seedDecision({
      sourceId,
      sourceDocumentId: revised.columns.itemid,
      caseNumber: revised.columns.itemid,
      fulltext: "Published judgment",
      isListingOnly: false,
      stated: { hudoc: { ...revised.columns, docname: "EARLIER TITLE" } },
    });
    let requests = 0;
    testFetchState.set(
      asFetchMock(async () => {
        requests++;
        return new Response(docx);
      }),
    );
    const reconciliation: SourceReconciliation = {
      ...hudocReviewWalk([revised]),
      buildDecision: coeEchrAdapter.reconciliation.buildDecision,
    };
    // The walk owes the revised listing and asks for no document.
    await runUnit(sourceId, reconciliation);
    expect(requests).toBe(0);
    await runUnit(sourceId, reconciliation).finally(() =>
      testFetchState.restore(),
    );
    expect(requests).toBe(1);
    const stored = (
      await db
        .select({
          fulltext: caseLawDecisions.fulltext,
          metadata: caseLawDecisions.metadata,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
    ).at(0);
    expect(stored?.fulltext).toBe("Published judgment");
    expect(stored?.metadata).not.toHaveProperty("hudocTextState");
  } finally {
    fake.stop();
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

test("a matching HUDOC document absence resolves a due item without fetching it again", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  const absent = hudocListing("001-181821");
  const sourceDocumentId = absent.columns.itemid;
  await seedDecision({
    sourceId,
    caseNumber: "40160/12",
    sourceDocumentId,
    isListingOnly: true,
    stated: { hudoc: absent.columns, hudocTextState: "document-absent" },
  });
  await seedItem(sourceId, `document:${sourceDocumentId}`, {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: new Date(NOW.getTime() - 1),
    payload: absent,
  });
  const {
    heldRequiresDetail,
    heldWithoutDocument,
    storedListingRevisionKey,
    revisionOf,
  } = coeEchrAdapter.reconciliation;
  const outcome = await runUnit(sourceId, {
    ...hudocReviewWalk([absent]),
    heldRequiresDetail,
    heldWithoutDocument,
    storedListingRevisionKey,
    revisionOf,
  });
  expect(outcome).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(builds).toEqual([]);
  expect(
    await db
      .select({ id: caseLawReconciliationItems.identityKey })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
  ).toEqual([]);
});

test("a held row stating a recheck value is asked for again, and what its page adds is written beside it", async () => {
  // The competition authority attaches the court rulings on a decision's
  // appeal to the decision's own page, months or years later. A decision
  // whose appeal is pending says so on its row; the walk owes it again, and
  // the due-retry turn reads its page and writes the rulings the build
  // returns beside it.
  const watched = "0000000000000000000000000000000D";
  const settled = "0000000000000000000000000000000E";
  const ruling = `${watched}/Wyrok.pdf`;
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  await seedDecision({
    sourceId,
    caseNumber: watched,
    sourceDocumentId: watched,
    isListingOnly: false,
    stated: { appealWatch: "awaiting-ruling" },
  });
  await seedDecision({
    sourceId,
    caseNumber: settled,
    sourceDocumentId: settled,
    isListingOnly: false,
  });

  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async (options): Promise<ReconciliationSlicePage> => {
      listed.push(options);
      return await Promise.resolve({
        items: [watched, settled].map((sourceDocumentId) => ({
          identity: { type: "document", sourceDocumentId },
          payload: { unid: sourceDocumentId },
        })),
        totalPages: 1,
      });
    },
    buildDecision: async (payload) => {
      builds.push(payload);
      return await Promise.resolve({
        type: "built",
        decision: plainDecision(watched),
        companions: [plainDecision(ruling)],
      });
    },
    heldRequiresDetail: true,
    recheckHeld: { metadataKey: "appealWatch", values: ["awaiting-ruling"] },
  };
  expect(await runUnit(sourceId, reconciliation)).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      keyable: 2,
      heldBefore: 1,
      scheduled: 1,
      written: 0,
    },
  });
  expect(builds).toEqual([]);

  const outcome = await runUnit(sourceId, reconciliation);

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", written: 1 },
  });
  expect(builds).toEqual([{ unid: watched }]);
  const rows = await db
    .select({ sourceDocumentId: caseLawDecisions.sourceDocumentId })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  expect(new Set(rows.map((row) => row.sourceDocumentId))).toEqual(
    new Set([ruling, settled, watched]),
  );
});

test("a failed item build reports the SQLSTATE without logging any message text", async () => {
  // Two halves of one invariant. Parking stores the tag alone, so this log
  // line is the only record of why a listed decision could not be built, and
  // a tag reading "DrizzleQueryError" is nothing an operator can act on: the
  // SQLSTATE sits one `cause` hop down and has to be reported. But the
  // logger's sanitizer is a key denylist, so any message text this sink
  // emitted would reach telemetry verbatim, and a driver message quotes the
  // statement and can quote the row that failed. Fixed vocabulary only.
  const sourceId = await seedSource();

  // The walk owes the listed items; the due-retry turn builds and fails.
  await runUnit(sourceId, drivenFailureStub);
  await runUnit(sourceId, drivenFailureStub);

  // The recorded attributes are what the real logger emitted, sanitizer
  // included, so the message-text guard below covers the record that would
  // ship rather than the call arguments.
  const failure = logs
    .at("WARN")
    .map((record) => record.attributes)
    .find((attributes) => attributes?.["identityKey"] !== undefined);
  expect(failure?.["error.cause.pg_code"]).toBe("42703");
  // Over every value, not a named key: the guard has to hold for a field
  // added later, and the point is that no attribute carries message text.
  for (const value of Object.values(failure ?? {})) {
    expect(String(value)).not.toContain("Failed query");
    expect(String(value)).not.toContain("does not exist");
  }
});

test("a build that throws without a code reports the frame that threw", async () => {
  // `errorSystemFields` and `pgErrorFields` both key on fixed vocabulary a
  // throw has to carry — a driver code, an errno, a SQLSTATE. A helper that
  // raises a bare `TypeError` carries none of it, so the record reduced to
  // the tag alone and named no site: every such failure read identically
  // whichever helper raised it, across every adapter. The top stack frame is
  // `file:line:col`, which is code identity rather than row data, so it sits
  // inside the same policy as the codes and closes that gap.
  const sourceId = await seedSource();

  // The walk owes the listed items; the due-retry turn builds and throws.
  await runUnit(sourceId, bareThrowStub);
  await runUnit(sourceId, bareThrowStub);

  const failure = logs
    .at("WARN")
    .map((record) => record.attributes)
    .find((attributes) => attributes?.["identityKey"] !== undefined);
  expect(failure?.["error.type"]).toBe("TypeError");
  // The assertion that fails without the fix: the tag was always there, the
  // location never was.
  expect(failure?.["error.frame"]).toContain(
    "reconciliation-engine.db.test.ts",
  );
  // The frame is a location and nothing else — no function name, no captured
  // value — so it states where the code was, never what it held.
  expect(failure?.["error.frame"]).toMatch(/:\d+:\d+$/u);
  // The same guard the SQLSTATE test applies, over every value rather than a
  // named key: widening this sink must not widen it to message text.
  for (const value of Object.values(failure ?? {})) {
    expect(String(value)).not.toContain("undefined is not an object");
    expect(String(value)).not.toContain("row.shape");
  }
});

test("pipeline metadata classification follows the persisted source adapter", async () => {
  const sourceId = await seedSource();
  try {
    expect(
      (await readSourceContract(sourceId, scopedDb)).metadataUrlSchema,
    ).toBeUndefined();
    await db
      .update(caseLawSources)
      .set({ adapterKey: ADAPTER_KEYS.CZ_NS })
      .where(eq(caseLawSources.id, sourceId));
    expect(
      (await readSourceContract(sourceId, scopedDb)).metadataUrlSchema,
    ).toBeUndefined();
    await db
      .update(caseLawSources)
      .set({ adapterKey: ADAPTER_KEYS.PL_COURTS })
      .where(eq(caseLawSources.id, sourceId));
    expect(
      (await readSourceContract(sourceId, scopedDb)).metadataUrlSchema,
    ).toEqual(metadataUrlSchemaForAdapter(ADAPTER_KEYS.PL_COURTS));
  } finally {
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

test("metadata classification rejects a missing persisted source", async () => {
  const absentSourceId = createSafeId<"caseLawSource">();
  expect(
    await rejectionOf(readSourceContract(absentSourceId, scopedDb)),
  ).toHaveProperty("message", expect.stringContaining("is absent"));
});

test("reconciliation persists registered root and nested URLs without caller schema overrides", async () => {
  const fake = startFakeS3();
  const sourceId = await seedSource();
  const stated =
    "https://example.test/?first=&amp;amp;&second=&#x26;&third=%26";
  const sourceRaw = JSON.stringify({
    href: stated,
    division: { href: stated },
    invalid: "ftp://example.test/private",
  });
  try {
    await db
      .update(caseLawSources)
      .set({ adapterKey: ADAPTER_KEYS.PL_COURTS })
      .where(eq(caseLawSources.id, sourceId));
    await seedWalkableSlice(sourceId);
    const decision = plainTextIngestionResult(
      {
        caseNumber: "II K 123/26",
        sourceDocumentId: "registered-url-reconciliation",
        court: "Sąd Rejonowy",
        country: "POL",
        language: "pl",
        metadata: checkedDecisionMetadata(
          {
            href: toMetadataUrl(stated, "transport-json"),
            division: { href: toMetadataUrl(stated, "transport-json") },
            source: {
              judgmentUrl: toMetadataUrl(
                "ftp://example.test/private",
                "transport-json",
              ),
            },
          },
          PL_COURTS_METADATA_URL_SCHEMA,
        ),
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        rawHash: createSha256().update(sourceRaw).digest("hex"),
        sourceRaw,
        sourceRawContentType: "application/json",
        documentAst: EMPTY_AST,
      },
      PL_COURTS_METADATA_URL_SCHEMA,
    );
    const reconciliation: SourceReconciliation = {
      ...stubReconciliation,
      listSlicePage: async () =>
        await Promise.resolve({
          items: [
            {
              identity: {
                type: "document",
                sourceDocumentId: "registered-url-reconciliation",
              },
              payload: { href: stated },
            },
          ],
          totalPages: 1,
        }),
      buildDecision: async () =>
        await Promise.resolve({ type: "built", decision, companions: [] }),
    };
    expect(await runUnit(sourceId, reconciliation)).toMatchObject({
      type: "worked",
      summary: { scheduled: 1, written: 0 },
    });
    const outcome = await runUnit(sourceId, reconciliation);
    expect(outcome).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", written: 1 },
    });
    const row = (
      await db
        .select({
          metadata: caseLawDecisions.metadata,
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
        .limit(1)
    ).at(0);
    expect(row?.metadata).toMatchObject({
      href: stated,
      division: { href: stated },
      metadataUrlDiagnostics: {
        entries: [{ address: "source.judgmentUrl", reason: "unsafe-protocol" }],
        overflowCount: 0,
      },
    });
    expect(row?.sourceRawS3Key).toBeDefined();
    const rawObject = [...fake.objects.entries()]
      .find(
        ([key]) =>
          row?.sourceRawS3Key !== null &&
          row?.sourceRawS3Key !== undefined &&
          key.endsWith(`/${row.sourceRawS3Key}`),
      )
      ?.at(1);
    expect(rawObject).toBeDefined();
    expect({ value: rawObject }).toHaveProperty(
      "value.bytes",
      new TextEncoder().encode(sourceRaw),
    );
  } finally {
    fake.stop();
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  }
});

test("every park disposition is counted once", () => {
  const cases = {
    "lease-lost": { outcome: "lease-lost" },
    "revision-mismatch": { outcome: "revision-mismatch" },
    recorded: {
      outcome: "recorded",
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 1,
    },
  } satisfies Record<
    ParkReconciliationItemResult["outcome"],
    ParkReconciliationItemResult
  >;
  const counts = { deferred: 0, parked: 0, terminal: 0 };
  for (const result of Object.values(cases)) {
    countParkedItem(counts, result);
  }
  expect(counts).toEqual({ deferred: 2, parked: 1, terminal: 0 });
  countParkedItem(counts, {
    outcome: "recorded",
    status: RECONCILIATION_ITEM_STATUS.TERMINAL,
    attempts: 3,
  });
  expect(counts).toEqual({ deferred: 2, parked: 1, terminal: 1 });
});

test(
  "a listed identity is held or accounted for before the source goes idle",
  async () => {
    await assertProperty(
      "a listed identity is held or accounted for before the source goes idle",
      fc.property(
        fc.array(
          fc.constantFrom("held", "available", "unavailable", "refused"),
          {
            minLength: 2,
            maxLength: 8,
          },
        ),
        fc.array(fc.integer({ min: 1, max: 4 }), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.boolean(),
        fc.boolean(),
        async (generated, limits, paginated, expire) => {
          // The walk settles in its first turn, so `expire` now moves every
          // due-retry turn a day on rather than expiring a staged proof.
          const states = expire
            ? ["available", ...generated.slice(1), "available"]
            : generated;
          const sourceId = await seedSource();
          const items = states.map(
            (_, index) =>
              ({
                identity: {
                  type: "document",
                  sourceDocumentId: String(1001 + index),
                },
                payload: String(1001 + index),
              }) as const,
          );
          for (const [index, { payload: id }] of items.entries()) {
            const state = states[index];
            if (state === "held") {
              // db-await-in-loop: construct the initial held set before admitting the first turn
              await seedDecision({
                sourceId,
                sourceDocumentId: id,
                caseNumber: id,
                isListingOnly: false,
              });
            }
          }
          let reads = 0;
          const fetched: string[] = [];
          const reconciliation: SourceReconciliation = {
            ...stubReconciliation,
            firstSlice: day(0),
            sliceOf: () => day(0),
            tipWindowDays: 1,
            previousSlice: () => null,
            listSlicePage: async ({ page }) => {
              reads += 1;
              return {
                totalPages: paginated ? 2 : 1,
                items: paginated
                  ? items.filter((_, i) => i % 2 === page)
                  : items,
              };
            },
            buildDecision: async (payload) => {
              const index = items.findIndex((item) => item.payload === payload);
              if (index === -1 || typeof payload !== "string") {
                return panic("Unlisted identity");
              }
              fetched.push(payload);
              if (states[index] === "refused") {
                throw await publisherSourceRefusalError({
                  adapterKey: ADAPTER_KEYS.COE_ECHR,
                  message: "Publisher declined the document request",
                });
              }
              return states[index] === "available"
                ? { type: "built", decision: plainDecision(payload) }
                : { type: "detail-unavailable" };
            },
          };
          const expected = items
            .filter((_, index) => states[index] !== "held")
            .map(({ payload }) => payload);
          const refusals = states.filter((state) => state === "refused").length;
          // One walk turn, then at most one due-retry turn per missing item
          // and one per refusal that cut a turn short, then the idle turn.
          for (let turn = 0; turn <= items.length + refusals + 1; turn += 1) {
            const budget = turn === 0 ? 1 : (limits[turn % limits.length] ?? 1);
            const before = fetched.length;
            // db-await-in-loop: each turn observes only durable progress from the last lease
            const result = await runUnitWith({
              sourceId,
              reconciliation,
              now: () => (expire && turn > 0 ? addUtcDays(NOW, 1) : NOW),
              sliceIngestBudget: budget,
            });
            if (result.type === "idle") {
              break;
            }
            if (turn === 0) {
              // The walk owes every missing item and fetches none.
              expect(result).toMatchObject({
                type: "worked",
                summary: {
                  slice: day(0),
                  scheduled: expected.length,
                  written: 0,
                  parked: 0,
                  deferred: 0,
                },
              });
              expect(fetched).toEqual([]);
            } else {
              const asked = fetched.slice(before);
              const due = Math.min(budget, expected.length - before);
              // A refusal holds the source: the refused document is parked
              // and the rest of the turn deferred.
              const refused = asked.findIndex(
                (id) =>
                  states[items.findIndex((item) => item.payload === id)] ===
                  "refused",
              );
              expect(result).toMatchObject({
                type: "worked",
                summary: {
                  unit: "parked-retries",
                  deferred: refused === -1 ? 0 : due - refused - 1,
                },
              });
              expect(asked.length).toBe(refused === -1 ? due : refused + 1);
            }
            expect(turn).toBeLessThanOrEqual(expected.length + refusals);
            // db-await-in-loop: the stored hold passes before the next turn
            await db
              .update(caseLawSources)
              .set({
                config: sql`jsonb_set(${caseLawSources.config}, array[${PUBLISHER_REFUSAL_UNTIL}::text], '0')`,
              })
              .where(
                and(
                  eq(caseLawSources.id, sourceId),
                  sql`${caseLawSources.config} ->> ${PUBLISHER_REFUSAL_UNTIL}::text is not null`,
                ),
              );
          }
          expect(fetched.toSorted()).toEqual(expected);
          expect(reads).toBe(paginated ? 4 : 2);
          const held = await db
            .select({ id: caseLawDecisions.sourceDocumentId })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId));
          const tracked = await db
            .select({
              key: caseLawReconciliationItems.identityKey,
              reason: caseLawReconciliationItems.lastError,
            })
            .from(caseLawReconciliationItems)
            .where(eq(caseLawReconciliationItems.sourceId, sourceId));
          for (const [index, { payload: id }] of items.entries()) {
            const state = states[index];
            if (state === "unavailable" || state === "refused") {
              expect(tracked).toContainEqual({
                key: `document:${id}`,
                reason:
                  state === "unavailable"
                    ? "detail-unavailable"
                    : expect.any(String),
              });
            } else {
              expect(held).toContainEqual({ id });
            }
          }
        },
      ),
      { numRuns: 12 },
    );
  },
  propertyTestTimeout(60_000),
);

/**
 * A governor that lets a walk write one owed batch a turn and then holds it,
 * so a walk stages across turns; the due retries between run unheld.
 */
const oneWalkBatchPerTurn = () => {
  let admitted = 0;
  let retrying = false;
  const onPlan: NonNullable<RunUnitOptions["onPlan"]> = ({ candidate }) => {
    admitted = 0;
    retrying = candidate === RECONCILIATION_CANDIDATE.PARKED_RETRIES;
  };
  const admitOwedBatch: ReconciliationWorkUnitOptions["admitOwedBatch"] =
    async () => {
      admitted += 1;
      return await Promise.resolve(
        admitted > 1 && !retrying
          ? ({ type: "hold" } as const)
          : ({ type: "run", gapMs: 0 } as const),
      );
    };
  return { onPlan, admitOwedBatch };
};

test("both large tips and due retries get a turn, the staged tip finishing before the other lists", async () => {
  const sourceId = await seedSource();
  const sliceRetries: SliceRetrySchedule = new Map();
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    sliceOf: () => day(0),
    buildDecision: async () => ({ type: "unkeyable" }),
    listSlicePage: async (options) => {
      listed.push(options);
      // Two pages, so a walk that yields keeps its proof staged.
      return {
        totalPages: 2,
        items: Array.from({ length: 4 }, (_, index) => ({
          identity: {
            type: "document",
            sourceDocumentId: options.slice + index,
          },
          payload: { index },
        })),
      };
    },
  };
  await settleHistory(sourceId);
  const chosen: (string | undefined)[] = [];
  const blocked: (readonly string[])[] = [];
  // Each walk turn writes one batch of two owed rows and is then held, so a
  // walk of four items is staged across two turns.
  const governor = oneWalkBatchPerTurn();
  const run = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      sliceRetries,
      owedBatchLimits: { rows: 2, bytes: 1024 * 1024 },
      admitOwedBatch: governor.admitOwedBatch,
      onPlan: (plan) => {
        governor.onPlan(plan);
        chosen.push(plan.candidate);
        blocked.push(plan.blocked);
      },
    });
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { slice: day(0) },
  });
  expect(await activeWalk(sourceId)).toMatchObject({ slice: day(0) });
  const crawl = await acquireCaseLawSourceIngestionLease({
    scopedDb: createIngestionRoleScopedDb(db),
    sourceId,
  });
  if (crawl === null) {
    panic("Expected the crawl to acquire the source");
  }
  try {
    expect(await run()).toEqual({ type: "crawl-held" });
  } finally {
    await crawl.release();
  }
  await seedItem(sourceId, "document:812", {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: NOW,
  });
  // Work never tried goes first; parked retries read no listing, so they
  // take their turn beside the staged walk, and fetch the rows it owed so far.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  // The tip holding the walk writes the rest and settles while the other
  // waits; only then does the other list. Due retries take the turns between.
  const drains = [
    { type: "worked", summary: { slice: day(0) } },
    { type: "yielded", summary: { slice: day(-1) } },
    { type: "worked", summary: { unit: "parked-retries" } },
    { type: "worked", summary: { slice: day(-1) } },
    { type: "worked", summary: { unit: "parked-retries" } },
  ] as const;
  for (const expected of drains) {
    // db-await-in-loop: each turn plans from what the last one stored
    expect(await run()).toMatchObject(expected);
  }
  expect(await run()).toEqual({ type: "idle" });
  const tip = tipCandidateKey(day(0));
  const other = tipCandidateKey(day(-1));
  expect(chosen).toEqual([
    tip,
    RECONCILIATION_CANDIDATE.PARKED_RETRIES,
    tip,
    other,
    RECONCILIATION_CANDIDATE.PARKED_RETRIES,
    other,
    RECONCILIATION_CANDIDATE.PARKED_RETRIES,
    undefined,
  ]);
  // Held back while a walk was staged, and never after: the other tip while
  // day 0's walk was, and the failed-slice arm while either was. That arm
  // also reaches a tip whose listing is unfinished, as for any slice.
  const history = RECONCILIATION_CANDIDATE.HISTORY;
  expect(blocked).toEqual([
    [],
    [other, history],
    [other, history],
    [],
    [history],
    [history],
    [],
    [],
  ]);
  // A staged walk replays its pages: each tip is read once (two pages, two
  // passes).
  expect(listed.map(({ slice }) => slice)).toEqual([
    ...Array.from({ length: 4 }, () => day(0)),
    ...Array.from({ length: 4 }, () => day(-1)),
  ]);
  expect(
    (await itemStates(sourceId)).filter(
      ({ status }) => status === RECONCILIATION_ITEM_STATUS.OWED,
    ),
  ).toEqual([]);
  for (const slice of [day(0), day(-1)]) {
    // db-await-in-loop: a drain certifies coverage only once it finishes
    expect((await ledgerRow(sourceId, slice))?.walkError).toBeNull();
  }
});

test("of two unfinished tips, the one holding the staged walk finishes before the other lists", async () => {
  const sourceId = await seedSource();
  await settleHistory(sourceId);
  const sliceRetries: SliceRetrySchedule = new Map();
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    buildDecision: async () => ({ type: "unkeyable" }),
    // Two pages, so a walk that yields keeps its proof staged.
    listSlicePage: async ({ slice }) => ({
      totalPages: 2,
      items: Array.from({ length: 2 }, (_, index) => ({
        identity: { type: "document", sourceDocumentId: slice + index },
        payload: { index },
      })),
    }),
  };
  // One owed row per batch and one batch per walk turn: a walk of two items
  // is staged across two turns.
  const governor = oneWalkBatchPerTurn();
  const run = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      sliceRetries,
      owedBatchLimits: { rows: 1, bytes: 1024 * 1024 },
      admitOwedBatch: governor.admitOwedBatch,
      onPlan: governor.onPlan,
    });
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { slice: day(0) },
  });
  // The row owed so far is due, and its retry reads no listing.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: day(0) },
  });
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { slice: day(-1) },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: day(-1) },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(await run()).toEqual({ type: "idle" });
});

test("an expired proof is replaced by the changed listing without resting", async () => {
  let changed = false;
  const sourceId = await seedSource();
  const reconciliation = {
    ...stubReconciliation,
    firstSlice: day(0),
    listSlicePage: async (options: ReconciliationSlicePageOptions) => {
      const page = await stubReconciliation.listSlicePage(options);
      return changed
        ? {
            totalPages: 1,
            items: [
              {
                identity: {
                  type: "document" as const,
                  sourceDocumentId: "1234",
                },
                payload: "1234",
              },
            ],
          }
        : page;
    },
    sliceOf: () => day(0),
    previousSlice: () => null,
    buildDecision: async () => ({ type: "unkeyable" }) as const,
  };
  // Two pages, so the proof is staged; a governor hold before the first owed
  // batch leaves it staged.
  listing.totalPages = 2;
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      admitOwedBatch: async () =>
        await Promise.resolve({ type: "hold" } as const),
    }),
  ).toMatchObject({
    type: "yielded",
  });
  expect(listed).toHaveLength(4);
  expect(await activeWalk(sourceId)).toMatchObject({ slice: day(0) });
  changed = true;
  const later = () => addUtcDays(NOW, 1);
  expect(
    await runUnitWith({ sourceId, reconciliation, now: later }),
  ).toMatchObject({
    type: "worked",
    summary: { slice: day(0), deferred: 0, keyable: 1, scheduled: 1 },
  });
  // The changed listing is one page, read in both passes.
  expect(listed).toHaveLength(6);
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect((await ledgerRow(sourceId, day(0)))?.walkError).toBeNull();
  expect(
    await runUnitWith({ sourceId, reconciliation, now: later }),
  ).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 1, terminal: 1 },
  });
  expect(listed).toHaveLength(6);
});

const activeWalk = async (sourceId: SafeId<"caseLawSource">) =>
  (
    await db
      .select()
      .from(caseLawReconciliationWalks)
      .where(eq(caseLawReconciliationWalks.sourceId, sourceId))
      .limit(1)
  ).at(0);

/** What every walk write so far has recorded in the system audit, added up. */
const walkAuditTotals = async () => {
  const totals = { started: 0, staged: 0, held: 0, resumed: 0, removed: 0 };
  const runs = await db
    .select({ counts: systemAuditRuns.counts })
    .from(systemAuditRuns)
    .where(
      eq(systemAuditRuns.actor, "system:case-law-reconciliation-continuation"),
    );
  for (const { counts } of runs) {
    totals.started += counts["started"] ?? 0;
    totals.staged += counts["staged"] ?? 0;
    totals.held += counts["held"] ?? 0;
    totals.resumed += counts["resumed"] ?? 0;
    totals.removed += counts["removed"] ?? 0;
  }
  return totals;
};

/**
 * The selection rule of the release before the owed stamp, which reads the
 * check time alone: a tip is due without a check or with one older than the
 * staleness window.
 */
const dueUnderPreviousRule = (checkedAt: Date | null, now: Date) =>
  checkedAt === null ||
  checkedAt.getTime() < now.getTime() - RECONCILIATION_SLICE_STALE_MS;

test("an owed slice that was never read is due at once, under the previous selection rule too", async () => {
  const sourceId = await seedSource();
  // Read a moment ago, then left unfinished by a later turn.
  await seedSlice({
    sourceId,
    slice: day(0),
    reported: 3,
    collected: 1,
    checkedAt: NOW,
  });
  await recordSliceUnfinished(scopedDb, { sourceId, slices: [day(0)] });
  await recordSliceUnfinished(scopedDb, { sourceId, slices: [day(-1)] });
  await recordSlicesOwed(scopedDb, { sourceId, slices: [day(-3), day(-2)] });
  const rows = await db
    .select({
      slice: caseLawCoverageSlices.slice,
      checkedAt: caseLawCoverageSlices.checkedAt,
    })
    .from(caseLawCoverageSlices)
    .where(eq(caseLawCoverageSlices.sourceId, sourceId));
  expect(rows.map(({ slice }) => slice).toSorted()).toEqual([
    day(-3),
    day(-2),
    day(-1),
    day(0),
  ]);
  expect(
    rows.filter(({ checkedAt }) => !dueUnderPreviousRule(checkedAt, NOW)),
  ).toEqual([]);
});

/** Dates between the ledger and the tips: one more than one write holds. */
const LONG_GAP_DAYS = 401;

/** A source whose last turn ran `LONG_GAP_DAYS` before its tip window. */
const seedLongLedgerGap = async () => {
  const sourceId = await seedSource();
  const newest = day(-(TIP_WINDOW_DAYS + LONG_GAP_DAYS));
  await seedSlice({
    sourceId,
    slice: newest,
    reported: 0,
    collected: 0,
    checkedAt: NOW,
  });
  const clock = { at: NOW };
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    firstSlice: newest,
    nextSlice: (slice) => {
      const next = stepDay(slice, 1);
      return next > toUtcDateString(clock.at) ? null : next;
    },
    previousSlice: (slice) => {
      const previous = stepDay(slice, -1);
      return previous < newest ? null : previous;
    },
  };
  const run = async () =>
    await runUnitWith({ sourceId, now: () => clock.at, reconciliation });
  /** The dates with a ledger row, oldest first. */
  const recorded = async () =>
    (
      await db
        .select({ slice: caseLawCoverageSlices.slice })
        .from(caseLawCoverageSlices)
        .where(eq(caseLawCoverageSlices.sourceId, sourceId))
    )
      .map(({ slice }) => slice)
      .toSorted();
  /** `count` dates from the ledger's newest row on. */
  const datesFromNewest = (count: number) =>
    Array.from({ length: count }, (_, index) => stepDay(newest, index));
  /** The oldest tip leaves the window before the next turn runs. */
  const expectAllOwedNextDay = async () => {
    clock.at = addUtcDays(NOW, 1);
    expect(await run()).toMatchObject({ type: "worked" });
    expect(await recorded()).toEqual(
      datesFromNewest(LONG_GAP_DAYS + TIP_WINDOW_DAYS + 2),
    );
  };
  return {
    sourceId,
    clock,
    reconciliation,
    run,
    recorded,
    datesFromNewest,
    expectAllOwedNextDay,
  };
};

test("every date of a gap longer than one ledger write stays owed when the tip window moves before the next turn", async () => {
  const { run, expectAllOwedNextDay } = await seedLongLedgerGap();
  expect(await run()).toMatchObject({ type: "worked" });
  await expectAllOwedNextDay();
});

test("a turn cut short between two ledger writes leaves no date unrecorded below a recorded one", async () => {
  const { run, recorded, datesFromNewest, expectAllOwedNextDay } =
    await seedLongLedgerGap();
  // The second write fails: it carries the gap's last date and the tips.
  await db.execute(
    sql.raw(`
      CREATE FUNCTION refuse_owed_slice() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'refused'; END $$`),
  );
  try {
    await db.execute(
      sql.raw(`
        CREATE TRIGGER refuse_owed_slice BEFORE INSERT ON case_law_coverage_slices
        FOR EACH ROW WHEN (NEW.slice = '${day(-TIP_WINDOW_DAYS)}')
        EXECUTE FUNCTION refuse_owed_slice()`),
    );
    expect(await rejectionOf(run())).toMatchObject({
      cause: { message: "refused" },
    });
  } finally {
    await db.execute(sql.raw("DROP FUNCTION refuse_owed_slice CASCADE"));
  }
  expect(await recorded()).toEqual(datesFromNewest(LONG_GAP_DAYS));
  await expectAllOwedNextDay();
});

test("every turn stopped before it recorded the owed dates rests its source and records no failed tip above them", async () => {
  const {
    sourceId,
    clock,
    reconciliation,
    recorded,
    datesFromNewest,
    expectAllOwedNextDay,
  } = await seedLongLedgerGap();
  const sliceRetries: SliceRetrySchedule = new Map();
  const stoppedTurn = async () => {
    const asked = Promise.withResolvers<undefined>();
    const verdict = Promise.withResolvers<"hold">();
    const timers = new Map<() => void, number>();
    const turn = runReconciliationWorkUnit({
      publisherGate: getPublisherRequestGate(),
      adapterKey: "engine-fixture",
      sourceId,
      scopedDb,
      now: () => clock.at,
      fetchDelayMs: 0,
      sleep: async () => {},
      reparseStoredRaw: undefined,
      sliceRetries,
      reconciliation,
      // The turn has planned its slice and still waits for the governor.
      listingAdmission: {
        holding: () => false,
        holdStartedAt: () => null,
        expiryHolds: async () => await Promise.resolve({ holdStartedAt: null }),
        admit: async () => {
          asked.resolve(undefined);
          return await verdict.promise;
        },
      },
      waitForTurnTimer: async (delay, signal) => {
        await new Promise<void>((resolve) => {
          const wake = () => {
            timers.delete(wake);
            signal.removeEventListener("abort", wake);
            resolve();
          };
          timers.set(wake, clock.at.getTime() + delay);
          signal.addEventListener("abort", wake, { once: true });
        });
      },
    });
    await asked.promise;
    clock.at = new Date(clock.at.getTime() + 5 * 60_000);
    for (const [wake, due] of [...timers]) {
      if (due <= clock.at.getTime()) {
        wake();
      }
    }
    verdict.resolve("hold");
    return await turn;
  };
  for (const _attempt of [1, 2, 3]) {
    // Capture the tip date at attempt start so runs crossing UTC midnight stay valid.
    const expectedSlice = toUtcDateString(clock.at);
    expect(await stoppedTurn()).toMatchObject({
      type: "aborted",
      cause: {
        type: "phase-wedge",
        unit: "slice",
        slice: expectedSlice,
      },
      retrySource: true,
    });
    expect([...sliceRetries]).toEqual([]);
    expect(await recorded()).toEqual(datesFromNewest(1));
  }
  await expectAllOwedNextDay();
});

test("a unit that finds another candidate's walk staged after its plan asks the publisher for nothing", async () => {
  const sourceId = await seedSource();
  const walkId = createSafeId<"caseLawReconciliationWalk">();
  let staged: Promise<unknown> | undefined;
  const result = await runUnitWith({
    sourceId,
    onPlan: ({ candidate }) => {
      expect(candidate).toBe(tipCandidateKey(day(0)));
      // Another worker stages yesterday's walk between this plan and the
      // lease; queries run in issue order, so it lands before the lease.
      staged = db
        .insert(caseLawReconciliationWalks)
        .values({
          id: walkId,
          sourceId,
          reason: SLICE_WALK_REASON.TIP,
          slice: day(-1),
          readerRevision: "owed:engine-fixture",
          observedAt: NOW,
          expiresAt: addUtcDays(NOW, 1),
          // A walk stages only while it lists; nothing writes "applying".
          phase: "listing",
          pagesDone: 1,
          totalPages: 2,
          appliedThrough: 0,
        })
        .execute();
    },
  });
  await staged;
  expect(result).toEqual({ type: "idle" });
  expect(listed).toEqual([]);
  expect(builds).toEqual([]);
  expect(await activeWalk(sourceId)).toMatchObject({ id: walkId });
});

test("a short refusal during the due-retry turn holds the source until the publisher reopens", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const hold = 60_000;
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    publisherRefusalHoldMs: hold,
    buildDecision: async (payload) => {
      builds.push(payload);
      if (builds.length === 2) {
        throw await publisherSourceRefusalError({
          adapterKey: ADAPTER_KEYS.COE_ECHR,
          message: "Request held",
          retryAfter: "60",
        });
      }
      return { type: "unkeyable" };
    },
  };
  const runAt = async (at: Date) =>
    await runUnitAt(at, { sourceId, reconciliation });
  // The walk owes both and settles; it asks for no document.
  expect(await runAt(NOW)).toMatchObject({
    type: "worked",
    summary: { slice: day(0), scheduled: 2, deferred: 0 },
  });
  expect(builds).toEqual([]);
  expect(await activeWalk(sourceId)).toBeUndefined();
  // The first owed item resolves; the second is refused, which holds the
  // source and parks the refused item on the retry schedule, counted once.
  expect(await runAt(NOW)).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", terminal: 1, parked: 1, deferred: 0 },
  });
  expect(await runAt(NOW)).toEqual({ type: "idle" });
  // The refused document waits on its own retry, not on the reopened
  // publisher, and the settled tip owes no listing.
  expect(await runAt(new Date(NOW.getTime() + hold + 1))).toEqual({
    type: "idle",
  });
  expect(builds).toEqual([LISTING_ITEMS[0], LISTING_ITEMS[1]]);
  expect(listed).toHaveLength(2);
  expect(
    await db
      .select({
        status: caseLawReconciliationItems.status,
        lastError: caseLawReconciliationItems.lastError,
      })
      .from(caseLawReconciliationItems)
      .where(
        and(
          eq(caseLawReconciliationItems.sourceId, sourceId),
          eq(
            caseLawReconciliationItems.identityKey,
            `document:${LISTING_ITEMS[1].odkaz.split("/").at(-1) ?? panic("Expected a document id")}`,
          ),
        ),
      ),
  ).toEqual([
    {
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      lastError: "publisher-refusal",
    },
  ]);
});

test("a final park keeps the request day open after a backlog write", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    wholeSource: {
      slice: OWED_SLICE,
      ingestBudget: 1,
      dailyDocumentRequests: 10,
      documentRequestsOf: () => 1,
    },
    // The due-retry turn reads each payload back from its stored row, so the
    // item is matched by value, not by reference.
    buildDecision: async (payload) =>
      Bun.deepEquals(payload, LISTING_ITEMS[0])
        ? {
            type: "built",
            decision: plainDecision(
              LISTING_ITEMS[0].odkaz.split("/").at(-1) ??
                panic("Missing identity"),
            ),
          }
        : { type: "detail-unavailable" },
  };
  // The backlog walk owes both items and leaves the request day untouched.
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, scheduled: 2, written: 0, parked: 0 },
  });
  expect(await wholeSourceSpend(sourceId, OWED_SLICE)).toEqual({
    day: null,
    requests: null,
  });
  // The due-retry turn writes one and parks the last; the park does not
  // close the day (closing would raise the spend to the ceiling of 10).
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", written: 1, parked: 1 },
  });
  expect(await wholeSourceSpend(sourceId, OWED_SLICE)).toEqual({
    day: toUtcDateString(NOW),
    requests: 2,
  });
  // Coverage is what the walk found held; the later write does not restamp it.
  expect(await ledgerRow(sourceId, OWED_SLICE)).toMatchObject({ collected: 0 });
});

test("a revision conflict at refresh rejects the walk and gives the slot back", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  // Two pages, so the walk is staged before its settlement.
  listing.totalPages = 2;
  const sliceRetries: SliceRetrySchedule = new Map();
  const run = async () => await runUnitWith({ sourceId, sliceRetries });
  const message = "listing revision changed during refresh";
  const refresh = spyOn(
    reconciliationStore,
    "refreshTrackedReconciliationItems",
  ).mockResolvedValue({
    outcome: "revision-conflict",
    error: new ConcurrentModificationError({ message }),
  });
  const begin = spyOn(walkStore, "beginReconciliationWalk");
  expect(await rejectionOf(run())).toMatchObject({ message });
  expect(begin).toHaveBeenCalledTimes(1);
  // The walk ends in the turn that failed; it never holds the slot until
  // its expiry.
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(await ledgerRow(sourceId, day(0))).toMatchObject({
    walkError: expect.stringContaining(message),
  });
  expect(listed).toHaveLength(4);
  refresh.mockRestore();
  begin.mockRestore();
  // A rejected turn still counts as an attempt: work owed since then, never
  // tried, goes next; the failed tip then rests.
  await seedItem(sourceId, "document:812", {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: NOW,
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(await run()).toEqual({ type: "idle" });
  expect(listed).toHaveLength(4);
});

test("a superseded observation retires its pages without stamping coverage", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  // Two pages, so a walk held before its first owed batch stays staged.
  listing.totalPages = 2;
  expect(
    await runUnitWith({
      sourceId,
      admitOwedBatch: async () =>
        await Promise.resolve({ type: "hold" } as const),
    }),
  ).toMatchObject({
    type: "yielded",
  });
  expect(await activeWalk(sourceId)).toMatchObject({ slice: day(0) });
  spyOn(
    reconciliationStore,
    "refreshTrackedReconciliationItems",
  ).mockResolvedValueOnce({
    outcome: "superseded",
  });
  expect(await runUnitWith({ sourceId })).toMatchObject({
    summary: { deferred: 2 },
  });
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(await ledgerRow(sourceId, day(0))).toEqual(UNFINISHED_LEDGER_ROW);
  expect(await runUnitWith({ sourceId })).toMatchObject({
    type: "worked",
    summary: { deferred: 0 },
  });
  // Two pages in two passes for the first walk, and again for the walk that
  // replaced the retired pages.
  expect(listed).toHaveLength(8);
});

test("publication due retries stop at the turn's deadline and resume without another listing", async () => {
  const sourceId = await seedSource();
  // One document spends the due-retry turn's whole work window.
  const clock = publisherPacedClock(RECONCILIATION_INGEST_BUDGET_MS + 1);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    buildDecision: async (payload) => {
      builds.push(payload);
      clock.age();
      return { type: "unkeyable" };
    },
  };
  const run = async () =>
    await runUnitWith({
      sourceId,
      adapterKey: ADAPTER_KEYS.CZ_US,
      reconciliation,
      now: clock.now,
    });
  // The walk owes both and spends no clock on documents.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { scheduled: 2, deferred: 0 },
  });
  expect(builds).toEqual([]);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", terminal: 1, deferred: 1 },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", deferred: 0 },
  });
  expect(listed).toHaveLength(2);
  expect(builds).toEqual(LISTING_ITEMS);
});

// The revisions earlier importers wrote and compare with: the bare adapter
// key, and the one that applied items inside the walk.
test.each([
  { earlierRevision: "engine-fixture", held: false },
  { earlierRevision: "drain:engine-fixture", held: false },
  { earlierRevision: "drain:engine-fixture", held: true },
])(
  "a walk of reader $earlierRevision (held: $held) is discarded, and that reader would discard this one's",
  async ({ earlierRevision, held }) => {
    const sourceId = await seedSource();
    // Two pages, so a walk held before its first owed batch stays staged.
    listing.totalPages = 2;
    expect(
      await runUnitWith({
        sourceId,
        admitOwedBatch: async () =>
          await Promise.resolve({ type: "hold" } as const),
      }),
    ).toMatchObject({
      type: "yielded",
    });
    const walk = await activeWalk(sourceId);
    if (walk === undefined) {
      panic("Expected an unfinished walk");
    }
    expect(walk.readerRevision).not.toBe(earlierRevision);
    await db
      .update(caseLawReconciliationWalks)
      .set({
        readerRevision: earlierRevision,
        heldAt: held ? walk.observedAt : null,
      })
      .where(eq(caseLawReconciliationWalks.id, walk.id));
    // The fenced walk is not replayed: a fresh listing owes both items.
    expect(await runUnitWith({ sourceId })).toMatchObject({
      type: "worked",
      summary: { scheduled: 2, parked: 0 },
    });
    expect(
      logs.records.some(
        ({ message, attributes }) =>
          message === "case_law.reconciliation.continuation_discarded" &&
          attributes?.["sourceId"] === sourceId &&
          attributes["reason"] === "reader-changed",
      ),
    ).toBe(true);
    expect(listed).toHaveLength(8);
    expect(builds).toEqual([]);
    expect(await activeWalk(sourceId)).toBeUndefined();
    expect(await runUnitWith({ sourceId })).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", parked: 2 },
    });
    expect(builds).toEqual(LISTING_ITEMS);
  },
);

test("a single page that fits the turn never stages a walk", async () => {
  const sourceId = await seedSource();
  const begin = spyOn(walkStore, "beginReconciliationWalk");
  expect(await runUnitWith({ sourceId })).toMatchObject({
    type: "worked",
    summary: { deferred: 0 },
  });
  expect(begin).not.toHaveBeenCalled();
});

/** Fixture document ids of a wide listing; no other fixture uses this range. */
const WIDE_LISTING_BASE = 60_000;

/**
 * A publisher listing `count` documents for `slice` over `pages` pages and
 * nothing for any other slice. `onPage` runs before each page of `slice`.
 */
const wideListing =
  (
    slice: string,
    count: number,
    pages: number,
    onPage: () => void = () => undefined,
  ): SourceReconciliation["listSlicePage"] =>
  async (options) => {
    listed.push(options);
    if (options.slice !== slice) {
      return await Promise.resolve({ items: [], totalPages: 1 });
    }
    onPage();
    return await Promise.resolve({
      totalPages: pages,
      items: Array.from({ length: count }, (_, i) =>
        String(WIDE_LISTING_BASE + i),
      )
        .filter((_, i) => i % pages === options.page)
        .map((id) => ({
          identity: { type: "document" as const, sourceDocumentId: id },
          payload: id,
        })),
    });
  };

const itemStates = async (sourceId: SafeId<"caseLawSource">) =>
  await db
    .select({
      status: caseLawReconciliationItems.status,
      attempts: caseLawReconciliationItems.attempts,
      lastError: caseLawReconciliationItems.lastError,
      nextAttemptAt: caseLawReconciliationItems.nextAttemptAt,
    })
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));

test("a proven listing owes what nothing holds in the transaction that settles it, and the walk ends in that turn", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 300, 3),
  };
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: {
      slice: day(0),
      keyable: 300,
      scheduled: 300,
      written: 0,
      deferred: 0,
    },
  });
  // The walk reads both passes and fetches nothing.
  expect(listed).toHaveLength(6);
  expect(builds).toEqual([]);
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(await ledgerRow(sourceId, day(0))).toEqual({
    reported: 300,
    collected: 0,
    walkError: null,
  });
  const owed = await itemStates(sourceId);
  expect(owed).toHaveLength(300);
  expect(
    owed.filter(
      (row) =>
        row.status !== RECONCILIATION_ITEM_STATUS.OWED ||
        row.attempts !== 0 ||
        row.lastError !== null ||
        row.nextAttemptAt?.getTime() !== NOW.getTime(),
    ),
  ).toEqual([]);

  // Fetching them is the due-retry turn's, a budget at a time; a first
  // failure parks an item with its first attempt spent.
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 50 },
  });
  expect(builds).toHaveLength(50);
  const after = await itemStates(sourceId);
  expect(
    after.filter(({ status }) => status === RECONCILIATION_ITEM_STATUS.OWED),
  ).toHaveLength(250);
  expect(
    after.filter(
      ({ status, attempts, lastError }) =>
        status === RECONCILIATION_ITEM_STATUS.PARKED &&
        attempts === 1 &&
        lastError === "detail-unavailable",
    ),
  ).toHaveLength(50);
  // Owed items wait on their first attempt, not on another listing.
  expect(listed).toHaveLength(6);
});

/** Identity keys of a source's item rows, with how often each occurs. */
const owedKeyCounts = async (sourceId: SafeId<"caseLawSource">) => {
  const rows = await db
    .select({
      identityKey: caseLawReconciliationItems.identityKey,
      status: caseLawReconciliationItems.status,
      attempts: caseLawReconciliationItems.attempts,
    })
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));
  return {
    keys: new Set(rows.map(({ identityKey }) => identityKey)),
    rows,
  };
};

test(
  "owed rows survive a crash between any two batches and at the settlement: nothing twice, nothing lost",
  async () => {
    await assertProperty(
      "owed rows survive a crash between any two batches and at the settlement: nothing twice, nothing lost",
      fc.property(
        fc.integer({ min: 1, max: 40 }),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 12 }),
        // Each payload is a seven-byte JSON string: the byte bound closes
        // batches of one to fourteen items before the row bound does.
        fc.integer({ min: 7, max: 100 }),
        fc.nat(),
        async (count, pages, rows, bytes, crashSeed) => {
          const sourceId = await seedSource();
          await settleAllButNewestTip(sourceId);
          listed.length = 0;
          builds.length = 0;
          const reconciliation: SourceReconciliation = {
            ...stubReconciliation,
            listSlicePage: wideListing(day(0), count, pages),
          };
          const owedBatchLimits = { rows, bytes };
          const perBatch = Math.min(rows, Math.floor(bytes / 7));
          const batches = Math.ceil(count / perBatch);
          // Batch 1..batches, or batches + 1 for the settlement read.
          const crashAt = (crashSeed % (batches + 1)) + 1;
          const controller = new AbortController();
          const crash = () => {
            // A process that dies takes its turn with it: nothing after this
            // point runs, and the staged walk stays for the next turn.
            controller.abort();
            throw new Error("process ended");
          };
          let batch = 0;
          const write = reconciliationStore.recordOwedReconciliationItems;
          const writeSpy = spyOn(
            reconciliationStore,
            "recordOwedReconciliationItems",
          ).mockImplementation(async (tx, input) => {
            batch += 1;
            if (batch === crashAt) {
              return crash();
            }
            return await write(tx, input);
          });
          const settle = reconciliationStore.hasUntrackedListedItem;
          const settleSpy = spyOn(
            reconciliationStore,
            "hasUntrackedListedItem",
          ).mockImplementation(async (tx, input) => {
            if (crashAt === batches + 1) {
              return crash();
            }
            return await settle(tx, input);
          });
          const crashed = await runUnitWith({
            sourceId,
            reconciliation,
            owedBatchLimits,
            signal: controller.signal,
          });
          expect(crashed).toMatchObject({ type: "aborted" });
          writeSpy.mockRestore();
          settleSpy.mockRestore();
          const before = await owedKeyCounts(sourceId);
          // Every committed batch stayed; the crashed one left nothing.
          expect(before.rows).toHaveLength(
            Math.min(count, (crashAt - 1) * perBatch),
          );
          const listedBefore = listed.length;

          // The rows already written are due at once, so their due-retry turn
          // may come before the walk's next turn: it reads no listing.
          let settledAt: number | undefined;
          for (let turn = 1; settledAt === undefined && turn <= 3; turn += 1) {
            // db-await-in-loop: one engine turn at a time
            const outcome = await runUnitWith({
              sourceId,
              reconciliation,
              owedBatchLimits,
            });
            if (outcome.type === "worked" && outcome.summary.slice === day(0)) {
              settledAt = turn;
            }
          }
          // One due-retry turn at most comes between: its budget covers every
          // row this property writes.
          expect(settledAt).toBeLessThanOrEqual(2);
          const after = await owedKeyCounts(sourceId);
          // Nothing lost: one row per listed item. Nothing twice: no item
          // was written or fetched more than once.
          expect(after.rows).toHaveLength(count);
          expect(after.keys.size).toBe(count);
          expect(after.rows.filter(({ attempts }) => attempts > 1)).toEqual([]);
          expect(new Set(builds).size).toBe(builds.length);
          expect(
            after.rows.filter(
              ({ status, attempts }) =>
                (status === RECONCILIATION_ITEM_STATUS.OWED) !==
                (attempts === 0),
            ),
          ).toEqual([]);
          expect(await activeWalk(sourceId)).toBeUndefined();
          expect(await ledgerRow(sourceId, day(0))).toEqual({
            reported: count,
            collected: 0,
            walkError: null,
          });
          // A staged listing resumes from its pages; a single page that
          // never staged is read once more.
          expect(listed.length - listedBefore).toBe(pages > 1 ? 0 : 2);
        },
      ),
      { numRuns: 16 },
    );
  },
  propertyTestTimeout(120_000),
);

test("a turn whose time runs out while it waits for the first batch's verdict writes nothing", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  let at = NOW;
  expect(
    await runUnitWith({
      sourceId,
      reconciliation: {
        ...stubReconciliation,
        listSlicePage: wideListing(day(0), 30, 3),
      },
      now: () => at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: async () => {
        at = new Date(NOW.getTime() + RECONCILIATION_INGEST_BUDGET_MS);
        return await Promise.resolve({ type: "run", gapMs: 0 } as const);
      },
    }),
  ).toMatchObject({ type: "yielded" });
  expect(await itemStates(sourceId)).toEqual([]);
  expect(await activeWalk(sourceId)).toBeDefined();
});

test("a governor hold ends the turn's owed writing and the next turn writes only the rest", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  const gaps: number[] = [];
  let admitted = 0;
  const holdAfterTwo: ReconciliationWorkUnitOptions["admitOwedBatch"] =
    async () => {
      admitted += 1;
      return await Promise.resolve(
        admitted > 2
          ? ({ type: "hold" } as const)
          : ({ type: "run", gapMs: 250 } as const),
      );
    };
  const sleep = async (ms: number) => {
    gaps.push(ms);
    await Promise.resolve();
  };
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      sleep,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: holdAfterTwo,
    }),
  ).toMatchObject({ type: "yielded" });
  expect(await itemStates(sourceId)).toHaveLength(20);
  // The pause sits between batches, not before the first.
  expect(gaps.filter((ms) => ms === 250)).toEqual([250]);
  expect(await activeWalk(sourceId)).toBeDefined();
  const listedBefore = listed.length;

  // The written rows are due at once and their turn reads no listing, so it
  // may come before the staged walk's next turn.
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      owedBatchLimits: { rows: 10, bytes: 1024 },
    }),
  ).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 20 },
  });
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      owedBatchLimits: { rows: 10, bytes: 1024 },
    }),
  ).toMatchObject({ type: "worked", summary: { slice: day(0) } });
  // The resumed walk wrote only the ten rows still missing.
  expect(await itemStates(sourceId)).toHaveLength(30);
  expect(
    (await itemStates(sourceId)).filter(
      ({ status }) => status === RECONCILIATION_ITEM_STATUS.OWED,
    ),
  ).toHaveLength(10);
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(listed.length).toBe(listedBefore);
});

test("the settlement refuses while a listed item has no row, and the next turn writes it", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 6, 2),
  };
  // Every batch commits; one row goes away (as if fetched and resolved) in
  // the settlement's transaction, just before its read.
  const read = reconciliationStore.hasUntrackedListedItem;
  spyOn(reconciliationStore, "hasUntrackedListedItem").mockImplementation(
    async (tx, input) => {
      await tx.execute(sql`
        DELETE FROM case_law_reconciliation_items
        WHERE source_id = ${sourceId}
          AND identity_key = ${`document:${String(WIDE_LISTING_BASE)}`}
      `);
      return await read(tx, input);
    },
  );
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "yielded",
  });
  expect(await activeWalk(sourceId)).toBeDefined();
  expect(await itemStates(sourceId)).toHaveLength(5);
  mock.restore();

  // The five written rows take their due-retry turn first; the staged walk's
  // next turn then writes the missing row and settles.
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 5 },
  });
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { slice: day(0) },
  });
  expect(await itemStates(sourceId)).toHaveLength(6);
  expect(await activeWalk(sourceId)).toBeUndefined();
});

test.each([
  ["short", SLICE_WALK_REASON.SHORT],
  ["failed", SLICE_WALK_REASON.RETRY],
] as const)(
  "sk-courts: a tip four weeks old that settled %s is walked again after one day, not after its monthly cadence",
  async (outcome, reason) => {
    const skCourts =
      listAdapters().find(({ key }) => key === ADAPTER_KEYS.SK_COURTS)
        ?.reconciliation ?? panic("Expected the sk-courts adapter");
    expect(skCourts.tipCadence).toBe("tiered");
    const { tipWindowDays } = skCourts;
    const firstSlice = day(-(tipWindowDays + 3));
    const reconciliation: SourceReconciliation = {
      ...stubReconciliation,
      firstSlice,
      previousSlice: (slice) => {
        const previous = stepDay(slice, -1);
        return previous < firstSlice ? null : previous;
      },
      tipWindowDays,
      tipCadence: skCourts.tipCadence,
    };
    const target = day(-30);
    const sourceId = await seedSource();
    // Every other slice was listed today and settled, so only the target is
    // owed; it was checked two days ago, inside its monthly cadence.
    const slices: string[] = [];
    for (let slice: string | null = day(0); slice !== null;) {
      slices.push(slice);
      slice = reconciliation.previousSlice(slice);
    }
    const targetRow =
      outcome === "short"
        ? { reported: 5, collected: 0, checkedAt: addUtcDays(NOW, -2) }
        : { walkError: "previous-attempt", checkedAt: addUtcDays(NOW, -2) };
    await db.insert(caseLawCoverageSlices).values(
      slices.map((slice) => ({
        id: createSafeId<"caseLawCoverageSlice">(),
        sourceId,
        slice,
        ...(slice === target
          ? targetRow
          : { reported: 0, collected: 0, checkedAt: NOW }),
      })),
    );
    expect(
      await runUnitWith({ sourceId, reconciliation, now: () => NOW }),
    ).toMatchObject({ summary: { slice: target, reason } });
  },
);

/**
 * A governor whose verdict is healthy for the first `healthyReads` reads and
 * stopped after, on the test's own clock: the real hold backoff and memory.
 */
const busyAfter = (healthyReads: number, clock: () => number) => {
  const state = { reads: 0, healthyReads };
  const governor = createReconciliationLoadGovernor({
    readVerdict: async () => {
      state.reads += 1;
      return await Promise.resolve({
        kind: state.reads > state.healthyReads ? "stop" : "normal",
        signals: [],
      } as const);
    },
    config: defaultConfig,
    clock,
  });
  return { ...governor, state };
};

/** The runner's expiry sweep, with the governor asked first. */
const sweepWith = async (governor: ReturnType<typeof busyAfter>, at: Date) =>
  await expireReconciliationContinuations(
    createIngestionRoleScopedDb(db),
    at,
    governor.listingAdmission,
  );

/**
 * A tip walk staged before it wrote anything: the governor admits the walk
 * and holds its first owed batch, so no owed row is due beside it.
 */
const stageHeldTipWalk = async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  const clock = { at: NOW };
  const governor = busyAfter(1, () => clock.at.getTime());
  const runWith = async (
    owner: ReturnType<typeof busyAfter>,
    admitOwedBatch: ReconciliationWorkUnitOptions["admitOwedBatch"] = owner.admitOwedBatch,
  ) =>
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => clock.at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch,
      listingAdmission: owner.listingAdmission,
    });
  expect(await runWith(governor)).toMatchObject({ type: "yielded" });
  expect(await itemStates(sourceId)).toEqual([]);
  const staged = (await activeWalk(sourceId)) ?? panic("Expected a walk");
  expect(staged.expiresAt.getTime()).toBe(
    staged.observedAt.getTime() + RECONCILIATION_SLICE_STALE_MS,
  );
  // The hold began at the held batch, while the walk was alive.
  expect(staged.heldAt?.getTime()).toBe(NOW.getTime());
  return { sourceId, clock, governor, runWith, staged };
};

/** The staged walk resumes and settles all thirty rows with no new listing. */
const expectResumedWithoutListing = async ({
  sourceId,
  runWith,
  governor,
  listedBefore,
}: {
  sourceId: SafeId<"caseLawSource">;
  runWith: Awaited<ReturnType<typeof stageHeldTipWalk>>["runWith"];
  governor: ReturnType<typeof busyAfter>;
  listedBefore: number;
}) => {
  expect(await runWith(governor)).toMatchObject({
    type: "worked",
    summary: { slice: day(0) },
  });
  expect(await itemStates(sourceId)).toHaveLength(30);
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(listed.length).toBe(listedBefore);
};

const walkExpiry = async (sourceId: SafeId<"caseLawSource">) =>
  (await activeWalk(sourceId))?.expiresAt.getTime();

test("a governor hold costs no page read, row lock or listing request over 100 held rotations", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  let at = NOW;
  // One verdict admits the walk, two its first two batches; then the
  // database is busy and the third batch is held.
  const governor = busyAfter(3, () => at.getTime());
  const run = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: governor.admitOwedBatch,
      listingAdmission: governor.listingAdmission,
    });
  expect(await run()).toMatchObject({ type: "yielded" });
  expect(await itemStates(sourceId)).toHaveLength(20);
  const staged = await activeWalk(sourceId);
  expect(staged).toBeDefined();
  const listedBefore = listed.length;
  const readsBefore = governor.state.reads;
  const pageReads = spyOn(walkStore, "readReconciliationWalkPage");
  const rowLocks = spyOn(
    reconciliationStore,
    "refreshTrackedReconciliationItems",
  );
  const units: string[] = [];
  for (let rotation = 0; rotation < 100; rotation += 1) {
    at = new Date(at.getTime() + 33_000);
    // db-await-in-loop: one held rotation of the source after another
    const outcome = await run();
    units.push(
      outcome.type === "worked" || outcome.type === "yielded"
        ? outcome.summary.unit
        : outcome.type,
    );
  }
  expect(listed.length).toBe(listedBefore);
  expect(pageReads).not.toHaveBeenCalled();
  expect(rowLocks).not.toHaveBeenCalled();
  // The twenty written rows are due, but a hold stops their retry too.
  expect(units).toEqual(Array.from({ length: 100 }, () => "idle"));
  expect(
    (await itemStates(sourceId)).filter(
      ({ status, attempts }) =>
        status !== RECONCILIATION_ITEM_STATUS.OWED || attempts !== 0,
    ),
  ).toEqual([]);
  // Held answers come from memory: the verdict is read again only when a
  // hold ends, and each hold in a row is longer (30 s doubling to 30 min),
  // so 55 minutes of rotations end at most six holds.
  expect(governor.state.reads - readsBefore).toBeLessThanOrEqual(6);
  // The walk outlives this hold by far, so the hold writes no expiry either.
  expect(await walkExpiry(sourceId)).toBe(staged?.expiresAt.getTime());
  mock.restore();

  // The database recovers: the twenty owed rows, never tried, go first; then
  // the walk resumes from its staged pages, writes the ten rows still missing
  // and settles.
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  at = new Date(at.getTime() + defaultConfig.holdBackoffCapMs);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 20, deferred: 0 },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: day(0) },
  });
  expect(await itemStates(sourceId)).toHaveLength(30);
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(listed.length).toBe(listedBefore);
});

test("under a governor hold nothing is planned, listed or retried, and the first turn after it runs the due retries", async () => {
  const sourceId = await seedSource();
  // Listing work is owed: no tip was read, and one slice is short.
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 5,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
  });
  await seedItem(sourceId, "document:8101", {
    status: RECONCILIATION_ITEM_STATUS.OWED,
    attempts: 0,
    nextAttemptAt: addUtcDays(NOW, -1),
  });
  await seedItem(sourceId, "document:8102", {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: NOW,
  });
  const statements: string[] = [];
  const observed = drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
    logger: {
      logQuery: (query) => {
        statements.push(query);
      },
    },
  });
  const scope: ScopedDb = async (callback) =>
    await transactionScopedDb(observed)(callback);
  const ledgerReads = () =>
    statements
      .splice(0)
      .filter((query) => query.includes('"case_law_coverage_slices"'));
  const readsPerPlan: number[] = [];
  let at = NOW;
  const governor = busyAfter(0, () => at.getTime());
  const run = async () =>
    await runUnitWith({
      sourceId,
      scope,
      now: () => at,
      onPlan: () => {
        readsPerPlan.push(ledgerReads().length);
      },
      admitOwedBatch: governor.admitOwedBatch,
      listingAdmission: governor.listingAdmission,
    });
  expect(await governor.listingAdmission.admit()).toBe("hold");
  const before = await itemStates(sourceId);
  for (let turn = 0; turn < 3; turn += 1) {
    // Within the hold's first backoff.
    at = new Date(at.getTime() + 5000);
    // db-await-in-loop: one held turn of the source after another
    expect(await run()).toEqual({ type: "idle" });
  }
  expect(readsPerPlan).toEqual([]);
  expect(ledgerReads()).toEqual([]);
  expect(listed).toEqual([]);
  expect(builds).toEqual([]);
  // Neither row lost an attempt or moved its due time.
  expect(await itemStates(sourceId)).toEqual(before);
  // The first turn after the hold plans with the five ledger reads and
  // retries both rows.
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  at = new Date(at.getTime() + defaultConfig.holdBackoffCapMs);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 2, parked: 2, deferred: 0 },
  });
  expect(readsPerPlan).toEqual([5]);
  expect(builds).toHaveLength(2);
});

test("a hold that begins during a due-retry turn leaves the remaining rows untried, the parked one too, and the first turn after it runs them", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await settleHistory(sourceId);
  for (const [index, id] of ["8201", "8202", "8203"].entries()) {
    // db-await-in-loop: three owed rows, due in this order
    await seedItem(sourceId, `document:${id}`, {
      status: RECONCILIATION_ITEM_STATUS.OWED,
      attempts: 0,
      nextAttemptAt: new Date(NOW.getTime() - 10_000 + index),
      payload: id,
    });
  }
  await seedItem(sourceId, "document:8204", {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: NOW,
    payload: "8204",
  });
  const asked: (number | null)[] = [];
  const gaps: number[] = [];
  let at = NOW;
  // One verdict admits the turn and one each of two rows; the next holds.
  const governor = busyAfter(3, () => at.getTime());
  const run = async () =>
    await runUnitWith({
      sourceId,
      now: () => at,
      sleep: async (ms) => {
        gaps.push(ms);
        await Promise.resolve();
      },
      admitOwedBatch: async (input) => {
        asked.push(input.lastBatchMs);
        return await governor.admitOwedBatch(input);
      },
      listingAdmission: governor.listingAdmission,
    });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 4, parked: 2, deferred: 2 },
  });
  expect(builds).toEqual(["8201", "8202"]);
  // Asked before each row, with the governor's gap between two and none
  // before the first.
  expect(asked).toEqual([null, expect.any(Number), expect.any(Number)]);
  expect(gaps.filter((ms) => ms >= defaultConfig.minSleepMs)).toHaveLength(1);
  const untried = async () =>
    (await itemStates(sourceId))
      .filter(
        ({ nextAttemptAt }) =>
          nextAttemptAt !== null && nextAttemptAt.getTime() <= NOW.getTime(),
      )
      .map(({ status, attempts }) => ({ status, attempts }))
      .toSorted((left, right) => left.attempts - right.attempts);
  const waiting = [
    { status: RECONCILIATION_ITEM_STATUS.OWED, attempts: 0 },
    { status: RECONCILIATION_ITEM_STATUS.PARKED, attempts: 1 },
  ];
  expect(await untried()).toEqual(waiting);
  at = new Date(at.getTime() + 5000);
  expect(await run()).toEqual({ type: "idle" });
  expect(await untried()).toEqual(waiting);
  expect(builds).toHaveLength(2);
  // Both were due all along, so the first turn after the hold takes them.
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  at = new Date(at.getTime() + 2 * defaultConfig.holdBackoffMs);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 2, parked: 2, deferred: 0 },
  });
  expect(builds).toEqual(["8201", "8202", "8203", "8204"]);
});

test("a hold during a verified retry keeps its staged proof, and the next turn finishes without listing again", async () => {
  const sourceId = await seedSource();
  await seedFreshTip(sourceId);
  await settleHistory(sourceId);
  const rows = [hudocListing("001-181830"), hudocListing("001-181831")];
  const walk = hudocReviewWalk(rows);
  const reconciliation: SourceReconciliation = {
    ...walk,
    // Two pages, so the verification is staged.
    listSlicePage: async (options) => {
      listed.push(options);
      const page = await walk.listSlicePage(options);
      return {
        ...page,
        totalPages: 2,
        items: options.page === 0 ? page.items : [],
      };
    },
    buildDecision: async (payload) => {
      builds.push(payload);
      return await Promise.resolve({ type: "unkeyable" });
    },
  };
  for (const [index, payload] of rows.entries()) {
    // db-await-in-loop: two owed rows of one slice, due in this order
    await seedItem(sourceId, `document:${payload.columns.itemid}`, {
      status: RECONCILIATION_ITEM_STATUS.OWED,
      attempts: 0,
      nextAttemptAt: new Date(NOW.getTime() - 10_000 + index),
      payload,
    });
  }
  let at = NOW;
  // One verdict admits the turn and one the first owed row, which lists the
  // slice; the second row is held.
  const governor = busyAfter(2, () => at.getTime());
  const run = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => at,
      admitOwedBatch: governor.admitOwedBatch,
      listingAdmission: governor.listingAdmission,
    });
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { unit: "parked-retries" },
  });
  expect(builds).toHaveLength(1);
  const staged = (await activeWalk(sourceId)) ?? panic("Expected the proof");
  expect(staged.reason).toBe("parked-retries");
  expect(staged.heldAt?.getTime()).toBe(NOW.getTime());
  const listedBefore = listed.length;
  expect(await run()).toEqual({ type: "idle" });
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  at = new Date(at.getTime() + defaultConfig.holdBackoffCapMs);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", terminal: 1, deferred: 0 },
  });
  expect(builds).toHaveLength(2);
  expect(listed.length).toBe(listedBefore);
  expect(await activeWalk(sourceId)).toBeUndefined();
});

test("a staged walk held by the governor past its day does not expire into a new listing", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  let at = NOW;
  const governor = busyAfter(3, () => at.getTime());
  const run = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: governor.admitOwedBatch,
      listingAdmission: governor.listingAdmission,
    });
  expect(await run()).toMatchObject({ type: "yielded" });
  const staged = (await activeWalk(sourceId)) ?? panic("Expected a walk");
  const listedBefore = listed.length;
  // Twenty-six hours of a busy database, a rotation every fifteen minutes,
  // each after the runner's expiry sweep.
  for (let rotation = 0; rotation < 104; rotation += 1) {
    at = new Date(at.getTime() + 15 * 60_000);
    // db-await-in-loop: the sweep before each held rotation, in order
    await sweepWith(governor, at);
    // db-await-in-loop: one held rotation of the source after another
    await run();
  }
  // Past its day and kept, its expiry untouched, and the hold recorded once:
  // 104 held rotations leave the first hold's time.
  const held = await activeWalk(sourceId);
  expect(held?.id).toBe(staged.id);
  expect(held?.expiresAt.getTime()).toBe(staged.expiresAt.getTime());
  expect(staged.heldAt?.getTime()).toBe(NOW.getTime());
  expect(held?.heldAt?.getTime()).toBe(NOW.getTime());
  expect(staged.expiresAt.getTime()).toBeLessThan(at.getTime());
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  at = new Date(at.getTime() + defaultConfig.holdBackoffCapMs);
  // The twenty owed rows waited out the hold and, never tried, go first.
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", keyable: 20 },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: day(0) },
  });
  expect(listed.length).toBe(listedBefore);
  expect(await itemStates(sourceId)).toHaveLength(30);
});

test("a hold that begins while a turn waits for its lease leaves the planned walk held and ends the turn", async () => {
  const { sourceId, clock, governor, runWith, staged } =
    await stageHeldTipWalk();
  const listedBefore = listed.length;
  // The database is well for the turn's own verdict and busy right after it.
  clock.at = new Date(NOW.getTime() + defaultConfig.holdBackoffCapMs);
  governor.state.healthyReads = governor.state.reads + 1;
  const busyAfterAdmission = {
    ...governor,
    listingAdmission: {
      ...governor.listingAdmission,
      admit: async () => {
        const word = await governor.listingAdmission.admit();
        expect(word).toBe("run");
        expect(await governor.listingAdmission.admit()).toBe("hold");
        return word;
      },
    },
  };
  expect(await runWith(busyAfterAdmission)).toEqual({ type: "idle" });
  const held = await activeWalk(sourceId);
  expect(held?.id).toBe(staged.id);
  expect(held?.resumedAt).toBeNull();
  expect(held?.heldAt?.getTime()).toBe(NOW.getTime());
  expect(held?.expiresAt.getTime()).toBe(staged.expiresAt.getTime());

  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  clock.at = new Date(clock.at.getTime() + defaultConfig.holdBackoffCapMs);
  await expectResumedWithoutListing({
    sourceId,
    runWith,
    governor,
    listedBefore,
  });
});

test("a held walk outlives two other sources' 25-minute turns past its day, and resumes once the hold ends", async () => {
  const { sourceId, clock, governor, runWith, staged } =
    await stageHeldTipWalk();
  const listedBefore = listed.length;
  // Ten minutes before the walk's day ends, its own turn is held.
  clock.at = new Date(staged.expiresAt.getTime() - 10 * 60_000);
  expect(await runWith(governor)).toEqual({ type: "idle" });
  // Two other sources' parked retries take 25 minutes each, the runner's
  // sweep before each. The database is busy through the first and well
  // again by the second; the walk's own turn has not come back yet.
  clock.at = new Date(clock.at.getTime() + 25 * 60_000);
  await sweepWith(governor, clock.at);
  expect(governor.listingAdmission.holding(clock.at.getTime())).toBe(true);
  expect((await activeWalk(sourceId))?.id).toBe(staged.id);
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  clock.at = new Date(clock.at.getTime() + 25 * 60_000);
  await sweepWith(governor, clock.at);
  expect(governor.listingAdmission.holding(clock.at.getTime())).toBe(false);
  expect(staged.expiresAt.getTime()).toBeLessThan(clock.at.getTime());
  expect((await activeWalk(sourceId))?.id).toBe(staged.id);
  await expectResumedWithoutListing({
    sourceId,
    runWith,
    governor,
    listedBefore,
  });
});

test("an owed-batch hold with five minutes of the walk's day left does not end the walk", async () => {
  const { sourceId, clock, governor, runWith, staged } =
    await stageHeldTipWalk();
  const listedBefore = listed.length;
  // The database is well for one verdict five minutes before the walk's day
  // ends: the walk resumes, and its next owed batch is held.
  const resumedAt = new Date(staged.expiresAt.getTime() - 5 * 60_000);
  clock.at = resumedAt;
  governor.state.healthyReads = governor.state.reads + 1;
  // A second passes before the owed batch asks the governor, so the hold
  // begins after the resume.
  const askLater: ReconciliationWorkUnitOptions["admitOwedBatch"] = async (
    input,
  ) => {
    clock.at = new Date(clock.at.getTime() + 1000);
    return await governor.admitOwedBatch(input);
  };
  const auditedBefore = await walkAuditTotals();
  expect(await runWith(governor, askLater)).toMatchObject({ type: "yielded" });
  // The turn's two walk writes, the resume and the hold, are each audited.
  expect(await walkAuditTotals()).toEqual({
    ...auditedBefore,
    held: auditedBefore.held + 1,
    resumed: auditedBefore.resumed + 1,
  });
  expect((await itemStates(sourceId)).length).toBeLessThan(30);
  // The resume gave the walk back its day and cleared the first hold's
  // mark; this hold records its own start under the turn's lease.
  const held = (await activeWalk(sourceId)) ?? panic("Expected the walk");
  expect(held.resumedAt?.getTime()).toBe(resumedAt.getTime());
  expect(held.heldAt?.getTime()).toBe(clock.at.getTime());
  expect(held.expiresAt.getTime()).toBe(
    resumedAt.getTime() + staged.expiresAt.getTime() - NOW.getTime(),
  );
  // The hold ends at once, but the source's next turn comes after other
  // sources' twenty minutes, with the runner's sweep before each.
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  for (const minutes of [10, 10]) {
    clock.at = new Date(clock.at.getTime() + minutes * 60_000);
    // db-await-in-loop: the runner's sweep before each other source's turn
    await sweepWith(governor, clock.at);
    expect((await activeWalk(sourceId))?.id).toBe(staged.id);
  }
  expect(staged.expiresAt.getTime()).toBeLessThan(clock.at.getTime());
  await expectResumedWithoutListing({
    sourceId,
    runWith,
    governor,
    listedBefore,
  });
});

test("a process restarted during a hold asks the governor before its first sweep, and the held walk is kept", async () => {
  const { sourceId, clock, staged, runWith } = await stageHeldTipWalk();
  const listedBefore = listed.length;
  // Two hours past the walk's day the process restarts while the database is
  // still busy; the new governor's hold begins after the walk's day.
  clock.at = new Date(staged.expiresAt.getTime() + 2 * 60 * 60_000);
  const restarted = busyAfter(0, () => clock.at.getTime());
  await sweepWith(restarted, clock.at);
  expect(restarted.state.reads).toBe(1);
  expect((await activeWalk(sourceId))?.id).toBe(staged.id);
  // The source's own turn is held by the plan; the row keeps the first
  // hold's start, the one that found the walk alive.
  expect(await runWith(restarted)).toEqual({ type: "idle" });
  expect((await activeWalk(sourceId))?.heldAt?.getTime()).toBe(NOW.getTime());
  // The database recovers; the sweep keeps the walk for its owner.
  restarted.state.healthyReads = Number.POSITIVE_INFINITY;
  clock.at = new Date(clock.at.getTime() + defaultConfig.holdBackoffCapMs);
  await sweepWith(restarted, clock.at);
  expect((await activeWalk(sourceId))?.id).toBe(staged.id);
  await expectResumedWithoutListing({
    sourceId,
    runWith,
    governor: restarted,
    listedBefore,
  });
});

test("a hold that ended before a restart still keeps the walk at the new process's first sweep, and it resumes without listing", async () => {
  const { sourceId, clock, staged, runWith } = await stageHeldTipWalk();
  // The governor's hold of the first owed batch is recorded on the row.
  expect((await activeWalk(sourceId))?.heldAt?.getTime()).toBe(NOW.getTime());
  const listedBefore = listed.length;
  // The hold ends, the walk's day passes before its owner's next turn, and
  // the process restarts (a deploy) with a healthy database: the new
  // governor remembers no held source and holds nothing.
  clock.at = new Date(staged.expiresAt.getTime() + 30 * 60_000);
  const restarted = busyAfter(Number.POSITIVE_INFINITY, () =>
    clock.at.getTime(),
  );
  await sweepWith(restarted, clock.at);
  expect(restarted.listingAdmission.holding(clock.at.getTime())).toBe(false);
  expect((await activeWalk(sourceId))?.id).toBe(staged.id);
  await expectResumedWithoutListing({
    sourceId,
    runWith,
    governor: restarted,
    listedBefore,
  });
});

test("a hold that stopped a source with no staged walk keeps none of its later walks past their day", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  const clock = { at: NOW };
  const governor = busyAfter(0, () => clock.at.getTime());
  let batches = 0;
  // The walk's third batch is held by something other than the governor.
  const holdThird: ReconciliationWorkUnitOptions["admitOwedBatch"] =
    async () => {
      batches += 1;
      return await Promise.resolve(
        batches === 3
          ? ({ type: "hold" } as const)
          : ({ type: "run", gapMs: 0 } as const),
      );
    };
  const run = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => clock.at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: holdThird,
      listingAdmission: governor.listingAdmission,
    });
  expect(await run()).toEqual({ type: "idle" });
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(governor.listingAdmission.holding(clock.at.getTime())).toBe(true);
  // The database recovers; the next turn stages a walk the governor never
  // held.
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  clock.at = new Date(clock.at.getTime() + defaultConfig.holdBackoffCapMs);
  expect(await run()).toMatchObject({ type: "yielded" });
  const staged = (await activeWalk(sourceId)) ?? panic("Expected a walk");
  expect(staged.heldAt).toBeNull();
  // Past its day the sweep ends it, as any walk no hold stopped.
  clock.at = new Date(staged.expiresAt.getTime() + 60_000);
  await sweepWith(governor, clock.at);
  expect(await activeWalk(sourceId)).toBeUndefined();
});

test("a walk held for four days expires at its maximum age, and listing starts afresh once the hold ends", async () => {
  // A sweep and a held turn every three hours: only the walk's maximum age
  // ends it, and the sweep ends it while the hold lasts.
  const stepMs = 3 * 60 * 60_000;
  const { sourceId, clock, governor, runWith, staged } =
    await stageHeldTipWalk();
  const listedBefore = listed.length;
  const maxAgeAt = staged.observedAt.getTime() + walkStore.WALK_MAX_AGE_MS;
  const end = staged.observedAt.getTime() + 4 * DAY_IN_MS;
  let keptPastDay = 0;
  while (clock.at.getTime() + stepMs <= end) {
    clock.at = new Date(clock.at.getTime() + stepMs);
    // Walks other tests left reach their maximum age with this one: the
    // runner's sweeps of several rotations end them all.
    // db-await-in-loop: the runner's sweeps before each held turn, in order
    await sweepUntilSettled(governor, clock.at);
    // db-await-in-loop: one held turn of the source after another
    expect(await runWith(governor)).toEqual({ type: "idle" });
    const walk = await activeWalk(sourceId);
    if (clock.at.getTime() < maxAgeAt) {
      expect(walk?.id).toBe(staged.id);
      if (staged.expiresAt.getTime() <= clock.at.getTime()) {
        keptPastDay += 1;
      }
    } else {
      expect(walk).toBeUndefined();
    }
  }
  expect(keptPastDay).toBeGreaterThan(0);
  expect(listed.length).toBe(listedBefore);
  // The database recovers: the walk the sweep ended at its maximum age is
  // not resumed, and the source lists afresh.
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  clock.at = new Date(clock.at.getTime() + defaultConfig.holdBackoffCapMs);
  expect(await runWith(governor)).toMatchObject({ type: "worked" });
  expect((await activeWalk(sourceId))?.id).not.toBe(staged.id);
  expect(listed.length).toBeGreaterThan(listedBefore);
});

/**
 * The runner's sweeps over several rotations: each sweep ends one expired
 * walk, the oldest first, and walks other tests left behind share the table.
 */
const sweepUntilSettled = async (
  governor: Pick<ReturnType<typeof busyAfter>, "listingAdmission">,
  at: Date,
) => {
  const walkCount = async () =>
    (
      await db
        .select({ walks: sql<number>`count(*)::int` })
        .from(caseLawReconciliationWalks)
    ).at(0)?.walks ?? 0;
  let before = await walkCount();
  for (let sweep = 0; sweep < 100; sweep += 1) {
    // db-await-in-loop: one rotation's sweep after another
    await expireReconciliationContinuations(
      createIngestionRoleScopedDb(db),
      at,
      governor.listingAdmission,
    );
    // db-await-in-loop: whether that sweep ended a walk
    const after = await walkCount();
    if (after === before) {
      return;
    }
    before = after;
  }
};

/** A fresh listing of the walked tip since `from`: its first page again. */
const listedTipAfresh = (from: number) =>
  listed.slice(from).some(({ slice, page }) => slice === day(0) && page === 0);

/** The governor's owed-batch word, with the turn's second batch yielding. */
const yieldSecondBatch = (
  admitOwedBatch: ReturnType<typeof busyAfter>["admitOwedBatch"],
): ReconciliationWorkUnitOptions["admitOwedBatch"] => {
  let batches = 0;
  return async (input) => {
    batches += 1;
    return batches === 2
      ? await Promise.resolve({ type: "hold" } as const)
      : await admitOwedBatch(input);
  };
};

test("a walk already past its day when a hold begins is not marked or resumed, and the sweep discards it so the slice is listed again", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  const clock = { at: NOW };
  const governor = busyAfter(Number.POSITIVE_INFINITY, () =>
    clock.at.getTime(),
  );
  const run = async (
    admitOwedBatch: ReconciliationWorkUnitOptions["admitOwedBatch"] = governor.admitOwedBatch,
  ) =>
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => clock.at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch,
      listingAdmission: governor.listingAdmission,
    });
  // The walk's first turn ends on its turn budget, not on a hold: its row
  // records no hold.
  expect(await run(yieldSecondBatch(governor.admitOwedBatch))).toMatchObject({
    type: "yielded",
  });
  const staged = (await activeWalk(sourceId)) ?? panic("Expected a walk");
  expect(staged.heldAt).toBeNull();
  const itemsBefore = (await itemStates(sourceId)).length;
  // Five minutes after its day ends, before any sweep, the database turns
  // busy at another source's admission.
  clock.at = new Date(staged.expiresAt.getTime() + 5 * 60_000);
  governor.state.healthyReads = governor.state.reads;
  expect(await governor.listingAdmission.admit()).toBe("hold");
  expect(governor.listingAdmission.holdStartedAt(clock.at.getTime())).toBe(
    clock.at.getTime(),
  );
  // The source's next turns come during the hold. The hold found the walk
  // expired: its row records nothing and nothing of it is written; a turn
  // that reaches it discards it.
  const listedBefore = listed.length;
  for (let turn = 0; turn < 3; turn += 1) {
    // Within the hold's first backoff: each turn runs while it is in force.
    clock.at = new Date(clock.at.getTime() + 5000);
    expect(governor.listingAdmission.holding(clock.at.getTime())).toBe(true);
    // db-await-in-loop: one turn of the source after another
    await run();
    // db-await-in-loop: the walk after each turn
    const walk = await activeWalk(sourceId);
    expect(walk === undefined || walk.id === staged.id).toBe(true);
    expect(walk?.heldAt ?? null).toBeNull();
  }
  expect(await itemStates(sourceId)).toHaveLength(itemsBefore);
  expect(listed.length).toBe(listedBefore);
  // The sweep during the hold discards it, if no turn did.
  await sweepUntilSettled(governor, clock.at);
  expect(governor.listingAdmission.holding(clock.at.getTime())).toBe(true);
  expect(await activeWalk(sourceId)).toBeUndefined();
  // Once the hold ends, the slice is listed afresh and settles.
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  clock.at = new Date(clock.at.getTime() + defaultConfig.holdBackoffCapMs);
  for (let turn = 0; turn < 6; turn += 1) {
    // db-await-in-loop: one turn of the source after another
    await run();
  }
  expect(listedTipAfresh(listedBefore)).toBe(true);
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(await itemStates(sourceId)).toHaveLength(30);
});

test("a multi-turn walk held across its day resumes with the life it had left, yields after one batch, survives its next sweep and finishes", async () => {
  const { sourceId, clock, governor, runWith, staged } =
    await stageHeldTipWalk();
  const listedBefore = listed.length;
  // The hold began with the walk's whole day left (`stageHeldTipWalk`); its
  // owner's turn comes two hours after that day ended.
  const lifeLeftMs = staged.expiresAt.getTime() - NOW.getTime();
  clock.at = new Date(staged.expiresAt.getTime() + 2 * 60 * 60_000);
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  expect(
    await runWith(governor, yieldSecondBatch(governor.admitOwedBatch)),
  ).toMatchObject({ type: "yielded" });
  expect(await itemStates(sourceId)).toHaveLength(10);
  const resumed = (await activeWalk(sourceId)) ?? panic("Expected the walk");
  expect(resumed.heldAt).toBeNull();
  expect(resumed.expiresAt.getTime()).toBe(clock.at.getTime() + lifeLeftMs);
  // Its next turns come after other sources' hour each, with the runner's
  // sweeps before each; the rows it wrote are retried among them.
  for (let turn = 0; turn < 4; turn += 1) {
    clock.at = new Date(clock.at.getTime() + 60 * 60_000);
    // db-await-in-loop: the runner's sweeps before each turn, in order
    await sweepUntilSettled(governor, clock.at);
    // db-await-in-loop: the walk survives every sweep until it finishes
    const walk = await activeWalk(sourceId);
    if (walk === undefined) {
      break;
    }
    expect(walk.id).toBe(staged.id);
    // db-await-in-loop: one turn of the source after another
    await runWith(governor);
  }
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(await itemStates(sourceId)).toHaveLength(30);
  expect(listed.length).toBe(listedBefore);
});

/**
 * A governor whose database is busy or well as the test says, and whose
 * every hold lasts `holdMs` (no growth), so the test alone says when each
 * hold begins and lapses.
 */
const switchedGovernor = (
  database: { busy: boolean },
  clock: () => number,
  holdMs: number,
) =>
  createReconciliationLoadGovernor({
    readVerdict: async () =>
      await Promise.resolve({
        kind: database.busy ? "stop" : "normal",
        signals: [],
      } as const),
    config: {
      ...defaultConfig,
      holdBackoffMs: holdMs,
      holdBackoffCapMs: holdMs,
    },
    clock,
  });

test("a hold that lapsed lends its start to no later hold: a walk that expired between them is not marked, and the sweep discards it", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  const clock = { at: NOW };
  const database = { busy: false };
  const governor = switchedGovernor(
    database,
    () => clock.at.getTime(),
    defaultConfig.holdBackoffMs,
  );
  // The walk's first turn ends on its turn budget, not on a hold.
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => clock.at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: yieldSecondBatch(governor.admitOwedBatch),
      listingAdmission: governor.listingAdmission,
    }),
  ).toMatchObject({ type: "yielded" });
  const staged = (await activeWalk(sourceId)) ?? panic("Expected a walk");
  expect(staged.heldAt).toBeNull();
  // Ten minutes before the walk's day ends a hold begins, while a long turn
  // of another source runs: no sweep comes before it lapses.
  clock.at = new Date(staged.expiresAt.getTime() - 10 * 60_000);
  database.busy = true;
  expect(await governor.listingAdmission.admit()).toBe("hold");
  expect(governor.listingAdmission.holdStartedAt(clock.at.getTime())).toBe(
    clock.at.getTime(),
  );
  // The hold lapses and the walk's day ends. Twenty-five minutes after the
  // first hold began, with no run verdict in between, the next one begins.
  clock.at = new Date(staged.expiresAt.getTime() + 15 * 60_000);
  expect(governor.listingAdmission.holding(clock.at.getTime())).toBe(false);
  expect(await governor.listingAdmission.admit()).toBe("hold");
  expect(governor.listingAdmission.holdStartedAt(clock.at.getTime())).toBe(
    clock.at.getTime(),
  );
  // The walk expired before this hold began: the sweep marks nothing and
  // discards it.
  await sweepUntilSettled(governor, clock.at);
  expect(await activeWalk(sourceId)).toBeUndefined();
});

test("a second worker's hold that began before a resume never marks the resumed walk again", async () => {
  const { sourceId, clock, governor, runWith, staged } =
    await stageHeldTipWalk();
  // A second worker's governor holds from ten hours on, for two days.
  const busy = { busy: true };
  const second = switchedGovernor(
    busy,
    () => clock.at.getTime(),
    2 * DAY_IN_MS,
  );
  clock.at = new Date(NOW.getTime() + 10 * 60 * 60_000);
  expect(await second.listingAdmission.admit()).toBe("hold");
  const secondSince = clock.at.getTime();
  // The first worker, its database well, resumes the walk two hours after
  // its day and yields after one batch.
  clock.at = new Date(staged.expiresAt.getTime() + 2 * 60 * 60_000);
  governor.state.healthyReads = Number.POSITIVE_INFINITY;
  expect(
    await runWith(governor, yieldSecondBatch(governor.admitOwedBatch)),
  ).toMatchObject({ type: "yielded" });
  const resumed = (await activeWalk(sourceId)) ?? panic("Expected the walk");
  expect(resumed.heldAt).toBeNull();
  expect(resumed.resumedAt?.getTime()).toBe(clock.at.getTime());
  // The second worker's sweep, its hold still in force, leaves the walk the
  // first resumed after that hold began unmarked.
  clock.at = new Date(clock.at.getTime() + 60 * 60_000);
  expect(second.listingAdmission.holdStartedAt(clock.at.getTime())).toBe(
    secondSince,
  );
  await sweepUntilSettled(second, clock.at);
  const swept = (await activeWalk(sourceId)) ?? panic("Expected the walk");
  expect(swept.heldAt).toBeNull();
  expect(swept.expiresAt.getTime()).toBe(resumed.expiresAt.getTime());
  // The first worker's next turn earns the walk no second life.
  await runWith(governor, yieldSecondBatch(governor.admitOwedBatch));
  const next = await activeWalk(sourceId);
  expect(
    next === undefined ||
      next.expiresAt.getTime() === resumed.expiresAt.getTime(),
  ).toBe(true);
});

/** Another owner's live lease on the source, as a turn that has not ended. */
const leaseToAnotherOwner = async (sourceId: SafeId<"caseLawSource">) => {
  await db
    .update(caseLawSources)
    .set({
      ingestionLeaseToken: createSafeId<"caseLawSourceIngestionLease">(),
      // A lease is live against the database's clock, not the test's.
      ingestionLeaseExpiresAt: sql`now() + interval '1 day'`,
    })
    .where(eq(caseLawSources.id, sourceId));
};

/**
 * One sweep that runs `onRead` right after each of its reads, in the
 * sweep's own transaction, with the read's number from 1.
 */
const sweepWithReads = async (
  governor: Pick<ReturnType<typeof busyAfter>, "listingAdmission">,
  at: Date,
  onRead: (tx: Transaction, read: number) => Promise<void>,
): Promise<void> => {
  const scoped = createIngestionRoleScopedDb(db);
  let reads = 0;
  // A read's query object; it runs through `execute` when awaited.
  const afterRead = (tx: Transaction, query: unknown): unknown => {
    if (typeof query !== "object" || query === null) {
      return query;
    }
    const execute: unknown = Reflect.get(query, "execute");
    if (typeof execute === "function") {
      Reflect.set(query, "execute", async (...args: unknown[]) => {
        const rows: unknown = await Reflect.apply(execute, query, args);
        reads += 1;
        await onRead(tx, reads);
        return rows;
      });
    }
    return query;
  };
  const withReads = (tx: Transaction): Transaction =>
    new Proxy(tx, {
      get: (target, key) => {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function") {
          return value;
        }
        if (key !== "select") {
          return (...args: unknown[]): unknown =>
            Reflect.apply(value, target, args);
        }
        // `select(...)` answers a builder whose `from` makes the query.
        return (...fields: unknown[]): unknown => {
          const builder: unknown = Reflect.apply(value, target, fields);
          if (typeof builder !== "object" || builder === null) {
            return builder;
          }
          const from: unknown = Reflect.get(builder, "from");
          if (typeof from === "function") {
            Reflect.set(builder, "from", (...tables: unknown[]) =>
              afterRead(target, Reflect.apply(from, builder, tables)),
            );
          }
          return builder;
        };
      },
    });
  await expireReconciliationContinuations(
    async (fn) => await scoped(async (tx) => await fn(withReads(tx))),
    at,
    governor.listingAdmission,
  );
};

/**
 * One sweep in which the source's lease ends right after the sweep's first
 * read. The release runs in the sweep's own transaction (the test database
 * has one session): the model of a release another session commits between
 * two of the sweep's statements, which read committed shows to the next.
 * Answers whether the release ran.
 */
const sweepWhileLeaseEnds = async (
  governor: Pick<ReturnType<typeof busyAfter>, "listingAdmission">,
  at: Date,
  sourceId: SafeId<"caseLawSource">,
): Promise<boolean> => {
  let released = false;
  await sweepWithReads(governor, at, async (tx, read) => {
    if (read !== 1) {
      return;
    }
    released = true;
    await tx
      .update(caseLawSources)
      .set({ ingestionLeaseToken: null, ingestionLeaseExpiresAt: null })
      .where(eq(caseLawSources.id, sourceId));
  });
  return released;
};

test("a sweep marks and expires in one transaction: when its expiry fails, its mark does not stay", async () => {
  const { sourceId, clock, staged } = await stageHeldTipWalk();
  clock.at = new Date(staged.observedAt.getTime() + 60_000);
  const governor = switchedGovernor(
    { busy: true },
    () => clock.at.getTime(),
    2 * DAY_IN_MS,
  );
  expect(await governor.listingAdmission.admit()).toBe("hold");
  // An unmarked walk, for the sweep to mark.
  await db
    .update(caseLawReconciliationWalks)
    .set({ heldAt: null })
    .where(eq(caseLawReconciliationWalks.id, staged.id));
  // The sweep's first read picks the walks to mark, its second the one to
  // expire.
  let markedInSweep: Date | null | undefined;
  const failure = new Error("the expiry read fails");
  const rejection = await rejectionOf(
    sweepWithReads(governor, clock.at, async (tx, read) => {
      if (read !== 2) {
        return;
      }
      markedInSweep = (
        await tx
          .select({ heldAt: caseLawReconciliationWalks.heldAt })
          .from(caseLawReconciliationWalks)
          .where(eq(caseLawReconciliationWalks.id, staged.id))
          .limit(1)
      ).at(0)?.heldAt;
      throw failure;
    }),
  );
  expect(rejection).toBe(failure);
  expect(markedInSweep?.getTime()).toBe(clock.at.getTime());
  expect((await activeWalk(sourceId))?.heldAt).toBeNull();
});

test("a lease that ends between the sweep's mark and its expiry does not let the sweep drop a walk the hold in force keeps", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  const clock = { at: NOW };
  const first = switchedGovernor(
    { busy: false },
    () => clock.at.getTime(),
    defaultConfig.holdBackoffMs,
  );
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => clock.at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: yieldSecondBatch(first.admitOwedBatch),
      listingAdmission: first.listingAdmission,
    }),
  ).toMatchObject({ type: "yielded" });
  const staged = (await activeWalk(sourceId)) ?? panic("Expected a walk");
  expect(staged.heldAt).toBeNull();
  // The first worker holds the source's lease, in a turn that is not a
  // listing turn. Two minutes before the walk's day ends, a second worker's
  // hold begins.
  await leaseToAnotherOwner(sourceId);
  const second = switchedGovernor(
    { busy: true },
    () => clock.at.getTime(),
    2 * DAY_IN_MS,
  );
  const heldSince = new Date(staged.expiresAt.getTime() - 2 * 60_000);
  clock.at = heldSince;
  expect(await second.listingAdmission.admit()).toBe("hold");
  // A minute past the walk's day, other tests' expired walks are swept
  // first, so the next sweep's one expiry is this walk's to decide.
  clock.at = new Date(staged.expiresAt.getTime() + 60_000);
  await sweepUntilSettled(
    switchedGovernor({ busy: false }, () => clock.at.getTime(), 1),
    clock.at,
  );
  expect((await activeWalk(sourceId))?.id).toBe(staged.id);
  // The second worker sweeps; the lease ends after the sweep's mark
  // skipped the walk and before its expiry. The walk stays.
  expect(await sweepWhileLeaseEnds(second, clock.at, sourceId)).toBe(true);
  const kept = (await activeWalk(sourceId)) ?? panic("Expected the walk");
  expect(kept.heldAt).toBeNull();
  // The next sweep, the lease gone, records the hold from its start.
  const auditedBefore = await walkAuditTotals();
  await sweepUntilSettled(second, clock.at);
  const marked = (await activeWalk(sourceId)) ?? panic("Expected the walk");
  expect(marked.heldAt?.getTime()).toBe(heldSince.getTime());
  // Other tests' walks may be marked by the same sweep.
  expect((await walkAuditTotals()).held).toBeGreaterThan(auditedBefore.held);
});

test("a walk created during a hold gets back on resume exactly the life it had when the hold reached it", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  const clock = { at: NOW };
  // A second worker's hold begins first, for two days.
  const second = switchedGovernor(
    { busy: true },
    () => clock.at.getTime(),
    2 * DAY_IN_MS,
  );
  expect(await second.listingAdmission.admit()).toBe("hold");
  // Five minutes later the first worker, its database well, creates the
  // walk and yields after one batch.
  clock.at = new Date(NOW.getTime() + 5 * 60_000);
  const first = switchedGovernor(
    { busy: false },
    () => clock.at.getTime(),
    defaultConfig.holdBackoffMs,
  );
  const turn = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => clock.at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: yieldSecondBatch(first.admitOwedBatch),
      listingAdmission: first.listingAdmission,
    });
  expect(await turn()).toMatchObject({ type: "yielded" });
  const staged = (await activeWalk(sourceId)) ?? panic("Expected a walk");
  expect(staged.observedAt.getTime()).toBe(clock.at.getTime());
  expect(staged.heldAt).toBeNull();
  // The second worker's sweep marks it from its creation, not from the
  // hold's start.
  clock.at = new Date(clock.at.getTime() + 60 * 60_000);
  await sweepUntilSettled(second, clock.at);
  const marked = (await activeWalk(sourceId)) ?? panic("Expected the walk");
  expect(marked.heldAt?.getTime()).toBe(staged.observedAt.getTime());
  // Two hours past its day the written rows' retry takes the first worker's
  // turn, and its next resumes the walk: it gets its full day back, not the
  // five minutes before it existed.
  clock.at = new Date(staged.expiresAt.getTime() + 2 * 60 * 60_000);
  expect(await turn()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(await turn()).toMatchObject({ type: "yielded" });
  const resumed = (await activeWalk(sourceId)) ?? panic("Expected the walk");
  expect(resumed.resumedAt?.getTime()).toBe(clock.at.getTime());
  expect(resumed.expiresAt.getTime()).toBe(
    clock.at.getTime() +
      (staged.expiresAt.getTime() - staged.observedAt.getTime()),
  );
});

/**
 * Every hold of the sequences' governors lasts six hours: long enough for
 * sweeps inside it, short against a walk's day, so holds lapse too.
 */
const SEQUENCE_HOLD_MS = 6 * 60 * 60_000;

type HoldSequenceStep = {
  // `leaseEndsSweep`: the source is leased to another owner when the sweep
  // begins, and the lease ends between the sweep's first read and the rest.
  op: "hold" | "turn" | "sweep" | "leaseEndsSweep" | "restart";
  worker: 0 | 1;
  advanceMs: number;
};

const holdSequenceStep: fc.Arbitrary<HoldSequenceStep> = fc.record({
  op: fc.constantFrom<HoldSequenceStep["op"]>(
    "hold",
    "turn",
    "turn",
    "sweep",
    "leaseEndsSweep",
    "restart",
  ),
  worker: fc.constantFrom<HoldSequenceStep["worker"]>(0, 1),
  advanceMs: fc.constantFrom(
    60_000,
    20 * 60_000,
    3 * 60 * 60_000,
    13 * 60 * 60_000,
  ),
});

/**
 * One run of steps for each case the property must reach, which independent
 * random steps may miss: each is an example of its own, and the random
 * sequences mix them in. `holder` is the worker that holds.
 */
const holdSequenceRuns = (
  holder: 0 | 1,
): Record<string, readonly HoldSequenceStep[]> => {
  const other = holder === 0 ? 1 : 0;
  const minute = 60_000;
  return {
    // A held walk outlives its day through a sweep, then resumes.
    heldPastDayResumed: [
      { op: "turn", worker: other, advanceMs: minute },
      { op: "hold", worker: holder, advanceMs: 22 * 60 * minute },
      { op: "sweep", worker: holder, advanceMs: 3 * 60 * minute },
      { op: "turn", worker: other, advanceMs: minute },
      { op: "turn", worker: other, advanceMs: minute },
    ],
    // A walk past its day before the hold begins is not the hold's to keep.
    expiredBeforeHold: [
      { op: "turn", worker: other, advanceMs: minute },
      { op: "hold", worker: holder, advanceMs: 25 * 60 * minute },
      { op: "sweep", worker: holder, advanceMs: minute },
    ],
    // A walk resumed after the hold began meets the holder's sweep.
    sweepAfterResume: [
      { op: "turn", worker: other, advanceMs: minute },
      { op: "hold", worker: holder, advanceMs: minute },
      { op: "turn", worker: other, advanceMs: minute },
      { op: "turn", worker: other, advanceMs: minute },
      { op: "sweep", worker: holder, advanceMs: minute },
    ],
    // A walk the hold keeps passes its day before any sweep marked it, and
    // its source's lease ends inside the holder's first sweep.
    leaseEndsPastDay: [
      { op: "turn", worker: other, advanceMs: minute },
      { op: "hold", worker: holder, advanceMs: 22 * 60 * minute },
      { op: "leaseEndsSweep", worker: holder, advanceMs: 3 * 60 * minute },
    ],
    // A walk created during the hold is marked by it, then resumed.
    createdDuringHold: [
      { op: "hold", worker: holder, advanceMs: minute },
      { op: "turn", worker: other, advanceMs: minute },
      { op: "sweep", worker: holder, advanceMs: minute },
      { op: "turn", worker: other, advanceMs: minute },
      { op: "turn", worker: other, advanceMs: minute },
    ],
  };
};

/** Random steps with the runs above among them. */
const holdSequence: fc.Arbitrary<HoldSequenceStep[]> = fc
  .array(
    fc.oneof(
      { weight: 4, arbitrary: holdSequenceStep.map((step) => [step]) },
      {
        weight: 1,
        arbitrary: fc.constantFrom(
          ...Object.values(holdSequenceRuns(0)),
          ...Object.values(holdSequenceRuns(1)),
        ),
      },
    ),
    { minLength: 6, maxLength: 18 },
  )
  .map((runs) => runs.flat());

type HoldWindow = { since: number; until: number };

test(
  "over two workers' random hold, lapse, resume, sweep and restart sequences no walk outlives its maximum age, none expires while held, and no expired walk resumes",
  async () => {
    // What the sequences reached, so the property is not met vacuously.
    const reached = {
      heldResumed: 0,
      heldKept: 0,
      expiredEnded: 0,
      expiredBeforeHoldStayedExpired: 0,
      resumedDuringOtherWorkersHold: 0,
      // A holder's sweep reaches a walk resumed after its hold began.
      sweptAfterResumeInHold: 0,
      // A lease ends inside a holder's sweep of an unmarked expired walk
      // its hold keeps.
      leaseEndedInSweepOfKeptWalk: 0,
      // A walk created while a hold was in force, kept, then resumed.
      createdDuringHoldResumed: 0,
    };
    await assertProperty(
      "over two workers' random hold, lapse, resume, sweep and restart sequences no walk outlives its maximum age, none expires while held, and no expired walk resumes",
      fc.property(holdSequence, async (steps) => {
        const sourceId = await seedSource();
        await settleAllButNewestTip(sourceId);
        // Sixty rows, ten a turn: a walk spans several turns, so a resume
        // is often followed by more of them.
        const reconciliation: SourceReconciliation = {
          ...stubReconciliation,
          listSlicePage: wideListing(day(0), 60, 3),
        };
        const clock = { at: NOW };
        const nowMs = () => clock.at.getTime();
        // Each worker's database is well except during its hold steps.
        const databases = [{ busy: false }, { busy: false }];
        const governorOf = (worker: 0 | 1) =>
          switchedGovernor(
            databases[worker] ?? panic("A worker"),
            nowMs,
            SEQUENCE_HOLD_MS,
          );
        const governors = [governorOf(0), governorOf(1)];
        // The oracle, from the sequence alone: each worker's hold window,
        // which a hold step opens unless one is in force, a restart ends,
        // and time lapses; and when each walk was last resumed.
        const windows: (HoldWindow | undefined)[] = [undefined, undefined];
        const inForce = (worker: number, at: number) => {
          const window = windows[worker];
          return window !== undefined && at < window.until ? window : undefined;
        };
        const lastResumed = new Map<string, number>();
        type Walk = NonNullable<Awaited<ReturnType<typeof activeWalk>>>;
        const holdKeeps = (window: HoldWindow, walk: Walk) =>
          walk.expiresAt.getTime() > window.since &&
          (lastResumed.get(walk.id) ?? Number.NEGATIVE_INFINITY) < window.since;
        const keepsUnmarkedExpired = (
          window: HoldWindow | undefined,
          walk: Walk | undefined,
        ) =>
          window !== undefined &&
          walk !== undefined &&
          holdKeeps(window, walk) &&
          walk.heldAt === null &&
          walk.expiresAt.getTime() <= nowMs();
        const createdDuringHold = (before: Walk | undefined, after: Walk) =>
          after.id !== before?.id &&
          [0, 1].some((holder) => inForce(holder, nowMs()) !== undefined);
        const endLeaseInSweep = async (
          governor: ReturnType<typeof governorOf>,
        ) => {
          await leaseToAnotherOwner(sourceId);
          // Other tests' expired walks go first, so the next sweep's one
          // expiry is this walk's to decide.
          await sweepUntilSettled(
            switchedGovernor({ busy: false }, nowMs, 1),
            clock.at,
          );
          expect(await sweepWhileLeaseEnds(governor, clock.at, sourceId)).toBe(
            true,
          );
        };
        // Walks a hold keeps until resumed: certainly once a sweep of the
        // holding worker saw them, possibly once any step of it did.
        const certain = new Set<string>();
        const possible = new Set<string>();
        // Walks first seen while a hold of either worker was in force.
        const createdInHold = new Set<string>();
        for (const step of steps) {
          clock.at = new Date(nowMs() + step.advanceMs);
          const at = nowMs();
          const { worker } = step;
          const governor = governors[worker] ?? panic("A worker");
          const database = databases[worker] ?? panic("A worker");
          if (step.op === "restart") {
            governors[worker] = governorOf(worker);
            windows[worker] = undefined;
            continue;
          }
          if (step.op === "hold") {
            if (inForce(worker, at) === undefined) {
              windows[worker] = { since: at, until: at + SEQUENCE_HOLD_MS };
            }
            database.busy = true;
            // db-await-in-loop: the sequence's steps run in order
            expect(await governor.listingAdmission.admit()).toBe("hold");
            database.busy = false;
            continue;
          }
          // db-await-in-loop: the sequence's steps run in order
          const before = await activeWalk(sourceId);
          const window = inForce(worker, at);
          const sweeps = step.op === "sweep" || step.op === "leaseEndsSweep";
          if (
            before !== undefined &&
            window !== undefined &&
            holdKeeps(window, before)
          ) {
            possible.add(before.id);
            if (sweeps) {
              certain.add(before.id);
            }
          }
          if (
            sweeps &&
            before !== undefined &&
            window !== undefined &&
            (lastResumed.get(before.id) ?? Number.NEGATIVE_INFINITY) >=
              window.since
          ) {
            reached.sweptAfterResumeInHold += 1;
          }
          const listedFrom = listed.length;
          // db-await-in-loop: the sequence's steps run in order
          const itemsBefore = (await itemStates(sourceId)).length;
          if (step.op === "leaseEndsSweep") {
            // db-await-in-loop: the sequence's steps run in order
            await endLeaseInSweep(governor);
            if (keepsUnmarkedExpired(window, before)) {
              reached.leaseEndedInSweepOfKeptWalk += 1;
            }
          }
          if (sweeps) {
            // db-await-in-loop: the sequence's steps run in order
            await sweepUntilSettled(governor, clock.at);
          } else {
            // db-await-in-loop: the sequence's steps run in order
            await runUnitWith({
              sourceId,
              reconciliation,
              now: () => clock.at,
              owedBatchLimits: { rows: 10, bytes: 1024 },
              admitOwedBatch: yieldSecondBatch(governor.admitOwedBatch),
              listingAdmission: governor.listingAdmission,
            });
          }
          // db-await-in-loop: the sequence's steps run in order
          const after = await activeWalk(sourceId);
          // db-await-in-loop: the sequence's steps run in order
          const items = (await itemStates(sourceId)).length;
          if (after !== undefined) {
            const maxAgeAt =
              after.observedAt.getTime() + walkStore.WALK_MAX_AGE_MS;
            expect(after.expiresAt.getTime()).toBeLessThanOrEqual(maxAgeAt);
            if (createdDuringHold(before, after)) {
              createdInHold.add(after.id);
            }
            if (sweeps) {
              // No walk outlives its maximum age.
              expect(at).toBeLessThan(maxAgeAt);
              // A walk past its day outlives a sweep only if a hold that
              // began while it was alive, and before its last resume,
              // could have kept it.
              if (after.expiresAt.getTime() <= at) {
                expect(possible.has(after.id)).toBe(true);
              }
            }
          }
          if (before === undefined) {
            continue;
          }
          const expired = before.expiresAt.getTime() <= at;
          const beforeMaxAgeAt =
            before.observedAt.getTime() + walkStore.WALK_MAX_AGE_MS;
          const resumed =
            after?.id === before.id
              ? after.resumedAt?.getTime() !== before.resumedAt?.getTime()
              : !listedTipAfresh(listedFrom) && items > itemsBefore;
          if (resumed) {
            // No expired walk resumes unless a hold kept it.
            expect(!expired || possible.has(before.id)).toBe(true);
            expect(at).toBeLessThan(beforeMaxAgeAt);
            // Only a walk a hold kept gets life back on its resume.
            if (after !== undefined && !possible.has(before.id)) {
              expect(after.expiresAt.getTime()).toBe(
                before.expiresAt.getTime(),
              );
            }
            // A resume gives back at most the life the walk had when it
            // was created: a hold reaches a walk no earlier than that.
            if (after?.id === before.id) {
              expect(after.expiresAt.getTime() - at).toBeLessThanOrEqual(
                before.expiresAt.getTime() - before.observedAt.getTime(),
              );
            }
            if (expired) {
              reached.heldResumed += 1;
            }
            if (possible.has(before.id) && createdInHold.has(before.id)) {
              reached.createdDuringHoldResumed += 1;
            }
            if (inForce(1 - worker, at) !== undefined) {
              reached.resumedDuringOtherWorkersHold += 1;
            }
            lastResumed.set(before.id, at);
            certain.delete(before.id);
            possible.delete(before.id);
          } else if (certain.has(before.id) && at < beforeMaxAgeAt) {
            // No walk expires while held.
            expect(after?.id).toBe(before.id);
            if (expired) {
              reached.heldKept += 1;
            }
          } else if (expired && after?.id !== before.id) {
            reached.expiredEnded += 1;
            if (
              !possible.has(before.id) &&
              [0, 1].some((holder) => {
                const held = inForce(holder, at);
                return (
                  held !== undefined && before.expiresAt.getTime() <= held.since
                );
              })
            ) {
              reached.expiredBeforeHoldStayedExpired += 1;
            }
          }
        }
        await db
          .delete(caseLawReconciliationWalks)
          .where(eq(caseLawReconciliationWalks.sourceId, sourceId));
      }),
      {
        // The examples alone reach every count below, whatever the seed.
        examples: Object.values(holdSequenceRuns(0)).map((run) => [[...run]]),
        numRuns: 200,
      },
    );
    expect(reached.heldResumed).toBeGreaterThan(0);
    expect(reached.heldKept).toBeGreaterThan(0);
    expect(reached.expiredEnded).toBeGreaterThan(0);
    expect(reached.expiredBeforeHoldStayedExpired).toBeGreaterThan(0);
    expect(reached.resumedDuringOtherWorkersHold).toBeGreaterThan(0);
    expect(reached.sweptAfterResumeInHold).toBeGreaterThan(0);
    expect(reached.leaseEndedInSweepOfKeptWalk).toBeGreaterThan(0);
    expect(reached.createdDuringHoldResumed).toBeGreaterThan(0);
  },
  propertyTestTimeout(240_000),
);

test("a staged walk left past its day without a hold expires, and the slice is listed again", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  let admitted = 0;
  const holdThird: ReconciliationWorkUnitOptions["admitOwedBatch"] =
    async () => {
      admitted += 1;
      return await Promise.resolve(
        admitted === 3
          ? ({ type: "hold" } as const)
          : ({ type: "run", gapMs: 0 } as const),
      );
    };
  let at = NOW;
  const run = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => at,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: holdThird,
    });
  expect(await run()).toMatchObject({ type: "yielded" });
  const staged = await activeWalk(sourceId);
  expect(staged).toBeDefined();
  const listedBefore = listed.length;
  at = new Date((staged?.expiresAt.getTime() ?? 0) + 60_000);
  // A day on, the written rows' retry and the new day's tip may come first;
  // the slice's own next walk lists it afresh, since the staged proof
  // expired.
  let settledAt: number | undefined;
  for (let turn = 0; turn < 4 && settledAt === undefined; turn += 1) {
    // db-await-in-loop: one turn of the source after another
    const outcome = await run();
    if (outcome.type === "worked" && outcome.summary.slice === day(0)) {
      settledAt = turn;
    }
  }
  expect(settledAt).toBeDefined();
  expect(
    listed.slice(listedBefore).filter(({ slice }) => slice === day(0)).length,
  ).toBeGreaterThan(0);
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(await itemStates(sourceId)).toHaveLength(30);
});

test("a multi-page tip that does not finish in one turn keeps the listing slot, and the other tip waits its turn", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  // The other tip is due too, but was checked more recently than today's,
  // which was never walked.
  await db
    .update(caseLawCoverageSlices)
    .set({ checkedAt: addUtcDays(NOW, -2) })
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, day(-1)),
      ),
    );
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 30, 3),
  };
  let admitted = 0;
  const holdThird: ReconciliationWorkUnitOptions["admitOwedBatch"] =
    async () => {
      admitted += 1;
      return await Promise.resolve(
        admitted === 3
          ? ({ type: "hold" } as const)
          : ({ type: "run", gapMs: 0 } as const),
      );
    };
  const turns: string[] = [];
  for (let turn = 0; turn < 4; turn += 1) {
    // db-await-in-loop: one turn of the source after another
    const outcome = await runUnitWith({
      sourceId,
      reconciliation,
      owedBatchLimits: { rows: 10, bytes: 1024 },
      admitOwedBatch: holdThird,
    });
    turns.push(
      outcome.type === "worked" || outcome.type === "yielded"
        ? `${outcome.type}:${outcome.summary.slice ?? outcome.summary.unit}`
        : outcome.type,
    );
  }
  // Today's tip stages; the rows it wrote take the next turn, since their
  // retry reads no listing; the other tip, though due, reads a listing and
  // waits until today's walk has settled.
  expect(turns).toEqual([
    `yielded:${day(0)}`,
    "worked:parked-retries",
    `worked:${day(0)}`,
    `worked:${day(-1)}`,
  ]);
  expect(
    listed.filter(({ slice }) => slice === day(-1)).length,
  ).toBeGreaterThan(0);
  expect(await activeWalk(sourceId)).toBeUndefined();
});

/**
 * A whole-source backlog slice that owes 30 items over three pages; its last
 * census was the day before, since one today would rest it until tomorrow.
 */
const seedBacklog = async (sourceId: SafeId<"caseLawSource">) => {
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 30,
    collected: 0,
    checkedAt: addUtcDays(NOW, -1),
  });
  for (const offset of [0, -1]) {
    // db-await-in-loop: two fresh tips, so the backlog is the work owed
    await seedSlice({
      sourceId,
      slice: day(offset),
      reported: 0,
      collected: 0,
      checkedAt: NOW,
    });
  }
  return {
    ...stubReconciliation,
    listSlicePage: wideListing(OWED_SLICE, 30, 3),
    wholeSource: {
      slice: OWED_SLICE,
      ingestBudget: 30,
      dailyDocumentRequests: 4000,
      documentRequestsOf: () => 1,
    },
  } satisfies SourceReconciliation;
};

/**
 * Turn 1 writes every owed row of the backlog but its settlement is refused;
 * turn 2 fetches the rows (and parks them, nothing being fetchable), so none
 * is owed when the walk resumes.
 */
const backlogResumedAfterRetries = async (
  sourceId: SafeId<"caseLawSource">,
  reconciliation: SourceReconciliation,
  now: () => Date = () => NOW,
) => {
  const refuse = spyOn(
    reconciliationStore,
    "hasUntrackedListedItem",
  ).mockResolvedValue(true);
  expect(await runUnitWith({ sourceId, reconciliation, now })).toMatchObject({
    type: "yielded",
    summary: { reason: SLICE_WALK_REASON.BACKLOG },
  });
  expect(await itemStates(sourceId)).toHaveLength(30);
  // Refused after writing every row: progress, so the walk stays staged and
  // the request day stays open.
  expect(await activeWalk(sourceId)).toBeDefined();
  expect((await wholeSourceSpend(sourceId, OWED_SLICE))?.requests ?? 0).toBe(0);
  refuse.mockRestore();
  expect(await runUnitWith({ sourceId, reconciliation, now })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(
    (await itemStates(sourceId)).filter(
      ({ status }) => status === RECONCILIATION_ITEM_STATUS.OWED,
    ),
  ).toEqual([]);
  expect(await activeWalk(sourceId)).toBeDefined();
};

test("a resumed backlog walk's census rests the backlog for the day and leaves its requests to the due retries", async () => {
  const sourceId = await seedSource();
  const reconciliation = await seedBacklog(sourceId);
  // Early in a UTC day, so the parked rows come due again the same day.
  let at = new Date(`${toUtcDateString(NOW)}T01:00:00.000Z`);
  await backlogResumedAfterRetries(sourceId, reconciliation, () => at);
  const spentBefore =
    (await wholeSourceSpend(sourceId, OWED_SLICE))?.requests ?? 0;
  expect(spentBefore).toBeLessThan(4000);
  expect(
    await runUnitWith({ sourceId, reconciliation, now: () => at }),
  ).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, reason: SLICE_WALK_REASON.BACKLOG },
  });
  expect(await activeWalk(sourceId)).toBeUndefined();
  // The census spends nothing: the day's requests are what retries spent.
  expect((await wholeSourceSpend(sourceId, OWED_SLICE))?.requests ?? 0).toBe(
    spentBefore,
  );
  // The parked rows come due the same day and take their retry turn; the
  // backlog, listed today, is not listed again.
  const [firstDue] = await db
    .select({ at: caseLawReconciliationItems.nextAttemptAt })
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId))
    .orderBy(caseLawReconciliationItems.nextAttemptAt)
    .limit(1);
  const due = firstDue?.at ?? panic("Expected a parked row");
  expect(toUtcDateString(due)).toBe(toUtcDateString(at));
  const listedBefore = listed.length;
  at = due;
  expect(
    await runUnitWith({ sourceId, reconciliation, now: () => at }),
  ).toMatchObject({ type: "worked", summary: { unit: "parked-retries" } });
  expect(listed.length).toBe(listedBefore);
  const [coverage] = await db
    .select({
      reported: caseLawCoverageSlices.reported,
      walkError: caseLawCoverageSlices.walkError,
    })
    .from(caseLawCoverageSlices)
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, OWED_SLICE),
      ),
    );
  expect(coverage).toEqual({ reported: 30, walkError: null });
});

test("a refused settlement leaves the request day open, and refused again without progress gives the slot back", async () => {
  const sourceId = await seedSource();
  const reconciliation = await seedBacklog(sourceId);
  await backlogResumedAfterRetries(sourceId, reconciliation);
  const spentBefore =
    (await wholeSourceSpend(sourceId, OWED_SLICE))?.requests ?? 0;
  spyOn(reconciliationStore, "hasUntrackedListedItem").mockResolvedValue(true);
  // The resumed walk has nothing left to write, and its settlement is
  // refused again: no progress, so it gives the slot back and the slice
  // stays owed, recorded as failed.
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "yielded",
    summary: { slice: OWED_SLICE },
  });
  mock.restore();
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect((await wholeSourceSpend(sourceId, OWED_SLICE))?.requests ?? 0).toBe(
    spentBefore,
  );
  const [coverage] = await db
    .select({
      reported: caseLawCoverageSlices.reported,
      collected: caseLawCoverageSlices.collected,
      walkError: caseLawCoverageSlices.walkError,
    })
    .from(caseLawCoverageSlices)
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, OWED_SLICE),
      ),
    );
  expect(coverage).toEqual({
    reported: 30,
    collected: 0,
    walkError: "settlement-refused",
  });
});

test("a short slice whose gap is all owed items is not listed again while they wait", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  for (const key of DOCUMENT_KEYS) {
    // db-await-in-loop: two fixture rows
    await seedItem(sourceId, key, {
      status: RECONCILIATION_ITEM_STATUS.OWED,
      attempts: 0,
      // Not due yet, so the turn has no fetching to do either.
      nextAttemptAt: addUtcDays(NOW, 1),
    });
  }
  const outcome = await runUnitWith({ sourceId });
  expect(outcome).not.toMatchObject({ summary: { slice: OWED_SLICE } });
  expect(listed.filter(({ slice }) => slice === OWED_SLICE)).toEqual([]);
});

test("a slice with several hundred missing items keeps another tip waiting for its listing turns only", async () => {
  const sourceId = await seedSource();
  await settleHistory(sourceId);
  // Midday, so the hours this walk takes stay inside the fixture's day.
  let at = new Date(`${day(0)}T12:00:00.000Z`);
  const pages = 4;
  // A page read takes 43 % of the turn's work window: with the five-minute
  // page timeout reserved, a turn reads two pages.
  const pageMs = RECONCILIATION_INGEST_BUDGET_MS * 0.43;
  const pagesPerTurn = 2;
  const listingTurns = Math.ceil((2 * pages) / pagesPerTurn);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 600, pages, () => {
      at = new Date(at.getTime() + pageMs);
    }),
  };
  const other = tipCandidateKey(day(-1));
  const now = () => at;
  const plans: DrainPlan[] = [];
  const onPlan = (plan: DrainPlan) => {
    plans.push(plan);
  };
  let blockedTurns = 0;
  let listedAtTurn: number | undefined;
  let buildsBeforeOther = 0;
  for (let turn = 1; listedAtTurn === undefined; turn += 1) {
    expect(turn).toBeLessThanOrEqual(listingTurns + 3);
    plans.length = 0;
    // db-await-in-loop: one engine turn at a time, as the runner takes them
    await runUnitWith({ sourceId, reconciliation, now, onPlan });
    if (plans.some(({ blocked }) => blocked.includes(other))) {
      blockedTurns += 1;
    }
    if (listed.some(({ slice }) => slice === day(-1))) {
      listedAtTurn = turn;
      buildsBeforeOther = builds.length;
    }
    at = new Date(at.getTime() + 60_000);
  }
  expect(blockedTurns).toBeLessThanOrEqual(listingTurns);
  // After the listing, the other tip waits one rotation at most: the owed
  // items take turns beside it, not before it.
  expect(listedAtTurn).toBeLessThanOrEqual(listingTurns + 2);
  expect(buildsBeforeOther).toBeLessThanOrEqual(50);
  expect(
    (await itemStates(sourceId)).filter(
      ({ status }) => status === RECONCILIATION_ITEM_STATUS.OWED,
    ).length,
  ).toBeGreaterThanOrEqual(550);
});

test("a staged walk of a spent whole-source day gives its slot back to the next turn", async () => {
  const sourceId = await seedSource();
  await db.insert(caseLawCoverageSlices).values({
    id: createSafeId<"caseLawCoverageSlice">(),
    sourceId,
    slice: OWED_SLICE,
    reported: 5,
    collected: 0,
    checkedAt: addUtcDays(NOW, -2),
    documentRequestDay: day(0),
    documentRequests: 10,
  });
  const walkId = createSafeId<"caseLawReconciliationWalk">();
  await db.insert(caseLawReconciliationWalks).values({
    id: walkId,
    sourceId,
    reason: SLICE_WALK_REASON.BACKLOG,
    slice: OWED_SLICE,
    readerRevision: "owed:engine-fixture",
    observedAt: NOW,
    expiresAt: addUtcDays(NOW, 1),
    phase: "listing",
    pagesDone: 1,
    totalPages: 2,
    appliedThrough: 0,
  });
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    wholeSource: {
      slice: OWED_SLICE,
      ingestBudget: 1,
      dailyDocumentRequests: 10,
      documentRequestsOf: () => 1,
    },
  };
  // The tip takes the turn the spent walk can no longer use, and lists.
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { slice: day(0) },
  });
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(listed.map(({ slice }) => slice)).toContain(day(0));
  expect(listed.map(({ slice }) => slice)).not.toContain(OWED_SLICE);
});

test("a failed walk gives its slot back in the transaction that records the failure", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  let pagesRead = 0;
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async (options) => {
      pagesRead += 1;
      if (pagesRead === 2) {
        throw new AdapterFetchError({
          message: "listing refused",
          adapterKey: "engine-fixture",
          cursor: options.slice,
        });
      }
      return await Promise.resolve({ items: [], totalPages: 2 });
    },
  };
  // A failure record that does not land leaves the walk staged too: the slot
  // is never free while the slice still reads as unfailed.
  const record = spyOn(
    coverageLedger,
    "recordSliceWalkFailure",
  ).mockRejectedValueOnce(new Error("ledger write failed"));
  expect(
    await rejectionOf(runUnitWith({ sourceId, reconciliation })),
  ).toMatchObject({ message: "ledger write failed" });
  expect(await activeWalk(sourceId)).toMatchObject({ slice: day(0) });
  record.mockRestore();

  pagesRead = 0;
  await db
    .delete(caseLawReconciliationWalks)
    .where(eq(caseLawReconciliationWalks.sourceId, sourceId));
  expect(
    await rejectionOf(runUnitWith({ sourceId, reconciliation })),
  ).toMatchObject({ message: "listing refused" });
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(await ledgerRow(sourceId, day(0))).toMatchObject({
    walkError: expect.stringContaining("listing refused"),
  });
});

test("an initial whole-source walk counts coverage without a request, and the due-retry turn reserves one per fetch", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation = {
    ...stubReconciliation,
    wholeSource: {
      slice: day(0),
      ingestBudget: 1,
      dailyDocumentRequests: 10,
      documentRequestsOf: () => 1,
    },
  };
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { slice: day(0), scheduled: 2, parked: 0 },
  });
  expect(await wholeSourceSpend(sourceId, day(0))).toEqual({
    day: null,
    requests: null,
  });
  expect(await ledgerRow(sourceId, day(0))).toMatchObject({
    reported: 2,
    collected: 0,
    walkError: null,
  });
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", parked: 2 },
  });
  expect(await wholeSourceSpend(sourceId, day(0))).toEqual({
    day: toUtcDateString(NOW),
    requests: 2,
  });
  expect(await ledgerRow(sourceId, day(0))).toMatchObject({
    reported: 2,
    collected: 0,
    walkError: null,
  });
});

test("a revision-aware retry can use the single walk after a tip expires", async () => {
  const sourceId = await seedSource();
  const rows = [hudocListing("001-181820"), hudocListing("001-181821")];
  const retry = hudocListing("001-181822");
  const walk = hudocReviewWalk(rows);
  const retryWalk = hudocReviewWalk([retry]);
  const reconciliation: SourceReconciliation = {
    ...walk,
    // Every listing is two pages, so the tip's walk is staged and the
    // retry's verification needs the staging slot too.
    listSlicePage: async (options) => {
      const page = await (
        options.slice === OWED_SLICE ? retryWalk : walk
      ).listSlicePage(options);
      return {
        ...page,
        totalPages: 2,
        items: options.page === 0 ? page.items : [],
      };
    },
    buildDecision: async () => ({ type: "unkeyable" }),
  };
  // A governor hold before the first owed batch leaves the tip's walk staged.
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      admitOwedBatch: async () =>
        await Promise.resolve({ type: "hold" } as const),
    }),
  ).toMatchObject({
    type: "yielded",
  });
  expect(await activeWalk(sourceId)).toMatchObject({ slice: day(0) });
  await seedItem(sourceId, `document:${retry.columns.itemid}`, {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: NOW,
    payload: retry,
  });
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => addUtcDays(NOW, 1),
    }),
  ).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", terminal: 1 },
  });
  expect(await activeWalk(sourceId)).toBeUndefined();
});

test("verification can paginate without losing the single-page owed order", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: async (options) => {
      const firstPass = listed.length === 0;
      const response = await stubReconciliation.listSlicePage(options);
      return firstPass
        ? response
        : {
            totalPages: 2,
            items: response.items
              .toReversed()
              .slice(options.page, options.page + 1),
          };
    },
  };
  // The walk owes the items in the first pass's order and fetches none.
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { slice: day(0), scheduled: 2 },
  });
  expect(listed).toHaveLength(3);
  expect(builds).toEqual([]);
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(listed).toHaveLength(3);
  expect(builds).toEqual(LISTING_ITEMS);
});

test(
  "publisher holds silence every request and leave reachable listed items within a bounded drain",
  async () => {
    const adapterKey = ADAPTER_KEYS.PL_SN;
    const served = async (fetchStage: "document" | "listing") => {
      testFetchState.set(asFetchMock(async () => Response.json({})));
      try {
        const response = await fetchPublisher("https://sn.pl/fixture", {
          adapterKey,
          fetchStage,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
        });
        await response.json();
      } finally {
        testFetchState.restore();
      }
    };
    await assertProperty(
      "publisher holds silence every request and leave reachable listed items within a bounded drain",
      fc.property(
        fc.array(
          fc.array(fc.constantFrom("ok", "missing", "once", "always", "slow"), {
            minLength: 1,
            maxLength: 3,
          }),
          { minLength: 1, maxLength: 3 },
        ),
        fc.integer({ min: 1, max: 3 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
        fc.constantFrom(60_000, DAY_IN_MS / 12, 7 * DAY_IN_MS),
        async (slices, budget, restarts, hold) => {
          const sourceId = await seedSource();
          // The listing below the tip window is settled; the property is
          // about the tips, the parked retry and the holds between them.
          await settleHistory(sourceId, day(-slices.length));
          const refusal = await publisherSourceRefusalError({
            adapterKey,
            message: "Publisher declined the request",
          });
          const revised = hold > 60_000;
          if (revised) {
            await seedItem(sourceId, "document:9901", {
              status: RECONCILIATION_ITEM_STATUS.PARKED,
              attempts: 1,
              nextAttemptAt: NOW,
            });
          }
          let at = NOW;
          let until: number | undefined;
          let requests = 0;
          const attempted = new Set<string>();
          const items = slices.flatMap((states, i) =>
            (i === 0 ? ["always", "ok", ...states] : states).map(
              (state, j) => ({
                state,
                slice: day(-i),
                id: String(1001 + i * 10 + j),
              }),
            ),
          );
          const request = () => {
            expect(at.getTime()).toBeGreaterThanOrEqual(until ?? 0);
            requests += 1;
          };
          const attemptedThisTurn = new Set<string>();
          const reconciliation: SourceReconciliation = {
            ...stubReconciliation,
            publisherRefusalHoldMs: hold,
            storedListingRevisionKey: revised ? "revision" : undefined,
            sliceOf: () => day(0),
            tipWindowDays: slices.length,
            listSlicePage: async ({ slice }) => {
              request();
              if (slice === OWED_SLICE) {
                until = at.getTime() + hold;
                throw refusal;
              }
              await served("listing");
              until = undefined;
              return {
                totalPages: 1,
                items: items
                  .filter((item) => item.slice === slice)
                  .map(({ id }) => ({
                    identity: { type: "document", sourceDocumentId: id },
                    payload: id,
                  })),
              };
            },
            buildDecision: async (id) => {
              request();
              const item =
                items.find((row) => row.id === id) ??
                panic("Unknown fixture item");
              const first = !attempted.has(item.id);
              attempted.add(item.id);
              attemptedThisTurn.add(item.id);
              if (item.state === "always" || (first && item.state === "once")) {
                until = at.getTime() + hold;
                throw refusal;
              }
              if (item.state === "slow") {
                // PGlite dates the hold at refusal, even mid-turn.
                at = new Date(at.getTime() + 5000);
                setSystemTime(at);
              }
              if (item.state === "missing") {
                return { type: "detail-unavailable" };
              }
              await served("document");
              until = undefined;
              return {
                type: "built",
                decision: plainDecision(item.id, { revision: item.id }),
              };
            },
          };
          let sliceRetries: SliceRetrySchedule = new Map();
          const run = async (sliceIngestBudget = budget) =>
            await atSystemTime(
              at,
              async () =>
                await runUnitWith({
                  adapterKey,
                  sourceId,
                  reconciliation,
                  sliceRetries,
                  now: () => at,
                  sliceIngestBudget,
                }),
            );
          expect(await rejectionOf(run(0))).toMatchObject({
            message: expect.stringContaining("slice ingest budget"),
          });
          expect(requests).toBe(0);
          // The model behind the bound. Candidates take turns by last attempt,
          // so between two due-retry turns every other candidate takes at
          // most one: each tip (listed again once per hold window when the
          // hold outlasts its staleness) and the history, whose one slice
          // this publisher always refuses and so costs a window per round.
          // A round is therefore at most `slices + 2` turns. Due rows go
          // least recently attempted first, and a refused row is deferred
          // from the refusal, behind every row due then; so a row due behind
          // D others is attempted within D + 1 due-retry turns, whatever the
          // hold length.
          const round = slices.length + 2;
          const waitBound = (ahead: number) => (ahead + 1) * round;
          // The loop cap follows from the same bound: each tip's first walk
          // within a round, then each attempt an item needs (two for a row
          // refused once) behind at most every other row.
          const attemptsNeeded = items.reduce(
            (sum, { state }) => sum + (state === "once" ? 2 : 1),
            0,
          );
          const turnCap =
            slices.length * round +
            attemptsNeeded * waitBound(items.length + 1);
          // Rows that are due and not yet attempted: since which turn, and
          // the bound that applies to them.
          const waiting = new Map<string, { since: number; bound: number }>();
          const trackDueRows = async (turn: number) => {
            const open = await db
              .select({
                id: caseLawReconciliationItems.id,
                key: caseLawReconciliationItems.identityKey,
                next: caseLawReconciliationItems.nextAttemptAt,
              })
              .from(caseLawReconciliationItems)
              .where(
                and(
                  eq(caseLawReconciliationItems.sourceId, sourceId),
                  inArray(caseLawReconciliationItems.status, [
                    RECONCILIATION_ITEM_STATUS.OWED,
                    RECONCILIATION_ITEM_STATUS.PARKED,
                  ]),
                  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- the same due test as the engine's read: both sides are millisecond Dates from the fixture clock
                  lte(caseLawReconciliationItems.nextAttemptAt, at),
                ),
              );
            const order = (row: (typeof open)[number]) =>
              `${String(row.next?.getTime() ?? 0).padStart(16, "0")}:${row.id}`;
            for (const row of open) {
              const id = row.key.replace("document:", "");
              if (!items.some((item) => item.id === id) || waiting.has(id)) {
                continue;
              }
              const ahead = open.filter(
                (other) => order(other) < order(row),
              ).length;
              waiting.set(id, { since: turn, bound: waitBound(ahead) });
            }
          };
          const owed = items.filter(
            ({ state }) => state === "always" || state === "missing",
          );
          const reachable = items.length - owed.length;
          const drained = async () => {
            const [stored] = await db
              .select({ count: sql<number>`count(*)::int` })
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, sourceId));
            const [parkedOwed] = await db
              .select({ count: sql<number>`count(*)::int` })
              .from(caseLawReconciliationItems)
              .where(
                and(
                  eq(caseLawReconciliationItems.sourceId, sourceId),
                  // A walk writes these rows as owed before any attempt; only
                  // a parked row has been tried.
                  eq(
                    caseLawReconciliationItems.status,
                    RECONCILIATION_ITEM_STATUS.PARKED,
                  ),
                  inArray(
                    caseLawReconciliationItems.identityKey,
                    owed.map(({ id }) => `document:${id}`),
                  ),
                ),
              );
            return (
              stored?.count === reachable && parkedOwed?.count === owed.length
            );
          };
          for (let turn = 0; turn < turnCap && !(await drained()); turn += 1) {
            // db-await-in-loop: one read of the due rows per turn
            await trackDueRows(turn);
            attemptedThisTurn.clear();
            if (restarts[turn % restarts.length]) {
              sliceRetries = new Map();
            }
            // The walk planted below is live unless its slice is held after a
            // failure, which discards it.
            const plantedLive =
              hold < DAY_IN_MS &&
              (sliceRetries.get(OWED_SLICE) ?? 0) <= at.getTime();
            // db-await-in-loop: advance one lease and its publisher clock at a time
            const result = await run().catch((error: unknown) => {
              // A refused listing fails its slice, under the same hold.
              expect(error).toBe(refusal);
              return { type: "refused" } as const;
            });
            for (const [id, { since, bound }] of waiting) {
              if (attemptedThisTurn.has(id)) {
                waiting.delete(id);
                continue;
              }
              // A due row not attempted in this turn: its wait so far must
              // stay below the turns it may take.
              if (turn - since + 1 >= bound) {
                panic(
                  `Item ${id} due since turn ${String(since)} is still unattempted after turn ${String(turn)}; its bound is ${String(bound)} turns`,
                );
              }
            }
            if (revised && turn === 0 && hold < DAY_IN_MS) {
              // db-await-in-loop: model a proof left by interruption after the retry hold.
              await db.insert(caseLawReconciliationWalks).values({
                id: createSafeId<"caseLawReconciliationWalk">(),
                sourceId,
                reason: "parked-retries",
                slice: OWED_SLICE,
                readerRevision: readerRevisionOf(adapterKey),
                observedAt: at,
                expiresAt: addUtcDays(at, 1),
                phase: "listing",
                pagesDone: 0,
                totalPages: 1,
                appliedThrough: 0,
              });
            }
            if (revised && turn === 1) {
              // A live staged walk is the parked retries'; while it lasts they
              // are the only work that reads a listing.
              expect(result).toMatchObject({
                summary: plantedLive
                  ? { unit: "parked-retries" }
                  : { slice: day(0) },
              });
            }
            // db-await-in-loop: check both refusal and clearance on the persisted source
            const [source] = await db
              .select({ config: caseLawSources.config })
              .from(caseLawSources)
              .where(eq(caseLawSources.id, sourceId));
            expect(storedPublisherRefusalDeadline(source?.config)).toBe(until);
            if (until !== undefined && until > at.getTime()) {
              const before = requests;
              at = new Date(until - 1);
              // db-await-in-loop: exercise the durable hold on a separate lease
              expect(await run()).toEqual({ type: "idle" });
              expect(requests).toBe(before);
              at = new Date(until);
            } else if (result.type === "idle") {
              // Nothing is due: the clock runs on to the next parked retry.
              // db-await-in-loop: one read per quiet turn
              const next = await nextParkedAttemptAfter(sourceId, at);
              if (next === undefined) {
                break;
              }
              at = next;
            }
          }
          const held = await db
            .select({ id: caseLawDecisions.sourceDocumentId })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId));
          const parked = await db
            .select({
              key: caseLawReconciliationItems.identityKey,
              reason: caseLawReconciliationItems.lastError,
              status: caseLawReconciliationItems.status,
              next: caseLawReconciliationItems.nextAttemptAt,
            })
            .from(caseLawReconciliationItems)
            .where(eq(caseLawReconciliationItems.sourceId, sourceId));
          expect(held.map((row) => String(row.id)).toSorted()).toEqual(
            items
              .filter(({ state }) => state !== "missing" && state !== "always")
              .map(({ id }) => id)
              .toSorted(),
          );
          for (const { id, state } of items) {
            if (state !== "always" && state !== "missing") {
              expect(parked.map(({ key }) => key)).not.toContain(
                `document:${id}`,
              );
            } else {
              expect(parked).toContainEqual({
                key: `document:${id}`,
                status: RECONCILIATION_ITEM_STATUS.PARKED,
                next: expect.any(Date),
                reason:
                  state === "always"
                    ? "publisher-refusal"
                    : "detail-unavailable",
              });
            }
          }
        },
      ),
      {
        numRuns: 12,
        examples: [
          [[["ok"], ["ok"]], 1, [false], 7 * DAY_IN_MS],
          [[["ok"]], 1, [true], DAY_IN_MS / 12],
          [[["always"]], 1, [false], 7 * DAY_IN_MS],
          [[["always", "always", "ok"], ["slow"]], 1, [true], 7 * DAY_IN_MS],
          // Tips listed again after every week-long hold, and the 30-day
          // recheck of the always refused slice joining the rotation.
          [[["once"], ["once"]], 1, [false], 7 * DAY_IN_MS],
        ],
      },
    );
  },
  propertyTestTimeout(60_000),
);

test("every large tip progresses across proof maintenance and fresh schedulers", async () => {
  const sourceId = await seedSource();
  const tips = [day(0), day(-1), day(-2), day(-3)];
  await settleHistory(sourceId, day(-tips.length));
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    tipWindowDays: tips.length,
    sliceOf: () => day(0),
    listSlicePage: async ({ slice }) => ({
      totalPages: 1,
      items: Array.from({ length: 4 }, (_, index) => ({
        identity: { type: "document", sourceDocumentId: slice + index },
        payload: { index },
      })),
    }),
    buildDecision: async () => ({ type: "unkeyable" }),
  };
  // A walk lists, owes and settles in one turn; the due retries share the
  // rotation. Eight daily turns, each after maintenance and under a fresh
  // scheduler, settle every tip and resolve every owed item.
  for (let index = 0; index < 2 * tips.length; index += 1) {
    const at = addUtcDays(NOW, index);
    // db-await-in-loop: maintenance removes the previous proof before each restart
    await expireReconciliationContinuations(
      createIngestionRoleScopedDb(db),
      at,
      null,
    );
    // db-await-in-loop: a fresh scheduler sees only the persisted plan
    expect(
      await runUnitWith({ sourceId, reconciliation, now: () => at }),
    ).toMatchObject({ type: "worked" });
  }
  for (const slice of tips) {
    // db-await-in-loop: every tip's walk finished and certified its coverage
    expect(await ledgerRow(sourceId, slice)).toMatchObject({
      reported: 4,
      walkError: null,
    });
  }
  const states = await itemStates(sourceId);
  expect(states).toHaveLength(4 * tips.length);
  expect(
    states.filter(
      ({ status }) => status !== RECONCILIATION_ITEM_STATUS.TERMINAL,
    ),
  ).toEqual([]);
});

test("a publisher declining both details and listings stays held after every refusal", async () => {
  const sourceId = await seedSource();
  const hold = 60_000;
  let at = NOW;
  const refusal = await publisherSourceRefusalError({
    adapterKey: ADAPTER_KEYS.COE_ECHR,
    message: "Publisher declined the request",
    retryAfter: "60",
  });
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    publisherRefusalHoldMs: hold,
    listSlicePage: async (options) => {
      if (builds.length > 0) {
        listed.push(options);
        throw refusal;
      }
      return await stubReconciliation.listSlicePage(options);
    },
    buildDecision: async (payload) => {
      builds.push(payload);
      throw refusal;
    },
  };
  const run = async () => await runUnitAt(at, { sourceId, reconciliation });
  // Today's walk lists, owes both details and settles without a refusal.
  // The due-retry turn parks the first refused detail, leaving the second
  // owed; yesterday's tip and the history sweep then list, and have their
  // listings refused; the next due-retry turn parks the second detail.
  const expected = [
    {
      type: "worked",
      summary: { slice: day(0), scheduled: 2, parked: 0, deferred: 0 },
    },
    {
      type: "worked",
      summary: { unit: "parked-retries", parked: 1, deferred: 1 },
    },
    refusal,
    refusal,
    {
      type: "worked",
      summary: { unit: "parked-retries", parked: 1, deferred: 0 },
    },
  ];
  for (const [index, outcome] of expected.entries()) {
    const requests = builds.length + listed.length;
    // db-await-in-loop: each refusal must fence the following lease
    const result = await run().catch((error: unknown) => error);
    if (outcome instanceof AdapterFetchError) {
      expect(result).toBe(outcome);
    } else {
      expect(result).toMatchObject(outcome);
    }
    if (index === 0) {
      // Both passes of the listing were served, so no hold follows.
      expect(builds.length + listed.length).toBe(requests + 2);
      continue;
    }
    const held = builds.length + listed.length;
    at = new Date(at.getTime() + hold - 1);
    // db-await-in-loop: observe the lease immediately before reopening
    expect(await run()).toEqual({ type: "idle" });
    expect(builds.length + listed.length).toBe(held);
    at = new Date(at.getTime() + 1);
  }
  // Each refused detail was asked once and waits on its own retry.
  expect(builds).toEqual(LISTING_ITEMS);
  // Both passes of today's listing, then one refused page each for
  // yesterday's tip and the sweep; the due retries read no listing.
  expect(listed.map(({ slice, page }) => [slice, page])).toEqual([
    [day(0), 0],
    [day(0), 0],
    [day(-1), 0],
    [day(-2), 0],
  ]);
  expect(
    await db
      .select({
        status: caseLawReconciliationItems.status,
        lastError: caseLawReconciliationItems.lastError,
      })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
  ).toEqual(
    LISTING_ITEMS.map(() => ({
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      lastError: "publisher-refusal",
    })),
  );
  expect(
    logs.records.some(
      ({ message, attributes }) =>
        message === "case_law.reconciliation.turn_finished" &&
        attributes?.["outcome"] === "idle",
    ),
  ).toBe(true);
});

test.each([
  "[1]",
  '"soon"',
  `{"history": "soon", "tip:${day(0)}": 1e30}`,
  `{"history": -5, "tip:${day(-1)}": 9007199254740993}`,
])(
  "malformed attempt stamps %s order nothing and a due tip can still finish",
  async (stored) => {
    const sourceId = await seedSource();
    await db
      .update(caseLawSources)
      .set({ reconciliationAttempts: sql`${stored}::text::jsonb` })
      .where(eq(caseLawSources.id, sourceId));
    expect(await runUnitWith({ sourceId })).toMatchObject({
      type: "worked",
      summary: { slice: day(0) },
    });
    const [row] = await db
      .select({ attempts: caseLawSources.reconciliationAttempts })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId));
    // The next stamp follows only well-formed ones.
    expect(
      readReconciliationAttempts(row?.attempts).get(tipCandidateKey(day(0))),
    ).toBe(NOW.getTime());
  },
);

test("an unfinished tip that aged out of the window still gets a turn after proof expiry", async () => {
  const sourceId = await seedSource();
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    tipWindowDays: 1,
    buildDecision: async () => ({ type: "unkeyable" }),
  };
  // A governor hold before the first owed batch leaves the tip unfinished.
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => addUtcDays(NOW, -4),
      admitOwedBatch: async () =>
        await Promise.resolve({ type: "hold" } as const),
    }),
  ).toMatchObject({ type: "yielded" });
  await seedFreshTip(sourceId);
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { slice: day(-4), scheduled: 2 },
  });
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", terminal: 2 },
  });
});

test("weekly holds and due retries leave room for the rest of the listing", async () => {
  const sourceId = await seedSource();
  const hold = 7 * DAY_IN_MS;
  let at = NOW;
  const ids = ["1101", "1102", "1103", "1104"];
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    publisherRefusalHoldMs: hold,
    sliceOf: () => day(0),
    firstSlice: day(0),
    tipWindowDays: 1,
    previousSlice: () => null,
    listSlicePage: async () => ({
      totalPages: 1,
      items: ids.map((id) => ({
        identity: { type: "document", sourceDocumentId: id },
        payload: id,
      })),
    }),
    buildDecision: async (id) => {
      builds.push(id);
      if (id === "1104") {
        return { type: "built", decision: plainDecision(id) };
      }
      throw await publisherSourceRefusalError({
        adapterKey: ADAPTER_KEYS.COE_ECHR,
        message: "Publisher declined the document request",
      });
    },
  };
  const now = () => at;
  for (let turn = 0; turn < 20 && !builds.includes("1104"); turn += 1) {
    const before = builds.length;
    // db-await-in-loop: advance only after a detail refusal, past both proof expiry and retry deadlines
    await atSystemTime(
      at,
      async () => await runUnitWith({ sourceId, reconciliation, now }),
    );
    if (builds.length > before) {
      at = new Date(at.getTime() + hold);
    }
  }
  expect(builds).toContain("1104");
  expect(
    await db
      .select({ id: caseLawDecisions.sourceDocumentId })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId)),
  ).toEqual([{ id: "1104" }]);
});

test.each([true, false])(
  "removal checkpoint follows its control beside attempt bookkeeping (enabled %s)",
  async (enabled) => {
    const sourceId = await seedSource(REMOVALS_ENABLED_CONFIG);
    await seedDecision({
      sourceId,
      caseNumber: "8 C 42/2024",
      sourceDocumentId: "1172",
      isListingOnly: false,
    });
    let probes = 0;
    const result = await reconcilePublisherRemovals({
      publisherGate: getPublisherRequestGate(),
      sourceId,
      scopedDb,
      signal: AbortSignal.timeout(10_000),
      probe: publisherRemovalProbe(async () => {
        probes++;
        // Reconciliation records its attempts in their own column; only a
        // change to the control itself contends the checkpoint.
        await db
          .update(caseLawSources)
          .set({
            reconciliationAttempts: { history: NOW.getTime() },
            ...(enabled ? {} : { config: {} }),
          })
          .where(eq(caseLawSources.id, sourceId));
        return { type: "present", value: null };
      }),
    });
    expect(probes).toBe(1);
    expect(result.unwrap().type).toBe(enabled ? "complete" : "contended");
  },
);

type DrainItemState = "ok" | "missing" | "once" | "always";
type DrainPublisher =
  | { kind: "worked" | "yielded" | "failed" }
  | { kind: "refused"; holdMs: number; atRequest: number }
  // Another worker takes the source's lease at this request.
  | { kind: "lease-lost"; atRequest: number };
type DrainPlan = Parameters<NonNullable<RunUnitOptions["onPlan"]>>[0];
type DrainCommand =
  | { type: "turn"; publisher: DrainPublisher }
  | { type: "restart" | "late-item" | "new-tip" | "aged-tip" };

/** The holds a publisher asks for: shorter than a turn, hours, a week. */
const DRAIN_HOLDS = [60_000, DAY_IN_MS / 12, 7 * DAY_IN_MS] as const;
const DRAIN_TURN_GAP_MS = 10 * 60_000;
/** The longest park backoff, plus a day for the stale tips to be re-walked. */
const DRAIN_QUIET_MS = 8 * DAY_IN_MS;
/** A guard against a loop that never reaches the end of the quiet phase. */
const DRAIN_QUIET_TURN_CAP = 600;

const drainItemState = fc.constantFrom<DrainItemState>(
  "ok",
  "missing",
  "once",
  "always",
);
const drainCommand: fc.Arbitrary<DrainCommand> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc
      .constantFrom<"worked" | "yielded" | "failed">(
        "worked",
        "yielded",
        "yielded",
        "failed",
      )
      .map((kind) => ({ type: "turn" as const, publisher: { kind } })),
  },
  {
    weight: 2,
    arbitrary: fc
      .record({
        holdMs: fc.constantFrom(...DRAIN_HOLDS),
        atRequest: fc.integer({ min: 0, max: 2 }),
      })
      .map(({ holdMs, atRequest }) => ({
        type: "turn" as const,
        publisher: { kind: "refused" as const, holdMs, atRequest },
      })),
  },
  {
    weight: 3,
    arbitrary: fc.integer({ min: 0, max: 2 }).map((atRequest) => ({
      type: "turn" as const,
      publisher: { kind: "lease-lost" as const, atRequest },
    })),
  },
  {
    weight: 2,
    arbitrary: fc
      .constantFrom<"restart" | "late-item" | "new-tip" | "aged-tip">(
        "restart",
        "late-item",
        "new-tip",
        "aged-tip",
      )
      .map((type) => ({ type })),
  },
);

/**
 * One source's listings: items per tip day from the oldest upward, the
 * history slice, the parked retry and the textless rows.
 */
type DrainSourceData = readonly [
  readonly (readonly DrainItemState[])[],
  readonly DrainItemState[],
  DrainItemState,
  readonly DrainItemState[],
];
const drainRetryState = fc.constantFrom<DrainItemState>(
  "ok",
  "missing",
  "once",
);
const drainSourceData: fc.Arbitrary<DrainSourceData> = fc.tuple(
  // Days past the clock enter the window as it moves.
  fc.array(fc.array(drainItemState, { maxLength: 3 }), {
    minLength: 1,
    maxLength: 6,
  }),
  fc.array(drainItemState, { maxLength: 2 }),
  drainRetryState,
  fc.array(drainRetryState, { maxLength: 2 }),
);

const worked = (): DrainCommand => ({
  type: "turn",
  publisher: { kind: "worked" },
});
const yielded = (): DrainCommand => ({
  type: "turn",
  publisher: { kind: "yielded" },
});

test(
  "each owed candidate takes its turn, no request falls inside a hold and no owed work is lost",
  async () => {
    await assertProperty(
      "each owed candidate takes its turn, no request falls inside a hold and no owed work is lost",
      fc.property(
        fc.integer({ min: 1, max: 3 }),
        // Listed items per day, from the oldest tip upward: days past the
        // clock enter the window as it moves.
        fc.array(fc.array(drainItemState, { maxLength: 3 }), {
          minLength: 1,
          maxLength: 6,
        }),
        fc.array(drainItemState, { maxLength: 2 }),
        drainRetryState,
        fc.array(drainRetryState, { maxLength: 2 }),
        fc.array(drainCommand, { minLength: 1, maxLength: 10 }),
        // Pages in each listing pass, up to five.
        fc.integer({ min: 1, max: 5 }),
        // A second source with its own listings, turning beside the first
        // under the same clock, publisher answers and restarts.
        drainSourceData,
        async (
          window,
          firstDays,
          firstHistory,
          firstParked,
          firstTextless,
          commands,
          pages,
          second,
        ) => {
          let at = NOW;
          let publisher: DrainPublisher = { kind: "worked" };
          const refusals = new Map(
            await Promise.all(
              DRAIN_HOLDS.map(
                async (holdMs) =>
                  [
                    holdMs,
                    await publisherSourceRefusalError({
                      adapterKey: ADAPTER_KEYS.COE_ECHR,
                      message: "Publisher declined the request",
                      retryAfter: String(holdMs / 1000),
                    }),
                  ] as const,
              ),
            ),
          );
          const failure = new AdapterFetchError({
            message: "listing failed",
            adapterKey: "engine-fixture",
            cursor: "fixture",
          });
          // Each source's fixture ids start at its own base, so the two
          // sources never share a document.
          const drainSource = async (
            base: number,
            [days, history, parkedState, textless]: DrainSourceData,
          ) => {
            const sourceId = await seedSource();
            const items = days.flatMap((states, i) =>
              states.map((state, j) => ({
                id: String(base + 1000 + i * 10 + j),
                slice: day(i - (window - 1)),
                state,
              })),
            );
            const historySlice = day(-window - 1);
            items.push(
              ...history.map((state, j) => ({
                id: String(base + 8000 + j),
                slice: historySlice,
                state,
              })),
            );
            if (history.length > 0) {
              await seedSlice({
                sourceId,
                slice: historySlice,
                reported: history.length,
                collected: 0,
                checkedAt: addUtcDays(NOW, -2),
              });
            }
            await settleHistory(sourceId, day(-window));
            const parkedId = String(base + 9901);
            await seedItem(sourceId, `document:${parkedId}`, {
              status: RECONCILIATION_ITEM_STATUS.PARKED,
              attempts: 1,
              nextAttemptAt: NOW,
              payload: parkedId,
            });
            const textlessIds = textless.map((_, k) => String(base + 7001 + k));
            for (const id of textlessIds) {
              // db-await-in-loop: at most two fixture rows
              await db.insert(caseLawDecisions).values({
                id: createSafeId<"caseLawDecision">(),
                sourceId,
                caseNumber: `T-${id}`,
                sourceDocumentId: id,
                court: FIXTURE_COURT,
                country: "CZE",
                language: FIXTURE_LANGUAGE,
                metadata: {
                  ...storedMetadata(true),
                  documentAbsence: "unread",
                },
                sourceRaw: id,
                updatedAt: addUtcDays(NOW, -8),
              });
            }
            const pagesOf = (slice: string) =>
              Math.max(
                1,
                Math.min(
                  pages,
                  items.filter((item) => item.slice === slice).length,
                ),
              );
            const stateOf = (id: string): DrainItemState =>
              id === parkedId
                ? parkedState
                : (items.find((item) => item.id === id)?.state ??
                  textless[textlessIds.indexOf(id)] ??
                  panic(`Unknown fixture item ${id}`));

            let until = 0;
            let turnRequests = 0;
            let leaseLosses = 0;
            // The plans of the current turn: the turn plans once.
            const plans: DrainPlan[] = [];
            let lateItems = 0;
            let sliceRetries: SliceRetrySchedule = new Map();
            const refusedOnce = new Set<string>();
            const served = new Set<string>();
            const servedThisTurn = new Set<string>();
            // A late item is owed once a listing has shown it; until then only
            // the settled recheck can find it.
            const listedIds = new Set<string>();
            const lateIds = new Set<string>();
            const textlessDone = new Set<string>();
            // For each due candidate still waiting, the candidates that went
            // before it since its own last turn.
            const waiting = new Map<string, Set<string>>();
            // For each candidate kept from listing, the walk it waits behind
            // and for how many turns.
            const blockedBehind = new Map<
              string,
              { walkId: string; turns: number }
            >();
            const violations: string[] = [];

            const refuse = (holdMs: number) => {
              until = Math.max(until, at.getTime() + Math.max(60_000, holdMs));
              return refusals.get(holdMs) ?? panic("Unknown fixture hold");
            };
            const request = async (kind: "listing" | "detail") => {
              if (at.getTime() < until) {
                violations.push(`${kind} request inside a hold`);
              }
              const index = turnRequests;
              turnRequests += 1;
              if (
                publisher.kind === "refused" &&
                index === publisher.atRequest
              ) {
                throw refuse(publisher.holdMs);
              }
              if (
                publisher.kind === "lease-lost" &&
                index === publisher.atRequest
              ) {
                leaseLosses += 1;
                await db
                  .update(caseLawSources)
                  .set({
                    ingestionLeaseToken:
                      createSafeId<"caseLawSourceIngestionLease">(),
                    // Expired on the database clock, which the lease reads.
                    ingestionLeaseExpiresAt: addUtcDays(NOW, -1),
                  })
                  .where(eq(caseLawSources.id, sourceId));
              }
              if (publisher.kind === "failed" && kind === "listing") {
                throw failure;
              }
            };
            const answer = (id: string): ReconciliationBuildOutcome => {
              const state = stateOf(id);
              if (
                state === "always" ||
                (state === "once" && !refusedOnce.has(id))
              ) {
                refusedOnce.add(id);
                throw refuse(60_000);
              }
              return state === "missing"
                ? { type: "detail-unavailable" }
                : {
                    type: "built",
                    decision: plainDecision(id, { revision: id }),
                  };
            };
            const reconciliation: SourceReconciliation = {
              ...stubReconciliation,
              publisherRefusalHoldMs: 60_000,
              tipWindowDays: window,
              nextSlice: (slice) => {
                const next = stepDay(slice, 1);
                return next > toUtcDateString(at) ? null : next;
              },
              listSlicePage: async ({ slice, page }) => {
                // No page is asked for that is then thrown away: while a walk
                // is staged only its own slice lists, at the walk's next page.
                const walk = await activeWalk(sourceId);
                if (walk !== undefined) {
                  const next =
                    walk.phase === "listing" &&
                    walk.pagesDone === walk.totalPages
                      ? 0
                      : walk.pagesDone;
                  if (walk.slice !== slice) {
                    violations.push(`${slice} listed beside ${walk.slice}`);
                  } else if (page !== next) {
                    violations.push(`${slice} page ${page} listed again`);
                  }
                }
                await request("listing");
                if (publisher.kind === "yielded") {
                  // A slow publisher: two pages fill a turn's work window, so
                  // a longer listing takes several turns.
                  at = new Date(
                    at.getTime() + RECONCILIATION_INGEST_BUDGET_MS * 0.43,
                  );
                }
                const ofSlice = items.filter((item) => item.slice === slice);
                const totalPages = pagesOf(slice);
                const onPage = ofSlice.filter(
                  (_, i) => i % totalPages === page,
                );
                for (const { id } of onPage) {
                  listedIds.add(id);
                }
                return {
                  totalPages,
                  items: onPage.map(({ id }) => ({
                    identity: { type: "document", sourceDocumentId: id },
                    payload: id,
                  })),
                };
              },
              buildDecision: async (payload) => {
                const id = String(payload);
                served.add(id);
                servedThisTurn.add(id);
                await request("detail");
                return answer(id);
              },
              textlessHeldRecheck: {
                metadataKey: "documentAbsence",
                values: ["unread"],
                minimumAgeDays: 7,
                perWorkUnitLimit: 1,
                buildDecisionFromStored: async (stored) => {
                  const id =
                    stored.sourceDocumentId ?? panic("Expected a fixture id");
                  servedThisTurn.add(id);
                  await request("detail");
                  const built = answer(id);
                  textlessDone.add(id);
                  return built;
                },
              },
            };
            const onPlan: NonNullable<RunUnitOptions["onPlan"]> = (planned) => {
              plans.push(planned);
            };
            // Applied after the turn: a turn idled by a publisher hold is no
            // one's turn. One whose lease was lost still counts as its
            // candidate's attempt, which is stamped before any request, but
            // moves no walk on.
            const recordPlan = (
              { candidate, due, blocked }: DrainPlan,
              walk: Awaited<ReturnType<typeof activeWalk>>,
              leaseLost: boolean,
            ) => {
              // A candidate kept from listing waits behind one walk for at most
              // the walk's listing turns, however many items it lists: each of
              // the owner's turns reads a page, and the work that reads no
              // listing (the due retries, the textless rechecks) may precede
              // each of them.
              for (const key of leaseLost ? [] : blocked) {
                if (walk === undefined) {
                  violations.push(
                    `${key} kept from listing with no walk staged`,
                  );
                  continue;
                }
                const previous = blockedBehind.get(key);
                const turns =
                  previous?.walkId === walk.id ? previous.turns + 1 : 1;
                blockedBehind.set(key, { walkId: walk.id, turns });
                const walkTurns = 2 * pagesOf(walk.slice) + 2;
                if (turns > walkTurns * 3) {
                  violations.push(
                    `${key} waited ${turns} turns behind one walk`,
                  );
                }
              }
              for (const key of blockedBehind.keys()) {
                if (!leaseLost && !blocked.includes(key)) {
                  blockedBehind.delete(key);
                }
              }
              if (
                due.length > 0 &&
                (candidate === undefined || !due.includes(candidate))
              ) {
                violations.push(
                  `${String(candidate)} chosen from ${due.join(", ")}`,
                );
              }
              if (candidate === undefined) {
                return;
              }
              for (const key of due) {
                if (key === candidate) {
                  continue;
                }
                const before: Set<string> = waiting.get(key) ?? new Set();
                if (before.has(candidate)) {
                  violations.push(`${candidate} went before ${key} twice`);
                }
                before.add(candidate);
                waiting.set(key, before);
              }
              waiting.delete(candidate);
            };
            const accounted = async () => {
              const [stored, rows] = await Promise.all([
                db
                  .select({ id: caseLawDecisions.sourceDocumentId })
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.sourceId, sourceId)),
                db
                  .select({
                    key: caseLawReconciliationItems.identityKey,
                    reason: caseLawReconciliationItems.lastError,
                    status: caseLawReconciliationItems.status,
                  })
                  .from(caseLawReconciliationItems)
                  .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
              ]);
              return {
                stored: new Set(stored.map(({ id }) => id)),
                rows: new Map(rows.map((row) => [row.key, row])),
              };
            };
            const turn = async () => {
              turnRequests = 0;
              const lossesBefore = leaseLosses;
              plans.length = 0;
              servedThisTurn.clear();
              const held = at.getTime() < until;
              // The turn plans its tip window once, on its starting clock; a
              // slow listing can carry the clock past midnight meanwhile.
              const startedAt = at;
              const walk = await activeWalk(sourceId);
              const result = await atSystemTime(
                at,
                async () =>
                  await runUnitWith({
                    sourceId,
                    reconciliation,
                    sliceRetries,
                    now: () => at,
                    // Bounds each due-retry turn; a walk fetches nothing.
                    sliceIngestBudget: publisher.kind === "yielded" ? 1 : 50,
                    onPlan,
                  }),
              ).catch((error: unknown) => {
                if (
                  error === failure ||
                  [...refusals.values()].some((refusal) => refusal === error)
                ) {
                  return { type: "rejected" } as const;
                }
                throw error;
              });
              if (held) {
                expect(violations).toEqual([]);
                expect({ result, turnRequests }).toEqual({
                  result: { type: "idle" },
                  turnRequests: 0,
                });
                return result;
              }
              const { stored, rows } = await accounted();
              expect(plans.length).toBeLessThanOrEqual(1);
              const plan = plans.at(0);
              const leaseLost = leaseLosses > lossesBefore;
              if (plan !== undefined) {
                recordPlan(plan, walk, leaseLost);
              }
              if (leaseLost) {
                // The worker that lost its lease writes nothing more; what it
                // was building stays owed to the next one.
                expect(violations).toEqual([]);
                for (const id of servedThisTurn) {
                  textlessDone.delete(id);
                  if (!stored.has(id) && !rows.has(`document:${id}`)) {
                    served.delete(id);
                  }
                }
                return result;
              }
              expect(violations).toEqual([]);
              // Every item a build was asked for is stored or parked, and every
              // tip in the window has its ledger row, except a tip that this
              // turn kept from listing behind the staged walk.
              expect(
                [...served].filter(
                  (id) => !stored.has(id) && !rows.has(`document:${id}`),
                ),
              ).toEqual([]);
              const kept = new Set(plan?.blocked);
              const tips = tipWindowSlices(reconciliation, startedAt).filter(
                (slice) => !kept.has(tipCandidateKey(slice)),
              );
              const ledger = await db
                .select({ slice: caseLawCoverageSlices.slice })
                .from(caseLawCoverageSlices)
                .where(
                  and(
                    eq(caseLawCoverageSlices.sourceId, sourceId),
                    inArray(caseLawCoverageSlices.slice, tips),
                  ),
                );
              expect(ledger.map(({ slice }) => slice).toSorted()).toEqual(
                tips.toSorted(),
              );
              return result;
            };
            const lateItem = () => {
              const id = String(base + 5000 + lateItems);
              items.push({ id, slice: toUtcDateString(at), state: "ok" });
              lateIds.add(id);
              lateItems += 1;
            };
            const verify = async () => {
              const { stored, rows } = await accounted();
              // Every listed item, on whichever page, is stored or parked.
              expect(
                [...listedIds].filter(
                  (id) =>
                    !stored.has(id) &&
                    rows.get(`document:${id}`)?.status !==
                      RECONCILIATION_ITEM_STATUS.PARKED,
                ),
              ).toEqual([]);
              const lastDay = toUtcDateString(at);
              const lost = [
                ...items.filter(
                  ({ id, slice }) =>
                    slice <= lastDay && (!lateIds.has(id) || listedIds.has(id)),
                ),
                { id: parkedId, state: parkedState },
              ].filter(({ id, state }) => {
                if (state === "ok" || state === "once") {
                  return !stored.has(id);
                }
                const row = rows.get(`document:${id}`);
                return !(
                  row?.status === RECONCILIATION_ITEM_STATUS.PARKED &&
                  row.reason ===
                    (state === "always"
                      ? "publisher-refusal"
                      : "detail-unavailable")
                );
              });
              expect(lost).toEqual([]);
              // A refused recheck waits for the next seven-day cycle, so a row not
              // yet answered must at least have been tried within the last one.
              const rechecked = await db
                .select({
                  id: caseLawDecisions.sourceDocumentId,
                  at: caseLawDecisions.textlessDetailRecheckedAt,
                })
                .from(caseLawDecisions)
                .where(
                  and(
                    eq(caseLawDecisions.sourceId, sourceId),
                    inArray(
                      caseLawDecisions.sourceDocumentId,
                      textlessIds.filter((id) => !textlessDone.has(id)),
                    ),
                  ),
                );
              expect(
                rechecked.filter(
                  (row) =>
                    row.at === null ||
                    row.at.getTime() < at.getTime() - 7 * DAY_IN_MS,
                ),
              ).toEqual([]);
            };
            return {
              sourceId,
              turn,
              lateItem,
              verify,
              heldUntil: () => until,
              restart: () => {
                sliceRetries = new Map();
              },
            };
          };

          const sources = [
            await drainSource(0, [
              firstDays,
              firstHistory,
              firstParked,
              firstTextless,
            ]),
            await drainSource(20_000, second),
          ];
          for (const command of commands) {
            if (command.type === "turn") {
              at = new Date(at.getTime() + DRAIN_TURN_GAP_MS);
              publisher = command.publisher;
              for (const source of sources) {
                // db-await-in-loop: one engine turn per source and command
                await source.turn();
              }
            } else if (command.type === "restart") {
              for (const source of sources) {
                source.restart();
              }
              // db-await-in-loop: one sweep per restart
              await expireReconciliationContinuations(
                createIngestionRoleScopedDb(db),
                at,
                null,
              );
            } else if (command.type === "late-item") {
              for (const source of sources) {
                source.lateItem();
              }
            } else {
              at = addUtcDays(at, command.type === "new-tip" ? 1 : window);
            }
          }

          // A quiet publisher: everything owed is stored or parked with its
          // reason before the longest backoff has run out twice over.
          publisher = { kind: "worked" };
          at = new Date(
            Math.max(at.getTime(), ...sources.map((s) => s.heldUntil())),
          );
          const quietEnd = at.getTime() + DRAIN_QUIET_MS;
          for (let step = 0; at.getTime() < quietEnd; step += 1) {
            expect(step).toBeLessThan(DRAIN_QUIET_TURN_CAP);
            let busy = false;
            for (const source of sources) {
              // db-await-in-loop: one engine turn per source and quiet step
              busy = (await source.turn()).type !== "idle" || busy;
            }
            if (busy) {
              at = new Date(at.getTime() + DRAIN_TURN_GAP_MS);
              continue;
            }
            const idleAt = at;
            // db-await-in-loop: one read per source and idle step
            const next = await Promise.all(
              sources.map(
                async (source) =>
                  await nextParkedAttemptAfter(source.sourceId, idleAt),
              ),
            );
            at = new Date(
              Math.min(
                ...next.map((attempt) => attempt?.getTime() ?? quietEnd),
                at.getTime() + DAY_IN_MS / 4,
                quietEnd,
              ),
            );
          }
          for (const source of sources) {
            // db-await-in-loop: one set of reads per source
            await source.verify();
          }
        },
      ),
      {
        numRuns: 16,
        examples: [
          // A tip that yields every turn beside a due parked item and a
          // textless row: all three take turns.
          [
            2,
            [
              ["ok", "ok"],
              ["ok", "ok", "ok"],
            ],
            [],
            "ok",
            ["ok"],
            [yielded(), yielded(), yielded(), yielded()],
            1,
            [[["ok"]], [], "ok", []],
          ],
          // A refused tip leaves the window unfinished and stays owed.
          [
            1,
            [["ok", "ok", "ok"]],
            [],
            "missing",
            [],
            [yielded(), { type: "aged-tip" }, worked()],
            1,
            [[[]], [], "ok", []],
          ],
          // Two tips listed over several pages each, both sources yielding,
          // one losing its lease mid-listing and one mid-fetch: the
          // staged tip finishes before the other lists, no page is listed
          // twice and every listed item ends stored or parked.
          [
            2,
            [
              ["ok", "once", "ok"],
              ["ok", "missing", "ok"],
            ],
            ["ok"],
            "ok",
            ["ok"],
            [
              { type: "turn", publisher: { kind: "lease-lost", atRequest: 1 } },
              yielded(),
              { type: "turn", publisher: { kind: "lease-lost", atRequest: 0 } },
              yielded(),
              yielded(),
              { type: "turn", publisher: { kind: "lease-lost", atRequest: 2 } },
              yielded(),
              yielded(),
            ],
            3,
            [[["ok", "ok", "ok", "ok"], ["always"]], ["ok"], "once", []],
          ],
          // Late items in a settled tip, a re-walk that yields before them,
          // and the tip leaves the window once its staged walk has expired.
          [
            2,
            [["ok"], ["ok"]],
            [],
            "ok",
            [],
            [
              worked(),
              worked(),
              worked(),
              { type: "late-item" },
              { type: "late-item" },
              { type: "new-tip" },
              yielded(),
              yielded(),
              { type: "aged-tip" },
            ],
            2,
            [[["ok"], ["ok"]], [], "missing", []],
          ],
          // A hold longer than the tip window: the days that passed through
          // it while no turn ran stay owed.
          [
            1,
            [[], ["ok"]],
            [],
            "ok",
            [],
            [
              {
                type: "turn",
                publisher: {
                  kind: "refused",
                  holdMs: 7 * DAY_IN_MS,
                  atRequest: 0,
                },
              },
              {
                type: "turn",
                publisher: { kind: "refused", holdMs: 60_000, atRequest: 0 },
              },
            ],
            1,
            [[["ok"]], [], "ok", []],
          ],
          // A week-long hold asked for in the middle of a walk.
          [
            3,
            [["always", "ok"], ["once"], ["ok"]],
            ["missing"],
            "once",
            ["once"],
            [
              {
                type: "turn",
                publisher: {
                  kind: "refused",
                  holdMs: 7 * DAY_IN_MS,
                  atRequest: 1,
                },
              },
              worked(),
              { type: "restart" },
              worked(),
            ],
            2,
            [[["once", "ok"], ["ok"]], ["always"], "ok", ["missing"]],
          ],
        ],
      },
    );
  },
  propertyTestTimeout(120_000),
);

test.each(["slice", "parked-retries", "staged slice"])(
  "a preflight hold leaves the %s ledger idle",
  async (unit) => {
    const sourceId = await seedSource();
    const payload = hudocListing("001-181900");
    if (unit === "parked-retries") {
      await seedFreshTip(sourceId);
      await settleHistory(sourceId);
      await seedItem(sourceId, `document:${payload.columns.itemid}`, {
        status: RECONCILIATION_ITEM_STATUS.PARKED,
        attempts: 1,
        nextAttemptAt: NOW,
        payload,
      });
    } else {
      await settleAllButNewestTip(sourceId);
    }
    if (unit === "staged slice") {
      const governor = busyAfter(Number.POSITIVE_INFINITY, () => NOW.getTime());
      expect(
        await runUnitAt(NOW, {
          sourceId,
          adapterKey: ADAPTER_KEYS.PL_UOKIK,
          reconciliation: {
            ...stubReconciliation,
            listSlicePage: wideListing(day(0), 30, 3),
          },
          owedBatchLimits: { rows: 10, bytes: 1024 },
          admitOwedBatch: yieldSecondBatch(governor.admitOwedBatch),
        }),
      ).toMatchObject({ type: "yielded" });
      expect(await activeWalk(sourceId)).toBeDefined();
    }
    await seedDecision({
      sourceId,
      caseNumber: "2019/1",
      sourceDocumentId: payload.columns.itemid,
      fulltext: "The court grants the application.",
      isListingOnly: false,
    });
    const ledger = async () => ({
      text: await db
        .select({ fulltext: caseLawDecisions.fulltext })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId)),
      attempts: await db
        .select({ attempts: caseLawSources.reconciliationAttempts })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId)),
      slices: await db
        .select()
        .from(caseLawCoverageSlices)
        .where(eq(caseLawCoverageSlices.sourceId, sourceId))
        .orderBy(caseLawCoverageSlices.slice),
      items: await itemStates(sourceId),
      walk: await activeWalk(sourceId),
    });
    const before = await ledger();
    const sliceRetries = new Map<string, number>();
    const until = NOW.getTime() + MINUTE_IN_MS * 15;
    const listSlicePage = mock(stubReconciliation.listSlicePage);
    registerSharedPublisherGate();
    try {
      await atSystemTime(NOW, async () => {
        expect(
          await deferPublisherGate("uokik-gov-pl", until - NOW.getTime()),
        ).toBe(until);
        expect(
          await runUnitWith({
            adapterKey: ADAPTER_KEYS.PL_UOKIK,
            sourceId,
            sliceRetries,
            reconciliation: { ...hudocReviewWalk([payload]), listSlicePage },
          }),
        ).toEqual({ type: "idle" });
      });
    } finally {
      registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);
    }
    expect(listSlicePage).toHaveBeenCalledTimes(0);
    expect(sliceRetries.size).toBe(0);
    expect(await ledger()).toEqual(before);
    const [source] = await db
      .select({ config: caseLawSources.config })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId));
    expect(storedPublisherRefusalDeadline(source?.config)).toBe(until);
  },
);

test.each(
  ["parked-retries", "textless-detail-rechecks"].flatMap((unit) =>
    [403, 429, 451].flatMap((status) =>
      (status === 429 ? [true] : [true, false])
        .map((repeated) => ({ unit, status, repeated, gap: "none" }))
        .concat(
          status === 403
            ? [
                "stored",
                "timeout",
                "body-timeout",
                "late-timeout",
                "empty",
                "server",
              ].map((gap) => ({
                unit,
                status,
                repeated: true,
                gap,
              }))
            : [],
        ),
    ),
  ),
)(
  "consecutive document refusals %o",
  async ({ unit, status, repeated, gap }) => {
    // Even if the fourth document was refused in an earlier unit, a new pair holds the source.
    const sourceId = await seedSource({
      [PUBLISHER_REFUSED_ITEM]: "document:1004",
    });
    await seedFreshTip(sourceId);
    await settleHistory(sourceId);
    const ids = ["1001", "1002", "1003", "1004", "1005"];
    if (unit === "parked-retries") {
      for (const [index, id] of ids.entries()) {
        // db-await-in-loop: seed the due queue in document order
        await seedItem(sourceId, `document:${id}`, {
          status: RECONCILIATION_ITEM_STATUS.PARKED,
          attempts: 1,
          nextAttemptAt: new Date(NOW.getTime() - ids.length + index),
          payload: id,
        });
      }
    } else {
      await db.insert(caseLawDecisions).values(
        ids.map((id) => ({
          id: createSafeId<"caseLawDecision">(),
          sourceId,
          caseNumber: `T-${id}`,
          sourceDocumentId: id,
          court: FIXTURE_COURT,
          country: "CZE",
          language: FIXTURE_LANGUAGE,
          metadata: { ...storedMetadata(true), documentAbsence: "unread" },
          sourceRaw: id,
          updatedAt: addUtcDays(NOW, -8),
        })),
      );
    }
    const adapterKey = ADAPTER_KEYS.PL_SN;
    const responses =
      gap === "none"
        ? [status, 200, status, repeated ? status : 200, 200]
        : [status, ...(gap === "stored" ? [] : [500]), 451, 200, 200];
    let buildAttempts = 0;
    const afterServed = status === 429 ? 1 : ids.length - Number(repeated);
    const afterGap = gap === "stored" ? 2 : 3;
    const expectedRequests = gap === "none" ? afterServed : afterGap;
    const request = mock(async () => {
      const current = responses.shift();
      if (current === 200) {
        return new Response("Soud rozhodl takto: žaloba se zamítá.");
      }
      if (current === 500 && gap === "empty") {
        return new Response("");
      }
      if (
        current === 500 &&
        (gap === "body-timeout" || gap === "late-timeout")
      ) {
        let first = true;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (first && gap === "late-timeout") {
                first = false;
                controller.enqueue(new TextEncoder().encode("Soud rozhodl"));
                return;
              }
              controller.error(new DOMException("Timed out", "TimeoutError"));
            },
          }),
        );
      }
      if (current === 500 && gap === "timeout") {
        return await Promise.reject(
          new DOMException("Timed out", "TimeoutError"),
        );
      }
      return new Response(null, {
        status: current ?? panic("Unexpected document read"),
      });
    });
    const build = async (id: unknown): Promise<ReconciliationBuildOutcome> => {
      if (typeof id !== "string") {
        panic("Expected the seeded document id");
      }
      buildAttempts++;
      if (buildAttempts === 2 && gap === "stored") {
        return { type: "unkeyable" } as const;
      }
      const response = await fetchPublisher(`https://sn.pl/document/${id}`, {
        adapterKey,
        fetchStage: "document",
        refusalMode: "stop-rate-limit",
        ...(gap === "none"
          ? { retryPolicy: "publisher-backoff" as const }
          : {}),
        timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      });
      const text = await response.text();
      if (!response.ok || !text) {
        return { type: "detail-unavailable" };
      }
      return {
        type: "built",
        decision: plainTextIngestionResult({
          ...plainDecision(id),
          caseNumber: `T-${id}`,
          sourceRaw: id,
          fulltext: text,
        }),
      };
    };
    const reconciliation: SourceReconciliation = {
      ...stubReconciliation,
      buildDecision: build,
      textlessHeldRecheck: {
        metadataKey: "documentAbsence",
        values: ["unread"],
        minimumAgeDays: 7,
        perWorkUnitLimit: ids.length,
        buildDecisionFromStored: async ({ sourceDocumentId }) =>
          await build(sourceDocumentId),
      },
    };
    const fake = startFakeS3();
    testFetchState.set(asFetchMock(request));
    try {
      const run = async () =>
        await runUnitAt(NOW, { adapterKey, sourceId, reconciliation });
      expect(await run()).toMatchObject({
        type: "worked",
        summary: { unit },
      });
      expect(request).toHaveBeenCalledTimes(expectedRequests);
      const [source] = await db
        .select({ config: caseLawSources.config })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId));
      if (unit === "textless-detail-rechecks") {
        const rows = await db
          .select({
            at: caseLawDecisions.textlessDetailRecheckedAt,
            raw: caseLawDecisions.sourceRaw,
            key: caseLawDecisions.sourceRawS3Key,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId));
        expect(
          new Set(
            rows.map(({ raw, key }) => {
              if (raw !== null) {
                return raw;
              }
              const stored = [...fake.objects].find(
                ([path]) => key !== null && path.endsWith(`/${key}`),
              )?.[1];
              return typeof stored === "string"
                ? stored
                : new TextDecoder().decode(stored?.bytes);
            }),
          ),
        ).toEqual(new Set(ids));
        expect(rows.filter((row) => row.at === null)).toHaveLength(
          gap === "none" ? ids.length - afterServed : 2,
        );
      }
      if (!repeated) {
        expect(storedPublisherRefusalDeadline(source?.config)).toBeUndefined();
        return;
      }
      expect(
        storedPublisherRefusalDeadline(source?.config) ?? 0,
      ).toBeGreaterThan(NOW.getTime());
      expect(await run()).toEqual({ type: "idle" });
      expect(request).toHaveBeenCalledTimes(expectedRequests);
    } finally {
      testFetchState.restore();
      fake.stop();
    }
  },
);

const RECHECK_ATTACHMENT_PART = "attachment";

test.each(
  (["payload", "attachment"] as const).flatMap((damaged) =>
    DAMAGED_PAYLOADS.map(({ form, damage }) => ({ damaged, form, damage })),
  ),
)(
  "a textless recheck leaves the row whose stored $damaged is $form and rebuilds the next",
  async ({ damaged, damage }) => {
    const sourceId = await seedSource();
    await seedFreshTip(sourceId);
    await settleHistory(sourceId);
    const fake = startFakeS3();
    try {
      const seeded: { id: SafeId<"caseLawDecision">; damagedKey: string }[] =
        [];
      for (const [index, documentId] of ["1001", "1002"].entries()) {
        const id = createSafeId<"caseLawDecision">();
        const owner = {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId,
          documentId: id,
        } as const;
        const attachment = new TextEncoder().encode(
          `The stored attachment of document ${documentId}.`,
        );
        const ref = sourceBinaryRef({
          ...owner,
          bytes: attachment,
          contentType: "text/plain",
        });
        const envelope = new TextEncoder().encode(
          encodeSourceRawEnvelope(
            { listing: `The stored listing of document ${documentId}.` },
            { [RECHECK_ATTACHMENT_PART]: ref },
          ),
        );
        const key = rawSourcePayloadKey({ owner, data: envelope });
        const stored: Record<typeof damaged, Uint8Array> = {
          payload: envelope,
          attachment,
        };
        if (index === 0) {
          stored[damaged] = damage(stored[damaged]);
        }
        fake.put(envBase.S3_BUCKET, key, stored.payload);
        fake.put(envBase.S3_BUCKET, ref.location, stored.attachment);
        // db-await-in-loop: two fixture rows in recheck order
        await db.insert(caseLawDecisions).values({
          id,
          sourceId,
          caseNumber: documentId,
          sourceDocumentId: documentId,
          court: FIXTURE_COURT,
          country: "CZE",
          language: FIXTURE_LANGUAGE,
          metadata: { ...storedMetadata(true), documentAbsence: "unread" },
          sourceRawS3Key: key,
          sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
          updatedAt: addUtcDays(NOW, index - 9),
        });
        seeded.push({
          id,
          damagedKey: damaged === "payload" ? key : ref.location,
        });
      }
      const [first, second] = seeded;
      if (first === undefined || second === undefined) {
        return panic("Expected two seeded rows");
      }
      const rowOf = async (id: SafeId<"caseLawDecision">) => {
        const [row] = await db
          .select()
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, id));
        const { textlessDetailRecheckedAt: _claimed, ...held } =
          row ?? panic("The seeded row is gone");
        return held;
      };
      const before = await rowOf(first.id);

      const outcome = await runUnitAt(NOW, {
        sourceId,
        reconciliation: {
          ...stubReconciliation,
          textlessHeldRecheck: {
            metadataKey: "documentAbsence",
            values: ["unread"],
            minimumAgeDays: 7,
            perWorkUnitLimit: 2,
            // An adapter that answers a part it could not read with a
            // decision that omits it.
            buildDecisionFromStored: async (stored) => {
              const location =
                decodeSourceRawEnvelopeObjects(
                  new TextDecoder().decode(stored.raw),
                )[RECHECK_ATTACHMENT_PART]?.location ?? null;
              const read =
                location === null ? null : await stored.readObject?.(location);
              const text = read?.unwrapOr(null) ?? null;
              return {
                type: "built",
                decision: plainTextIngestionResult({
                  ...plainDecision(stored.sourceDocumentId ?? ""),
                  fulltext: `Rebuilt from what is stored. ${new TextDecoder().decode(text ?? new Uint8Array(0))}`,
                }),
              };
            },
          },
        },
      });

      expect(outcome).toMatchObject({
        type: "worked",
        summary: { unit: "textless-detail-rechecks", failed: 1, written: 1 },
      });
      expect(await rowOf(first.id)).toEqual(before);
      expect((await rowOf(second.id)).fulltext).toContain(
        "The stored attachment of document 1002.",
      );
      expect(JSON.stringify(logs.records)).toContain(first.damagedKey);
      expect(
        fake.requests.filter(
          ({ method, key }) => method === "GET" && key === first.damagedKey,
        ),
      ).toHaveLength(1);
      return undefined;
    } finally {
      fake.stop();
    }
  },
);

test("a built decision clears the expired stored hold even when assembled locally", async () => {
  const until = NOW.getTime() - 1;
  const sourceId = await seedSource({ [PUBLISHER_REFUSAL_UNTIL]: until });
  await seedFreshTip(sourceId);
  await settleHistory(sourceId);
  await seedItem(sourceId, "document:1001", {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: new Date(until),
    payload: "1001",
  });
  const result = await runUnitAt(NOW, {
    sourceId,
    adapterKey: ADAPTER_KEYS.PL_SN,
    reconciliation: {
      ...stubReconciliation,
      buildDecision: async () => ({
        type: "built",
        decision: plainDecision("1001"),
      }),
    },
  });
  expect(result).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries", written: 1 },
  });
  const [stored] = await db
    .select({ config: caseLawSources.config })
    .from(caseLawSources)
    .where(eq(caseLawSources.id, sourceId));
  expect(storedPublisherRefusalDeadline(stored?.config)).toBeUndefined();
});

test("reconciliation passes two refused neighbours after the hold", async () => {
  const sourceId = await seedSource();
  await settleAllButNewestTip(sourceId);
  const adapterKey = ADAPTER_KEYS.PL_SN;
  const sent: string[] = [];
  let serving = false;
  const fake = startFakeS3();
  testFetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const id = new URL(
        input instanceof Request ? input.url : input,
      ).pathname.slice(1);
      sent.push(id);
      return new Response("Decision", {
        status: !serving && ["60002", "60003"].includes(id) ? 403 : 200,
      });
    }),
  );
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    listSlicePage: wideListing(day(0), 10, 1),
    buildDecision: async (id) => {
      if (typeof id !== "string") {
        panic("expected id");
      }
      const response = await fetchPublisher(`https://sn.pl/${id}`, {
        adapterKey,
        fetchStage: "document",
        refusalMode: "stop-rate-limit",
        timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      });
      if (!response.ok) {
        return { type: "detail-unavailable" };
      }
      return {
        type: "built",
        decision: plainTextIngestionResult({
          ...plainDecision(id),
          caseNumber: `T-${id}`,
          sourceRaw: id,
          fulltext: await response.text(),
        }),
      };
    },
  };
  try {
    let at = NOW;
    const history = [];
    for (let turn = 0; turn < 3; turn++) {
      // db-await-in-loop: each turn starts after the preceding hold
      const result = await runUnitAt(at, {
        sourceId,
        adapterKey,
        reconciliation,
      });
      const [source] = await db
        .select({ config: caseLawSources.config })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId));
      const until = storedPublisherRefusalDeadline(source?.config);
      const states = await itemStates(sourceId);
      history.push({
        sent: sent.splice(0),
        minutes: until ? (until - at.getTime()) / 60_000 : 0,
        states: states.map((row) => row.status),
        result,
      });
      if (turn > 0 && !until) {
        break;
      }
      if (until) {
        at = new Date(until + 1);
      }
    }
    expect(history).toMatchObject([
      { sent: [], minutes: 0, result: { summary: { scheduled: 10 } } },
      {
        sent: ["60000", "60001", "60002", "60003"],
        minutes: 15,
        result: { summary: { written: 2, parked: 2, deferred: 6 } },
      },
      {
        sent: ["60004", "60005", "60006", "60007", "60008", "60009"],
        minutes: 0,
        result: { summary: { written: 6 } },
        states: ["parked", "parked"],
      },
    ]);
    const parked = await itemStates(sourceId);
    expect(parked.map((row) => row.lastError)).toEqual([
      "publisher-refusal",
      "publisher-refusal",
    ]);
    const due = Math.max(
      ...parked.map(
        (row) => row.nextAttemptAt?.getTime() ?? panic("missing retry"),
      ),
    );
    expect(due).toBeGreaterThan(at.getTime());
    serving = true;
    await runUnitAt(new Date(due), { sourceId, adapterKey, reconciliation });
    expect(sent.toSorted()).toEqual(["60002", "60003"]);
    expect(await itemStates(sourceId)).toEqual([]);
    const decisions = await db
      .select({ id: caseLawDecisions.sourceDocumentId })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
    expect(
      decisions.map((row) => row.id ?? panic("missing document id")).toSorted(),
    ).toEqual(
      Array.from({ length: 10 }, (_, i) => String(WIDE_LISTING_BASE + i)),
    );
  } finally {
    testFetchState.restore();
    fake.stop();
  }
});
test.each([
  { status: 401, result: "pending", reason: "part-unavailable" },
  { status: 403, result: "throw", reason: "publisher-refusal" },
  { status: 451, result: "listing", reason: "publisher-refusal" },
  { status: 404, result: "throw", reason: "AdapterFetchError" },
  { status: 410, result: "listing", reason: "listing-revision-not-applied" },
])(
  "park reason after HTTP $status and $result",
  async ({ status, result, reason }) => {
    const sourceId = await seedSource();
    await settleAllButNewestTip(sourceId);
    const adapterKey = ADAPTER_KEYS.PL_SN;
    const id = String(WIDE_LISTING_BASE);
    if (result === "listing") {
      await seedDecision({
        sourceId,
        caseNumber: id,
        isListingOnly: false,
        sourceDocumentId: id,
        fulltext: "Held ruling",
        stated: { revision: "prior" },
      });
    }
    testFetchState.set(asFetchMock(async () => new Response(null, { status })));
    const fake = startFakeS3();
    try {
      const run = async () =>
        await runUnitAt(NOW, {
          sourceId,
          adapterKey,
          reconciliation: {
            ...stubReconciliation,
            storedListingRevisionKey: "revision",
            listSlicePage: wideListing(day(0), 1, 1),
            buildDecision: async () => {
              await fetchPublisher(`https://sn.pl/${id}`, {
                adapterKey,
                fetchStage: "document",
                refusalMode: "stop-rate-limit",
                timeoutMs: HAPPY_PATH_TIMEOUT_MS,
              });
              const failure = new AdapterFetchError({
                adapterKey,
                cursor: null,
                message: "Ruling unavailable",
                httpStatus: status,
              });
              if (result === "throw") {
                throw failure;
              }
              if (result === "pending") {
                return {
                  type: "detail-unavailable",
                  pendingPart: {
                    part: "notice",
                    countsAttempt: true,
                    failure,
                    outcome: {
                      type: "unavailable",
                      scope: "part",
                      cause: { kind: "status", status },
                      consecutiveCycles: 1,
                    },
                  },
                };
              }
              return {
                type: "built",
                decision: { ...plainDecision(id), isListingOnly: true },
              };
            },
          },
        });
      await run();
      await run();
      expect((await itemStates(sourceId)).map((row) => row.lastError)).toEqual([
        reason,
      ]);
    } finally {
      fake.stop();
    }
  },
);

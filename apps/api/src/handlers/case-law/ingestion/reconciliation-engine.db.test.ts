import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { PL_COURTS_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/pl-courts.metadata-urls";
import { plTkAdapter } from "@stll/case-law-adapters/pl-tk";
import type { PlTkListingRow } from "@stll/case-law-adapters/pl-tk";
import { plUodoHeldWithoutDetail } from "@stll/case-law-adapters/pl-uodo";
import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  listingIdentityKey,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  ReconciliationSlicePage,
  ReconciliationSlicePageOptions,
  SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { publisherSourceRefusalError } from "@stll/case-law-ingestion-core/publisher-refusal.test-helper";
import { decodeSourceRawEnvelopeObjects } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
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
} from "@/api/db/schema";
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
import { metadataUrlSchemaForAdapter } from "@/api/handlers/case-law/ingestion/metadata-url-schemas";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { readSourceContract } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import {
  countParkedItem,
  expireReconciliationContinuations,
  MAX_SLICE_INGEST_BUDGET,
  RECONCILIATION_INGEST_BUDGET_MS,
  runReconciliationWorkUnit,
  textlessHeldRecheckSelection,
} from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import type { SliceRetrySchedule } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { ReconciliationRepeatedInternalFailure } from "@/api/handlers/case-law/ingestion/reconciliation-internal-failures";
import {
  RECONCILIATION_FAILED_SLICE_RETRY_MS,
  RECONCILIATION_SETTLED_RECHECK_MS,
  SLICE_WALK_REASON,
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
import { PUBLICATION_APPLY_MS } from "@/api/lib/case-law/publication-ranges";
import { reserveWholeSourceDocumentRequests } from "@/api/lib/case-law/whole-source-request-ledger";
import {
  advanceCorpusIngestionCheckpoint,
  CORPUS_SOURCE_TYPE,
  INGESTION_CHECKPOINT_STATUS,
  PUBLISHER_CHECK,
  type PublisherCheck,
} from "@/api/lib/corpus-ingestion-checkpoint";
import { addUtcDays, toUtcDateString } from "@/api/lib/dates";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import {
  acquireCaseLawSourceIngestionLease,
  withCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { rememberIsirStrikeOffs } from "@/api/lib/legal-search/cz-isir-proceeding-store";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import * as reconciliationStore from "@/api/lib/legal-search/reconciliation-store";
import type { ParkReconciliationItemResult } from "@/api/lib/legal-search/reconciliation-store";
import {
  REMOVALS_ENABLED_CONFIG,
  WITHHELD_DESCRIPTOR,
} from "@/api/tests/helpers/controlled-source-row";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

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

/**
 * Slices are the real thing: UTC days, keyed off the clock the engine reads,
 * so the staleness arithmetic under test is the production arithmetic.
 */
const NOW = new Date();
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

beforeEach(() => {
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
    return next > toUtcDateString(new Date()) ? null : next;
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
}: RunUnitOptions) =>
  await runReconciliationWorkUnit({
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
  });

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
  await expireReconciliationContinuations(createIngestionRoleScopedDb(db), NOW);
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
  const turn = runReconciliationWorkUnit({
    adapterKey: "engine-fixture",
    sourceId,
    scopedDb: scope,
    now: () => new Date(nowMs),
    fetchDelayMs: 0,
    sleep: async () => {},
    reparseStoredRaw: undefined,
    sliceRetries: new Map(),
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
  });
  expect(await ledgerRow(sourceId, refused)).toEqual({
    reported: null,
    collected: null,
    walkError: "phase-wedge:listing",
  });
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
    spyOn(Temporal.Now, "instant").mockImplementation(() =>
      Temporal.Instant.fromEpochMilliseconds(clockMs),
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
  const expiresAt = new Date(NOW.getTime() + 1000);
  const scope = createIngestionRoleScopedDb(db);
  const continuationId = createSafeId<"caseLawReconciliationWalk">();
  await db.insert(caseLawReconciliationWalks).values({
    id: continuationId,
    sourceId,
    slice: OWED_SLICE,
    reason: "retry",
    readerRevision: "drain:engine-fixture",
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
          { once: true },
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
  const heldUntilMs = NOW.getTime() + DAY_IN_MS;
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
    const outcome = await runUnit(sourceId, reconciliation);
    expect(attempted).toEqual([first, refused]);
    expect(outcome).toMatchObject({
      type: "yielded",
      summary: { written: 1, deferred: 2, parked: 0 },
    });
    expect(await ledgerRow(sourceId, OWED_SLICE)).toMatchObject({
      reported: 2,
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
      await runUnitWith({
        sourceId,
        reconciliation,
        now: () => new Date(expectedUntil.getTime() - 1),
      }),
    ).toEqual({ type: "idle" });
    expect(attempted).toEqual([first, refused]);
    expect(
      await db
        .select({ id: caseLawReconciliationItems.identityKey })
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
    ).toEqual([]);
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

test("a walk ingests no more than the unit's slice budget and defers the rest", async () => {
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

  const outcome = await runUnitWith({ sourceId, sliceIngestBudget: 1 });

  expect(outcome).toMatchObject({
    type: "yielded",
    summary: { slice: OWED_SLICE, keyable: 2, parked: 1, deferred: 1 },
  });
  expect(builds).toHaveLength(1);
  expect(
    logs.records.some(
      ({ message, attributes }) =>
        message === "case_law.reconciliation.turn_finished" &&
        attributes?.["slice"] === OWED_SLICE &&
        attributes["deferred"] === 1,
    ),
  ).toBe(true);
});

test("a whole-source slice that owes decisions is walked next, under its own declared budget", async () => {
  // The unit's default budget is one; the source declares two for the slice
  // that lists its whole holding, so this walk takes both misses and defers
  // none, and is chosen as owed even though its ledger row is not stale.
  const sourceId = await seedSource();
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: NOW,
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

  const outcome = await runUnitWith({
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

  expect(outcome).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      reason: SLICE_WALK_REASON.BACKLOG,
      keyable: 2,
      deferred: 0,
    },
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
  const failingWalk: SourceReconciliation = {
    ...recoveryReconciliation,
    listSlicePage: async (options) => {
      listed.push(options);
      return await Promise.reject(new Error("listing failed again"));
    },
  };
  expect(
    await rejectionOf(runUnitWith({ sourceId, reconciliation: failingWalk })),
  ).toBeInstanceOf(Error);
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
    ).toEqual({ type: "idle" });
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
    checkedAt,
  });
  let attempted = 0;
  const outcome = await rejectionOf(
    runUnitWith({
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
    }),
  );
  expect(outcome).toBeInstanceOf(ReconciliationRepeatedInternalFailure);
  expect(outcome).toMatchObject({ failedItems: 25, failureClass: "TypeError" });
  expect(attempted).toBe(25);
  const items = await db
    .select({ status: caseLawReconciliationItems.status })
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId))
    .limit(26);
  expect(items).toEqual(
    Array.from({ length: 25 }, () => ({
      status: RECONCILIATION_ITEM_STATUS.PARKED,
    })),
  );
  expect(await wholeSourceSpend(sourceId, slice)).toEqual({
    day: "2026-01-11",
    requests: 25,
  });
  expect(await ledgerRow(sourceId, slice)).toMatchObject({
    reported: itemCount,
    collected: 0,
    walkError: expect.stringContaining("ReconciliationRepeatedInternalFailure"),
  });
});

test("a whole-source slice spends at most its declared document requests in a UTC day", async () => {
  // Each listed item costs two requests and the day allows three: the walk
  // reserves the first item's two, cannot cover the second, and spends the
  // rest of the day rather than leave one request that no item fits. The
  // slice is not walked again that day.
  const sourceId = await seedSource();
  await seedOwingTip(sourceId);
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
    type: "yielded",
    summary: {
      slice: day(0),
      reason: SLICE_WALK_REASON.TIP,
      keyable: 2,
      parked: 1,
      deferred: 1,
    },
  });
  expect(builds).toHaveLength(1);
  expect(await wholeSourceSpend(sourceId, day(0))).toEqual({
    day: toUtcDateString(NOW),
    requests: 3,
  });

  expect(await runUnitWith({ sourceId, reconciliation })).toEqual({
    type: "idle",
  });
  expect(listed).toHaveLength(2);
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => new Date(day(1)),
    }),
  ).toMatchObject({
    type: "worked",
    summary: { deferred: 0, parked: 1 },
  });
  expect(builds).toHaveLength(2);
});

test("a durable park advances the backlog without spending the whole day", async () => {
  const sourceId = await seedSource();
  await seedSlice({
    sourceId,
    slice: OWED_SLICE,
    reported: 2,
    collected: 0,
    checkedAt: NOW,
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

  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "yielded",
    summary: {
      slice: OWED_SLICE,
      reason: SLICE_WALK_REASON.BACKLOG,
      written: 0,
      parked: 1,
      deferred: 1,
    },
  });
  expect(await wholeSourceSpend(sourceId, OWED_SLICE)).toEqual({
    day: toUtcDateString(NOW),
    requests: 1,
  });
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, parked: 1, deferred: 0 },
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
  const outcome = await runUnitWith({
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

  expect(outcome).toMatchObject({
    type: "yielded",
    summary: { slice: day(0), deferred: 1 },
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
  const outcome = await runUnitWith({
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
  const start = async (stop: AbortController) =>
    await runUnitWith({
      sourceId,
      scope,
      signal: stop.signal,
      now: () => beforeMidnight,
      reconciliation: {
        ...stubReconciliation,
        wholeSource,
        buildDecision: async () => {
          dispatched += 1;
          stop.abort();
          return { type: "detail-unavailable" };
        },
      },
    });
  expect(await start(firstStop)).toMatchObject({ type: "aborted" });
  expect(await readRollover(sourceId)).toEqual([{ day: day(1), cost: 2 }]);
  // The following lease holder sees the abandoned reservation. It cannot
  // dispatch a second request in the same crossing window, even while the
  // current day still has space for its cost.
  expect(await start(secondStop)).toMatchObject({
    type: "yielded",
    summary: { deferred: 2 },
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

test("a walk out of clock defers the rest of its budget rather than overrunning", async () => {
  // The count budget is untouched here: two listed misses and room for fifty.
  // What stops the walk is the unit's own wall clock, and the miss it did not
  // reach has to be owed exactly as a count-deferred one is, or the slice
  // records collected as if it had been fully walked.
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

  // One document costs the whole budget, so the walk has the clock for the
  // first miss and not for the second.
  const clock = publisherPacedClock(RECONCILIATION_INGEST_BUDGET_MS + 1);
  const outcome = await runUnitWith({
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

  expect(outcome).toMatchObject({
    type: "yielded",
    summary: { slice: OWED_SLICE, keyable: 2, deferred: 1 },
  });
  expect(builds).toHaveLength(1);
});

test("the politeness pause cannot carry a fetch past the budget", async () => {
  // The budget has to guard the request, not the decision to wait: the pause
  // between documents runs on the same clock, so a check taken before it can
  // approve a fetch that only starts after the budget is spent. Two misses and
  // room for fifty, so only the clock can stop this walk -- and it is the
  // pause, not the fetch, that spends it.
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
  const outcome = await runUnitWith({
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

  expect(outcome).toMatchObject({
    type: "yielded",
    summary: { slice: OWED_SLICE, keyable: 2, deferred: 1 },
  });
  expect(builds).toHaveLength(1);
});

test("a slow two-pass listing with time left applies and settles in one turn", async () => {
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

  // Sixteen minutes of verified listing still leaves work time to apply both items.
  expect(listed).toHaveLength(4);
  expect(outcome).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, listed: 4, keyable: 2, deferred: 0 },
  });
  expect(builds).toHaveLength(2);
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
});

test("a slice budget outside 1..MAX is refused before any work", async () => {
  const sourceId = await seedSource();
  for (const sliceIngestBudget of [0, MAX_SLICE_INGEST_BUDGET + 1, 1.5]) {
    // Bun's matcher type declares `.rejects.toThrow` as void; capture the
    // rejection explicitly so type-aware lint and the runtime agree.
    const rejection: unknown = await runUnitWith({
      sourceId,
      sliceIngestBudget,
    }).then(
      () => null,
      (error: unknown) => error,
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
  // are now carried by the parked store instead of being re-listed forever.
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

  const outcome = await runUnit(sourceId);

  expect(outcome).toMatchObject({
    type: "worked",
    summary: {
      slice: OWED_SLICE,
      keyable: 2,
      heldBefore: 0,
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
    const refused = await runUnitWith({ sourceId, reconciliation });
    expect(refused).toMatchObject({
      type: "worked",
      summary: { slice: OWED_SLICE, written: 0, parked: 1 },
    });
    expect(await decisionRows()).toEqual([]);
    const [parked] = await itemRows();
    expect(parked?.status).toBe(RECONCILIATION_ITEM_STATUS.PARKED);
    const due = parked?.nextAttemptAt ?? panic("A refused body must stay due");

    served = "Soud rozhodl takto: žaloba se zamítá.";
    const fetched = await runUnitWith({
      sourceId,
      reconciliation,
      now: () => due,
    });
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
  expect(
    await runUnitWith({ sourceId, reconciliation, now: () => nextDay }),
  ).toMatchObject({ type: "worked", summary: { unit: "parked-retries" } });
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

    // The two identities the slice does list were parked by this walk and are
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
    ).toMatchObject({ type: "worked", summary: { unit: "parked-retries" } });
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
    summary: { listed: 3, duplicate: 1, parked: 2 },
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
  const rejection = await runUnit(sourceId).then(
    () => null,
    (error: unknown) => error,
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

  const rejection = await runUnitWith(options).then(
    () => null,
    (error: unknown) => error,
  );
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

  const rejection = await runUnitWith(options).then(
    () => null,
    (error: unknown) => error,
  );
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

  const rejection = await runUnitWith({
    sourceId,
    reconciliation: unwalkableSliceStub,
  }).then(
    () => null,
    (error: unknown) => error,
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

  expect(await runUnit(sourceId)).toEqual({ type: "idle" });
  expect(listed).toHaveLength(0);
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
      key === ADAPTER_KEYS.COE_ECHR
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
    const clock = () => now;
    for (let retry = 1; retry <= 8; retry += 1) {
      const outcome = await runUnitWith({
        sourceId,
        reconciliation: plTkAdapter.reconciliation,
        now: clock,
      });
      expect(outcome).toMatchObject({
        type: "worked",
        summary: { unit: "parked-retries", failed: 1, parked: 1, terminal: 0 },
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
        lastError: "AdapterFetchError",
      });
      const next =
        row?.nextAttemptAt ??
        panic("A refused session must retain its durable retry");
      expect(next.getTime() - now.getTime()).toBe(7 * DAY_IN_MS);
      now = next;
    }
    expect(requests).toBeGreaterThan(0);
    expect(
      logs.records.filter(
        ({ message }) => message === "case_law.reconciliation.item_terminal",
      ),
    ).toEqual([]);
  } finally {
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

  const outcome = await runUnit(sourceId, {
    ...stubReconciliation,
    heldRequiresDetail: true,
  });

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 1, parked: 1 },
  });
  // The stub row was hunted again; the row carrying detail was left alone.
  expect(builds).toHaveLength(1);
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

  const outcome = await runUnit(sourceId, {
    ...caseNumberStub,
    heldRequiresDetail: true,
  });

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 1, parked: 1 },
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

test("a supplement stored but not placed is listed again", async () => {
  // Its judgment's write failed after the supplement row committed: the
  // document is neither in a judgment nor readable on its own, and only this
  // walk can ask for it again.
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  const [parked, merged] = listedDocumentIds();
  const judgmentId = await seedJudgment(sourceId);
  await seedSupplement({
    sourceId,
    sourceDocumentId: parked,
    judgmentId: null,
  });
  await seedSupplement({ sourceId, sourceDocumentId: merged, judgmentId });

  expect(await runUnit(sourceId)).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 1, parked: 1 },
  });
  expect(builds).toHaveLength(1);
});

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
      summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 1, parked: 1 },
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
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 1, parked: 1 },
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
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 1, parked: 1 },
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

  const outcome = await runUnit(sourceId, {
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
  });

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 1, parked: 1 },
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

  const outcome = await runUnit(sourceId, {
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
  });

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 3, heldBefore: 1 },
  });
  // The scan was left alone; the failed fetch and the undeclared reason were
  // hunted again.
  expect(builds).toEqual([{ unid: failed }, { unid: otherReason }]);
});

/** A decision with no document, as an adapter hands one over. */
const plainDecision = (sourceDocumentId: string): IngestionResult =>
  plainTextIngestionResult({
    caseNumber: sourceDocumentId,
    sourceDocumentId,
    court: FIXTURE_COURT,
    country: "CZE",
    language: FIXTURE_LANGUAGE,
    metadata: {},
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

test.each(["fails", "changes"])(
  "parked HUDOC items back off across retry batches when their slice verification %s",
  async (verification) => {
    const sourceId = await seedSource();
    await seedFreshTip(sourceId);
    const nextSlice = stepDay(OWED_SLICE, 1);
    const healthy = hudocListing("001-181900");
    const failed = Array.from({ length: 26 }, (_, index) =>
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
  testFetchState.set(
    asFetchMock(async () => new Response(null, { status: 404 })),
  );
  const first = await runUnitWith({
    sourceId,
    reconciliation,
    sliceIngestBudget: 1,
  }).finally(() => testFetchState.restore());
  expect(first).toMatchObject({
    type: "yielded",
    summary: { written: 0, parked: 1, deferred: 1 },
  });
  expect(
    await runUnitWith({ sourceId, reconciliation, sliceIngestBudget: 1 }),
  ).toMatchObject({
    type: "worked",
    summary: { deferred: 0 },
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
  await runUnit(sourceId, {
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
    testFetchState.set(asFetchMock(async () => new Response(docx)));
    const outcome = await runUnit(sourceId, {
      ...hudocReviewWalk([row]),
      buildDecision: coeEchrAdapter.reconciliation.buildDecision,
    }).finally(() => testFetchState.restore());
    expect(outcome).toMatchObject({
      type: "worked",
      summary: { written: 1, parked: 0 },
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
    await runUnit(sourceId, {
      ...hudocReviewWalk([revised]),
      buildDecision: coeEchrAdapter.reconciliation.buildDecision,
    }).finally(() => testFetchState.restore());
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
  // whose appeal is pending says so on its row; the walk reads its page again
  // and writes the rulings the build returns beside it.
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

  const outcome = await runUnit(sourceId, {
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
  });

  expect(outcome).toMatchObject({
    type: "worked",
    summary: { slice: OWED_SLICE, keyable: 2, heldBefore: 1, written: 1 },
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
    const outcome = await runUnit(sourceId, {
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
    });
    expect(outcome).toMatchObject({ type: "worked", summary: { written: 1 } });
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
      fc.asyncProperty(
        fc.array(
          fc.constantFrom("held", "available", "unavailable", "refused"),
          { minLength: 2, maxLength: 8 },
        ),
        fc.array(fc.integer({ min: 1, max: 4 }), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.boolean(),
        fc.boolean(),
        async (generated, limits, paginated, expire) => {
          // A successful first write isolates proof expiry from parked retry deadlines.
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
          for (let turn = 0; turn <= items.length; turn += 1) {
            // db-await-in-loop: each turn observes only durable progress from the last lease
            const result = await runUnitWith({
              sourceId,
              reconciliation,
              now: () => (expire && turn > 0 ? addUtcDays(NOW, 1) : NOW),
              sliceIngestBudget:
                turn === 0 ? 1 : (limits[turn % limits.length] ?? 1),
            });
            if (result.type === "idle") {
              break;
            }
            const owed = expected.length - fetched.length;
            expect(result).toMatchObject({
              type: owed > 0 ? "yielded" : "worked",
              summary: { deferred: owed },
            });
            expect(turn).toBeLessThan(items.length);
          }
          expect(fetched.toSorted()).toEqual(expected);
          expect(reads).toBe((paginated ? 4 : 2) * (expire ? 2 : 1));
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

test("both large tips and due retries get a turn within two proof days", async () => {
  const sourceId = await seedSource();
  const sliceRetries: SliceRetrySchedule = new Map();
  const reconciliation: SourceReconciliation = {
    ...stubReconciliation,
    sliceOf: () => day(0),
    buildDecision: async () => ({ type: "unkeyable" }),
    listSlicePage: async (options) => {
      listed.push(options);
      return {
        totalPages: 1,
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
  let at = NOW;
  const run = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      sliceRetries,
      now: () => at,
      sliceIngestBudget: 1,
    });
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { slice: day(0), deferred: 3 },
  });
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
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { slice: day(0), deferred: 2 },
  });
  at = addUtcDays(NOW, 1);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { slice: day(-1), deferred: 3 },
  });
  at = addUtcDays(NOW, 2);
  await expireReconciliationContinuations(createIngestionRoleScopedDb(db), at);
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { slice: day(0), deferred: 1 },
  });
  expect(listed).toHaveLength(6);
  expect(await ledgerRow(sourceId, day(0))).toBeUndefined();
  expect(await ledgerRow(sourceId, day(-1))).toBeUndefined();
});

test("finishing a drain makes the other tip immediately selectable", async () => {
  const sourceId = await seedSource();
  const sliceRetries: SliceRetrySchedule = new Map();
  const run = async () =>
    await runUnitWith({ sourceId, sliceRetries, sliceIngestBudget: 1 });
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { slice: day(0) },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: day(0) },
  });
  expect(await run()).toMatchObject({ summary: { slice: day(-1) } });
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
  expect(
    await runUnitWith({ sourceId, reconciliation, sliceIngestBudget: 1 }),
  ).toMatchObject({ type: "yielded" });
  expect(listed).toHaveLength(2);
  changed = true;
  expect(
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => addUtcDays(NOW, 1),
    }),
  ).toMatchObject({
    type: "worked",
    summary: { deferred: 0, keyable: 1, terminal: 1 },
  });
  expect(listed).toHaveLength(4);
});

test("an application replay without progress backs off and keeps the verified pages", async () => {
  const sourceId = await seedSource();
  await seedWalkableSlice(sourceId);
  expect(await runUnitWith({ sourceId, sliceIngestBudget: 1 })).toMatchObject({
    type: "yielded",
  });
  const clock = publisherPacedClock(RECONCILIATION_INGEST_BUDGET_MS + 1);
  const stalled = await rejectionOf(
    runUnitWith({
      sourceId,
      now: clock.now,
      sleep: async () => clock.age(),
    }),
  );
  expect(stalled).toMatchObject({
    message: "Reconciliation application made no progress",
  });
  expect(await runUnitWith({ sourceId, now: clock.now })).toMatchObject({
    type: "worked",
    summary: { deferred: 0 },
  });
  expect(listed).toHaveLength(2);
  expect(builds).toHaveLength(2);
});

const activeWalk = async (sourceId: SafeId<"caseLawSource">) =>
  (
    await db
      .select()
      .from(caseLawReconciliationWalks)
      .where(eq(caseLawReconciliationWalks.sourceId, sourceId))
      .limit(1)
  ).at(0);

test("a short refusal holds the unfinished prefix until the publisher reopens", async () => {
  const sourceId = await seedSource();
  const hold = 60_000;
  let at = NOW;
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
  const run = async () =>
    await runUnitWith({
      sourceId,
      reconciliation,
      now: () => at,
      sliceIngestBudget: 1,
    });
  expect(await run()).toMatchObject({ type: "yielded" });
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { deferred: 1 },
  });
  expect(await activeWalk(sourceId)).toMatchObject({
    phase: "applying",
    appliedThrough: 1,
  });
  expect(await ledgerRow(sourceId, day(0))).toBeUndefined();
  expect(await run()).toEqual({ type: "idle" });
  at = new Date(NOW.getTime() + hold + 1);
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { deferred: 0 },
  });
  expect(builds).toEqual([
    LISTING_ITEMS[0],
    LISTING_ITEMS[1],
    LISTING_ITEMS[1],
  ]);
  expect(listed).toHaveLength(2);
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
    buildDecision: async (payload) =>
      payload === LISTING_ITEMS[0]
        ? {
            type: "built",
            decision: plainDecision(
              LISTING_ITEMS[0].odkaz.split("/").at(-1) ??
                panic("Missing identity"),
            ),
          }
        : { type: "detail-unavailable" },
  };
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "yielded",
    summary: { written: 1 },
  });
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
    summary: { parked: 1, written: 0 },
  });
  expect(await wholeSourceSpend(sourceId, OWED_SLICE)).toMatchObject({
    requests: 2,
  });
  expect(await ledgerRow(sourceId, OWED_SLICE)).toMatchObject({ collected: 1 });
});

test("a repeated revision mismatch preserves the cursor and rejects each turn before other work", async () => {
  const sourceId = await seedSource();
  const sliceRetries: SliceRetrySchedule = new Map();
  const run = async () =>
    await runUnitWith({ sourceId, sliceRetries, sliceIngestBudget: 1 });
  expect(await run()).toMatchObject({ type: "yielded" });
  await seedItem(sourceId, "document:812", {
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: NOW,
  });
  const park = spyOn(
    reconciliationStore,
    "parkReconciliationItem",
  ).mockResolvedValue({ outcome: "revision-mismatch" });
  const stalled = { message: "Reconciliation application made no progress" };
  expect(await rejectionOf(run())).toMatchObject(stalled);
  expect(await rejectionOf(run())).toMatchObject(stalled);
  expect(await activeWalk(sourceId)).toMatchObject({
    appliedThrough: 1,
    slice: day(0),
  });
  expect(listed).toHaveLength(2);
  park.mockRestore();
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { slice: day(0) },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { unit: "parked-retries" },
  });
});

test("a superseded observation retires its pages without stamping coverage", async () => {
  const sourceId = await seedSource();
  expect(await runUnitWith({ sourceId, sliceIngestBudget: 1 })).toMatchObject({
    type: "yielded",
  });
  spyOn(
    reconciliationStore,
    "refreshTrackedReconciliationItems",
  ).mockResolvedValueOnce({ outcome: "superseded" });
  expect(await runUnitWith({ sourceId })).toMatchObject({
    summary: { deferred: 2 },
  });
  expect(await activeWalk(sourceId)).toBeUndefined();
  expect(await ledgerRow(sourceId, day(0))).toBeUndefined();
  expect(await runUnitWith({ sourceId })).toMatchObject({
    type: "worked",
    summary: { deferred: 0 },
  });
  expect(listed).toHaveLength(4);
});

test("publication application yields at its own deadline and resumes without another listing", async () => {
  const sourceId = await seedSource();
  const clock = publisherPacedClock(PUBLICATION_APPLY_MS + 1);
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
  expect(await run()).toMatchObject({
    type: "yielded",
    summary: { deferred: 1 },
  });
  expect(await run()).toMatchObject({
    type: "worked",
    summary: { deferred: 0 },
  });
  expect(listed).toHaveLength(2);
  expect(builds).toEqual(LISTING_ITEMS);
});

test("a reader change fences unfinished applications in both rollout directions", async () => {
  const sourceId = await seedSource();
  expect(await runUnitWith({ sourceId, sliceIngestBudget: 1 })).toMatchObject({
    type: "yielded",
  });
  const walk = await activeWalk(sourceId);
  if (walk === undefined) {
    panic("Expected an unfinished walk");
  }
  // The earlier importer compares the revision with the bare adapter key.
  const legacyRevision = "engine-fixture";
  expect(walk.readerRevision).not.toBe(legacyRevision);
  await db
    .update(caseLawReconciliationWalks)
    .set({ readerRevision: legacyRevision, appliedThrough: 2 })
    .where(eq(caseLawReconciliationWalks.id, walk.id));
  expect(await runUnitWith({ sourceId })).toMatchObject({
    type: "worked",
    summary: { parked: 1 },
  });
  expect(listed).toHaveLength(4);
  expect(builds).toEqual(LISTING_ITEMS);
  expect(await activeWalk(sourceId)).toBeUndefined();
});

test("a single page that fits the turn never stages a walk", async () => {
  const sourceId = await seedSource();
  const begin = spyOn(walkStore, "beginReconciliationWalk");
  expect(await runUnitWith({ sourceId })).toMatchObject({
    type: "worked",
    summary: { deferred: 0 },
  });
  expect(begin).not.toHaveBeenCalled();
});

test("an initial whole-source drain reserves requests before its first coverage counts", async () => {
  const sourceId = await seedSource();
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
    type: "yielded",
    summary: { parked: 1 },
  });
  expect(await wholeSourceSpend(sourceId, day(0))).toMatchObject({
    requests: 1,
  });
  expect(await ledgerRow(sourceId, day(0))).toMatchObject({
    reported: null,
    collected: null,
  });
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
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
    listSlicePage: async (options) => {
      const page = await (
        options.slice === OWED_SLICE ? retryWalk : walk
      ).listSlicePage(options);
      return options.slice === OWED_SLICE
        ? {
            ...page,
            totalPages: 2,
            items: options.page === 0 ? page.items : [],
          }
        : page;
    },
    buildDecision: async () => ({ type: "unkeyable" }),
  };
  expect(
    await runUnitWith({ sourceId, reconciliation, sliceIngestBudget: 1 }),
  ).toMatchObject({ type: "yielded" });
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

test("verification can paginate without losing the single-page application order", async () => {
  const sourceId = await seedSource();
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
  expect(
    await runUnitWith({ sourceId, reconciliation, sliceIngestBudget: 1 }),
  ).toMatchObject({ type: "yielded" });
  expect(await runUnitWith({ sourceId, reconciliation })).toMatchObject({
    type: "worked",
  });
  expect(listed).toHaveLength(3);
  expect(builds).toEqual(LISTING_ITEMS);
});

import { panic, Result, TaggedError } from "better-result";
import { afterAll, afterEach, beforeAll, setSystemTime, spyOn } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  PUBLISHER_REQUEST,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  SyncPage,
  UnreadListedItem,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import type { SourceRawPartPresence } from "@stll/case-law-ingestion-core/source-raw-envelope";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources, relations } from "@/api/db/schema";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { resetPublisherGateFixtures } from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  CorpusPackError,
  type EncodedPack,
} from "@/api/lib/legal-search/corpus-pack";
import type { StartCycleDeadlineOptions } from "@/api/lib/legal-search/cycle-deadline";
import { logger } from "@/api/lib/observability/logger";
import { MissingCorpusObjectError } from "@/api/lib/s3";
import {
  controlledSourceRowFields,
  fixtureProceedingCheck,
} from "@/api/tests/helpers/controlled-source-row";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

/** Fixture paths are relative to the ingestion modules. */
const INGESTION_DIRECTORY = new URL(
  "../../handlers/case-law/ingestion/",
  import.meta.url,
);

/** An unreachable corpus object store, as the fixture stands in for it. */
class PackNotReadableError extends TaggedError("PackNotReadableError")<{
  message: string;
}> {}

type StoredReads = {
  /** Runs before each corpus read, where a lost lease or an ending cycle lands. */
  beforePackRead: (() => Promise<void>) | undefined;
  /** Reads stored raw payloads kept out of their rows, where a test sets one. */
  storedRawReader:
    Parameters<typeof runIngestionPipeline>[0]["readStoredRaw"] | undefined;
};

export const withLogicalPublisherWaits =
  <Case>(run: (fixture: Case) => Promise<void>) =>
  async (fixture: Case): Promise<void> => {
    // Completing the timer lets the local gate advance its logical clock.
    const pacing = spyOn(Bun, "sleep").mockImplementation(async () => {
      await Promise.resolve();
    });
    try {
      await run(fixture);
    } finally {
      pacing.mockRestore();
    }
  };

/**
 * Collects the stored-copy failure records at either severity, since the
 * failure owner, not the call site, decides which one a failure gets.
 */
export const watchStoredCopyFailures = () => {
  const warn = spyOn(logger, "warn");
  const error = spyOn(logger, "error");
  return {
    records: () =>
      [...warn.mock.calls, ...error.mock.calls]
        .filter(
          ([event]) =>
            event === "case_law.ingestion.canary_stored_copy_unreadable",
        )
        .map(([, attributes]) => attributes),
    mismatches: () =>
      warn.mock.calls
        .filter(
          ([event]) => event === "case_law.document_canary.payload_mismatched",
        )
        .map(([, attributes]) => attributes),
    restore: () => {
      warn.mockRestore();
      error.mockRestore();
    },
  };
};

/** Keeps the document in the row, as a deployment without a corpus does. */
export const postgresOnly: CaseLawCorpusDependencies = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => panic("a postgres-only write must not transfer packs"),
  },
};

/** Whether a stored row keeps its document in the corpus, not in the row. */
export const storedCanonically = (row: {
  fulltext: string | null;
  textS3Key: string | null;
  corpusMirrorStatus: string;
}) =>
  row.fulltext === null &&
  row.textS3Key !== null &&
  row.corpusMirrorStatus === "settled";

/**
 * A decision whose text is blank while its sections carry the body, so the
 * writer still keeps it in the corpus.
 */
export const withBlankText = (
  input: IngestionResult,
  fulltext: string,
): IngestionResult => ({
  ...input,
  fulltext,
  sections: [
    { index: 0, type: "ruling", title: null, text: "Nejvyšší soud rozhodl." },
  ],
});

/** The pack a canonical row's text object lives in. */
export const textPackOf = (row: { textS3Key: string | null }): string => {
  const location = parseCorpusLocation(
    row.textS3Key ?? panic("Expected a text object"),
  );
  return location.type === "packed"
    ? location.packKey
    : panic("Expected a packed text object");
};

export const BASE = {
  court: "Nejvyšší soud",
  country: "CZE",
  language: "cs",
  decisionDate: "2024-01-10",
  decisionType: "usnesení",
  textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
} as const;

export const fullDecision = (id: string): IngestionResult =>
  plainTextIngestionResult({
    ...BASE,
    caseNumber: `21 Cdo ${id}/2024`,
    sourceDocumentId: id,
    fulltext: `Nejvyšší soud rozhodl ve věci ${id}.`,
    metadata: { senate: "21" },
    rawHash: `full-${id}`,
    documentAst: {},
  });

export const listingOf = (id: string): UnreadListedItem["listing"] => ({
  ...plainTextIngestionResult({
    ...BASE,
    caseNumber: `21 Cdo ${id}/2024`,
    sourceDocumentId: id,
    isListingOnly: true,
    metadata: { senate: "21" },
    rawHash: `listing-${id}`,
    documentAst: {},
  }),
  sourceDocumentId: id,
  isListingOnly: true,
});

export const noContent = (id: string): UnreadListedItem => ({
  listing: listingOf(id),
  outcome: { type: "unavailable", cause: { kind: "no-content", status: 204 } },
});

export const emptyServerError = (id: string): UnreadListedItem => ({
  listing: listingOf(id),
  outcome: { type: "unavailable", cause: { kind: "status", status: 500 } },
});

export const forbidden = (id: string): UnreadListedItem => ({
  listing: listingOf(id),
  outcome: {
    type: "refused",
    status: 403,
    scope: "document",
    cause: { kind: "http-status", retryAfter: null },
  },
});

export const fixtureText = async (
  name: string,
  directory = "adapters",
): Promise<string> => {
  const file = Bun.file(
    new URL(`${directory}/__fixtures__/${name}`, INGESTION_DIRECTORY),
  );
  return name.endsWith(".gz")
    ? new TextDecoder().decode(Bun.gunzipSync(await file.bytes()))
    : await file.text();
};

const REDACTION_CHECK = "case_law_decisions_redacted_payload_erased";

type RunSourceCycleOptions = {
  maxDecisions?: number;
  dbSlot?: Parameters<typeof runIngestionPipeline>[0]["dbSlot"];
  cycleBudget?: StartCycleDeadlineOptions;
  caseLawCorpus?: CaseLawCorpusDependencies;
};

/**
 * A database, an object store and a corpus for crawl cycles that run as the
 * deployment does. Registers the hooks of the file that calls it; the
 * database opens in its `beforeAll`.
 */
export const registerIngestionCycleFixture = () => {
  let client: Awaited<ReturnType<typeof createTestPglite>>;
  let db: ReturnType<typeof drizzle>;
  let scopedDb: ScopedDb;
  let fakeS3: FakeS3;

  beforeAll(async () => {
    client = await createTestPglite();
    db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
    });
    // The pipeline runs as the deployment's ingestion role.
    scopedDb = createIngestionRoleScopedDb(db);
    fakeS3 = startFakeS3();
    // timeout: the first open of a run installs the whole schema.
  }, 120_000);

  afterAll(async () => {
    fakeS3.stop();
    await client.close();
  });

  const originalFetchPage = czNsAdapter.fetchPage;
  const testFetchState = createTestFetch();

  afterEach(() => {
    czNsAdapter.fetchPage = originalFetchPage;
    testFetchState.restore();
    setSystemTime();
    resetPublisherGateFixtures();
  });

  /** Every pack the canonical writes of this file handed to the transfer. */
  const transferred: EncodedPack[] = [];
  /** Packs whose reads fail, as an unreachable corpus object store does. */
  const unreadablePacks = new Set<string>();
  /** Packs the corpus object store no longer holds. */
  const lostPacks = new Set<string>();
  /** Packs whose bytes come back other than they were stored. */
  const alteredPacks = new Set<string>();
  const storedReads: StoredReads = {
    beforePackRead: undefined,
    storedRawReader: undefined,
  };

  const corpus: CaseLawCorpusDependencies = {
    mode: "canonical",
    transfer: {
      layout: "packs",
      writeObjects: refuseObjectWrites,
      putPacks: async ({ packs }) => {
        transferred.push(...packs);
        return await Promise.resolve(Result.ok(undefined));
      },
    },
    readBytes: {
      readRange: async ({ key, offset, length }) => {
        await storedReads.beforePackRead?.();
        if (lostPacks.has(key)) {
          throw new MissingCorpusObjectError({
            message: `Pack not stored: ${key}`,
            key,
          });
        }
        const pack = transferred.find(({ packKey }) => packKey === key);
        if (pack === undefined || unreadablePacks.has(key)) {
          throw new PackNotReadableError({
            message: `Pack not readable: ${key}`,
          });
        }
        const bytes = pack.bytes.slice(offset, offset + length);
        if (alteredPacks.has(key)) {
          bytes[0] = ((bytes[0] ?? 0) + 1) % 256;
        }
        return await Promise.resolve(bytes);
      },
    },
  };

  /** A canonical write whose upload never lands, so its mirror stays pending. */
  const unsettledUpload: CaseLawCorpusDependencies = {
    ...corpus,
    transfer: {
      layout: "packs",
      writeObjects: refuseObjectWrites,
      putPacks: async () =>
        await Promise.resolve(
          Result.err(
            new CorpusPackError({ message: "Fixture upload refused" }),
          ),
        ),
    },
  };

  let observationOrder = 0n;

  /** Stores a decision through the ingestion writer and returns its row. */
  const storeDecision = async (
    sourceId: SafeId<"caseLawSource">,
    input: IngestionResult,
    storage: CaseLawCorpusDependencies = corpus,
  ) => {
    observationOrder += 1n;
    const processed = await processDecision({
      input,
      observationOrder,
      sourceId,
      scopedDb,
      observedAt: new Date(
        Date.UTC(2026, 0, 1, 0, 0, Number(observationOrder)),
      ),
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus: storage,
    });
    processed.unwrap("Expected the pipeline to store the fixture observation");
    return (
      (await decisionRow(
        sourceId,
        input.sourceDocumentId ?? panic("Expected a keyed decision"),
      )) ?? panic(`Expected ${String(input.sourceDocumentId)} to be stored`)
    );
  };

  /** A fresh source under the registered adapter key the tests drive. */
  const crawlSource = async (
    adapterKey: AdapterKey = ADAPTER_KEYS.CZ_NS,
    cursor: string | null = "page-1",
  ): Promise<SafeId<"caseLawSource">> => {
    await db
      .update(caseLawSources)
      .set({ adapterKey: sql`'retired-' || ${caseLawSources.id}` })
      .where(eq(caseLawSources.adapterKey, adapterKey));
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey,
      name: "unread items fixture",
      syncCursor: cursor,
      ...controlledSourceRowFields(adapterKey),
    });
    return sourceId;
  };

  /** One crawl cycle over one page; returns where the cursor stands after it. */
  const cycle = async (
    sourceId: SafeId<"caseLawSource">,
    page: Omit<SyncPage, "nextCursor" | "publisherRequest">,
  ) => {
    czNsAdapter.fetchPage = async () =>
      Result.ok({
        ...page,
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        nextCursor: "page-2",
      });
    return await runSourceCycle(sourceId);
  };

  const runSourceCycle = async (
    sourceId: SafeId<"caseLawSource">,
    {
      maxDecisions,
      dbSlot,
      cycleBudget,
      caseLawCorpus = corpus,
    }: RunSourceCycleOptions = {},
  ) => {
    const outcome = await withCaseLawSourceIngestionLease(
      { scopedDb, sourceId },
      async (sourceLease) =>
        await runIngestionPipeline({
          publisherGate: getPublisherRequestGate(),
          checkPublisherProceedings: fixtureProceedingCheck(
            sourceLease.source.adapterKey,
          ),
          source: sourceLease.source,
          sourceLease,
          scopedDb,
          maxPages: 1,
          ...(maxDecisions === undefined ? {} : { maxDecisions }),
          ...(dbSlot === undefined ? {} : { dbSlot }),
          ...(cycleBudget === undefined ? {} : { cycle: cycleBudget }),
          ...(storedReads.storedRawReader === undefined
            ? {}
            : { readStoredRaw: storedReads.storedRawReader }),
          corpus: caseLawCorpus,
        }),
    );
    return outcome ?? panic("expected the source lease to be free");
  };

  const insertCanary = async ({
    sourceId,
    documentId,
    payload,
    createdAt,
    parts,
    partPresence,
    fulltext = "The stored ruling is preserved byte for byte.",
  }: {
    sourceId: SafeId<"caseLawSource">;
    documentId: string;
    payload: unknown;
    createdAt: Date;
    fulltext?: string;
    parts?: Record<string, string>;
    partPresence?: SourceRawPartPresence;
  }) => {
    const id = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id,
      sourceId,
      sourceDocumentId: documentId,
      country: "POL",
      language: "pl",
      court: "Fixture court",
      caseNumber: `Decision ${documentId}`,
      fulltext,
      sourceRaw: encodeSourceRawEnvelope({
        ...parts,
        listing: JSON.stringify(payload),
      }),
      sourceRawPartPresence: partPresence,
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      createdAt,
    });
    return id;
  };

  /**
   * Redacts a row as one redacted before the erasure check existed: its
   * payload stays. The check is added without validating existing rows, so
   * such a row can be in a deployment's table.
   */
  const redactAsBeforeTheCheck = async (
    decisionId: SafeId<"caseLawDecision">,
  ) => {
    const { rows } = await db.execute<{ definition: string }>(
      sql`select pg_get_constraintdef(oid) as definition from pg_constraint where conname = ${REDACTION_CHECK}`,
    );
    const definition = (
      rows[0]?.definition ?? panic("Expected the check")
    ).replace(/\s+NOT VALID$/u, "");
    await db.execute(
      sql`alter table case_law_decisions drop constraint ${sql.identifier(REDACTION_CHECK)}`,
    );
    try {
      await db
        .update(caseLawDecisions)
        .set({ redactedAt: new Date("2025-01-02T00:00:00Z") })
        .where(eq(caseLawDecisions.id, decisionId));
    } finally {
      await db.execute(
        sql`alter table case_law_decisions add constraint ${sql.identifier(REDACTION_CHECK)} ${sql.raw(definition)} not valid`,
      );
    }
  };

  const sourceState = async (sourceId: SafeId<"caseLawSource">) =>
    (
      await db
        .select({
          cursor: caseLawSources.syncCursor,
          config: caseLawSources.config,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
    ).at(0) ?? panic("the source row is gone");

  const decisionRow = async (
    sourceId: SafeId<"caseLawSource">,
    sourceDocumentId: string,
  ) =>
    (
      await db
        .select()
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            eq(caseLawDecisions.sourceDocumentId, sourceDocumentId),
          ),
        )
    ).at(0);

  return {
    database: () => ({ client, db }),
    /** The store this file's cycles write their source payloads to. */
    sourceObjects: () => fakeS3,
    testFetchState,
    transferred,
    unreadablePacks,
    lostPacks,
    alteredPacks,
    storedReads,
    storeDecision,
    crawlSource,
    cycle,
    runSourceCycle,
    insertCanary,
    redactAsBeforeTheCheck,
    sourceState,
    decisionRow,
    corpus,
    unsettledUpload,
  };
};

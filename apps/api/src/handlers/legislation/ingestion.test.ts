import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { createSha256, sha256Hex as hashSha256Hex } from "@stll/sha256/node";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  corpusAddressHolds,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import {
  legislationSourceHash,
  runLegislationIngestion,
} from "@/api/handlers/legislation/ingestion";
import type {
  LegislationCorpusDependencies,
  ProcessLegislationResult,
} from "@/api/handlers/legislation/ingestion";
import { createSafeId } from "@/api/lib/branded-types";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { holdCorpusAddressTx } from "@/api/lib/legal-search/corpus-address-holds";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { packJurisdictionPrefix } from "@/api/lib/legal-search/corpus-pack";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import { buildHtmlDocumentAst } from "@/api/lib/legal-search/document-builders/html-document-ast";
import {
  EFFECTIVE_CONSOLIDATION,
  type LegislationExpressionClassification,
} from "@/api/lib/legal-search/legislation-expression-classification";
import type {
  LegislationAmendmentSnapshot,
  LegislationDocumentInput,
  LegislationSourceAdapter,
  LegislationSyncPage,
} from "@/api/lib/legal-search/legislation-ingestion-types";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import type { WriteRawSourcePayload } from "@/api/lib/legal-search/raw-source-storage";
import { logger } from "@/api/lib/observability/logger";
import * as failureObservation from "@/api/lib/observability/observe-failure";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

// Validates the legislation ingestion entry: store + upsert + source-hash
// dedup, the payload round trip, and the runner's URL boundary. The
// corpus storage mode is "off" in tests, so no S3 is touched; the raw-payload
// write is injected.

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

const sourceId = createSafeId<"legislationSource">();
const runnerSourceId = createSafeId<"legislationSource">();
const heldCursorSourceId = createSafeId<"legislationSource">();
const coverageSourceId = createSafeId<"legislationSource">();
const countryRefusalSourceId = createSafeId<"legislationSource">();

beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });

    await db.insert(corpusIndexGenerations).values({
      family: "legislation",
      generation: "legislation_v2",
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS.legislation_v2,
      ),
      status: "building",
    });
    await db.insert(legislationSources).values([
      {
        id: sourceId,
        adapterKey: "test",
        name: "Test legislation source",
      },
      {
        id: runnerSourceId,
        adapterKey: "test-runner",
        name: "Test legislation runner source",
      },
      {
        id: heldCursorSourceId,
        adapterKey: "test-runner-held-cursor",
        name: "Test legislation held-cursor source",
        syncCursor: "page-1",
      },
      {
        id: countryRefusalSourceId,
        expressionNamespace: "test-runner",
        adapterKey: "test-runner-country-refusal",
        name: "Country refusal runner",
        syncCursor: "country-page-1",
      },
      {
        id: coverageSourceId,
        adapterKey: "test-runner-coverage",
        name: "Test legislation coverage source",
      },
    ]);

    scopedDb = async (fn) =>
      await db.transaction(async (tx) => await fn(testTransaction(tx)));
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  if (client !== undefined) {
    await client.close();
  }
});

const docInput = (fulltext: string) => ({
  sourceId,
  eli: "SK/2020/40",
  title: "Civil Code",
  country: "SVK",
  language: "sk",
  documentType: "act",
  status: "current" as const,
  effectiveDate: "2020-01-01",
  version: { type: "unversioned" } as const,
  fulltext,
  rawHash: hashSha256Hex(fulltext),
});

/** Narrow to the branch that wrote a row; anything else fails the test. */
const stored = (result: ProcessLegislationResult) => {
  if (result.type !== "stored") {
    throw new Error(`expected a stored document, got ${result.type}`);
  }
  return result;
};

/** Records what the object-storage write was asked to persist. */
const recordingRawWriter = () => {
  const calls: Parameters<WriteRawSourcePayload>[0][] = [];
  const write: WriteRawSourcePayload = async (options) => {
    calls.push(options);
    const hasher = createSha256();
    hasher.update(options.data);
    return await Promise.resolve(
      `${options.owner.family}/raw/${options.owner.sourceId}/${hasher.digest("hex")}`,
    );
  };
  return { calls, write };
};

test("ingesting a legislation document inserts a row with its fields", async () => {
  // Its own ELI: the suite shares one database, so a test that asserts an
  // insert cannot key on a row the upsert tests below also write.
  const result = stored(
    await processSingleLegislationDocument(
      { ...docInput("the obligations of the parties"), eli: "SK/2020/39" },
      scopedDb,
    ),
  );
  expect(result.inserted).toBe(true);
  expect(result.skipped).toBe(false);

  const [row] = await db
    .select({
      eli: legislationDocuments.eli,
      status: legislationDocuments.status,
      country: legislationDocuments.country,
      sourceHash: legislationDocuments.sourceHash,
    })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, result.id));
  expect(row?.eli).toBe("SK/2020/39");
  expect(row?.status).toBe("current");
  expect(row?.country).toBe("SVK");
  expect(row?.sourceHash).toBeTruthy();
});

test("re-ingesting identical content is skipped (source-hash dedup)", async () => {
  const first = stored(
    await processSingleLegislationDocument(
      docInput("a stable consolidated text"),
      scopedDb,
    ),
  );
  const again = stored(
    await processSingleLegislationDocument(
      docInput("a stable consolidated text"),
      scopedDb,
    ),
  );
  expect(again.id).toBe(first.id);
  expect(again.skipped).toBe(true);
  expect(again.inserted).toBe(false);
});

test("changed content updates the same row (new consolidation text)", async () => {
  const first = stored(
    await processSingleLegislationDocument(
      docInput("original wording"),
      scopedDb,
    ),
  );
  const updated = stored(
    await processSingleLegislationDocument(
      docInput("amended wording"),
      scopedDb,
    ),
  );
  expect(updated.id).toBe(first.id);
  expect(updated.skipped).toBe(false);
  expect(updated.inserted).toBe(false);
});

test("metadata-only change updates the row (same text, new status)", async () => {
  const first = stored(
    await processSingleLegislationDocument(
      docInput("text that does not change"),
      scopedDb,
    ),
  );
  const updated = stored(
    await processSingleLegislationDocument(
      {
        ...docInput("text that does not change"),
        status: "repealed",
      },
      scopedDb,
    ),
  );
  expect(updated.id).toBe(first.id);
  expect(updated.skipped).toBe(false);
  expect(updated.inserted).toBe(false);

  const [row] = await db
    .select({ status: legislationDocuments.status })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, first.id));
  expect(row?.status).toBe("repealed");
});

test("a publisher's last day in force is stored as the corpus's exclusive close", async () => {
  // eSbírka closes the pre-flexinovela zákoník práce consolidation on
  // 2025-05-31, its last day in force. The row has to close on 2025-06-01,
  // or a point-in-time read of 2025-05-31 finds no version; the conversion
  // happens here, once, and never in a connector.
  const consolidation = (end: "2025-05-31" | "2025-06-01") => ({
    ...docInput("pre-flexinovela wording"),
    eli: "eli/cz/sb/2006/262",
    version: {
      type: "consolidation" as const,
      validFrom: "2025-01-01",
      end: { type: "last-day-in-force" as const, on: end },
    },
  });
  const first = stored(
    await processSingleLegislationDocument(
      consolidation("2025-05-31"),
      scopedDb,
    ),
  );
  const [row] = await db
    .select({
      versionValidFrom: legislationDocuments.versionValidFrom,
      versionValidTo: legislationDocuments.versionValidTo,
    })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, first.id));
  expect(row).toEqual({
    versionValidFrom: "2025-01-01",
    versionValidTo: "2025-06-01",
  });

  // The stored close is in the dedup hash: a publisher that moves the last
  // day refreshes the row rather than dedup-skipping on the same text.
  const moved = stored(
    await processSingleLegislationDocument(
      consolidation("2025-06-01"),
      scopedDb,
    ),
  );
  expect(moved.id).toBe(first.id);
  expect(moved.skipped).toBe(false);
});

test("a version whose window does not meet its neighbour's is reported at ingest", async () => {
  const consolidation = (
    validFrom: string,
    end: { type: "exclusive"; on: string } | { type: "open" },
  ) => ({
    ...docInput(`wording from ${validFrom}`),
    eli: "eli/cz/sb/2000/1",
    version: { type: "consolidation" as const, validFrom, end },
  });
  const reported = spyOn(logger, "error");
  try {
    // Two windows that meet edge to edge: nothing to report, in either order
    // of arrival.
    stored(
      await processSingleLegislationDocument(
        consolidation("2020-01-01", { type: "exclusive", on: "2021-01-01" }),
        scopedDb,
      ),
    );
    stored(
      await processSingleLegislationDocument(
        consolidation("2021-01-01", { type: "exclusive", on: "2022-01-01" }),
        scopedDb,
      ),
    );
    expect(reported).not.toHaveBeenCalled();

    // A third that opens the day after the second closes: the shape of an
    // inclusive end date passed through as the exclusive bound. Declaring it
    // `exclusive` is the connector's mistake, and this is where it surfaces.
    stored(
      await processSingleLegislationDocument(
        consolidation("2022-01-02", { type: "open" }),
        scopedDb,
      ),
    );
    expect(reported).toHaveBeenCalledTimes(1);
    expect(reported.mock.calls[0]?.[0]).toBe(
      "legislation.ingestion.version_window_discontiguous",
    );
    expect(reported.mock.calls[0]?.[1]).toMatchObject({
      eli: "eli/cz/sb/2000/1",
      earlierValidFrom: "2021-01-01",
      earlierValidTo: "2022-01-01",
      laterValidFrom: "2022-01-02",
      junction: "inclusive-end",
    });
  } finally {
    reported.mockRestore();
  }
});

test("a changed observation fingerprint alone refreshes the row", async () => {
  const base = {
    ...docInput("wording a later parser will read differently"),
    eli: "SK/2020/41",
  };
  const first = stored(await processSingleLegislationDocument(base, scopedDb));
  // Everything the parser produced is identical; only the publisher's own
  // payload moved. Without rawHash in the dedup hash this is a permanent
  // skip, and the row can never be refreshed once the parser catches up.
  const refreshed = stored(
    await processSingleLegislationDocument(
      { ...base, rawHash: `${base.rawHash}-v2` },
      scopedDb,
    ),
  );
  expect(refreshed.id).toBe(first.id);
  expect(refreshed.skipped).toBe(false);
});

/**
 * Source hashes computed before versions carried a classification. Every row
 * stored then is untyped, and an untyped version must keep hashing to these
 * bytes, or each re-ingest of the whole corpus rewrites every row.
 */
const HASH_INPUT = {
  sourceId,
  eli: "eli/cz/sb/2012/89",
  title: "Občanský zákoník",
  country: "CZE",
  language: "cs",
  documentType: "act",
  status: "current",
  effectiveDate: "2014-01-01",
  version: { type: "unversioned" },
  fulltext: "§ 1 Předmět úpravy",
  metadata: {
    versionIri: "https://example.test/eli/cz/sb/2012/89/2014-01-01",
  },
  rawHash: "raw-2012-89-2014-01-01",
} as const satisfies LegislationDocumentInput;
const UNTYPED_HASHES = [
  {
    window: { versionValidFrom: "2014-01-01", versionValidTo: "2020-01-01" },
    expressionKind: "consolidation",
    hash: "d6a8e1e4144df6959d7f641e5cd51643662a1ac7e3e01f027bcdccf50f842012",
  },
  {
    window: { versionValidFrom: null, versionValidTo: null },
    expressionKind: "unversioned",
    hash: "1961dfa82f21ccbc93bd454a86cf3ba84980f03ceeab8440947f030b22ecc4b8",
  },
] as const;

test("an untyped version hashes to the bytes it had before classifications", () => {
  for (const { window, expressionKind, hash } of UNTYPED_HASHES) {
    expect(
      legislationSourceHash(HASH_INPUT, window, {
        ...EFFECTIVE_CONSOLIDATION,
        expressionKind,
      }),
    ).toBe(hash);
  }
});

test("an amendment snapshot without a named channel hashes to the bytes it had before channels", () => {
  const { window, expressionKind } = UNTYPED_HASHES[0];
  const classification = { ...EFFECTIVE_CONSOLIDATION, expressionKind };
  const hash = (amendments: LegislationAmendmentSnapshot) =>
    legislationSourceHash(
      { ...HASH_INPUT, amendments },
      window,
      classification,
    );
  const observedAt = "2026-10-20T10:00:00Z";
  const preChannelHash =
    "0244f3672faa2c2775e08fa8ffd086d22d8f5bf71616db1d3300f9991ec87d84";
  expect(
    hash({ observedAt, relations: [], coverage: { type: "complete" } }),
  ).toBe(preChannelHash);
  expect(
    hash({
      channel: "legacy",
      observedAt,
      relations: [],
      coverage: { type: "complete" },
    }),
  ).toBe(preChannelHash);
  expect(
    hash({
      channel: "bulk",
      observedAt,
      relations: [],
      coverage: { type: "complete" },
    }),
  ).not.toBe(preChannelHash);
});

test("publication evidence moves the source hash only where a source states it", () => {
  const { window, expressionKind, hash } = UNTYPED_HASHES[0];
  const classification = { ...EFFECTIVE_CONSOLIDATION, expressionKind };
  const hashWith = (
    wordingPublication: LegislationDocumentInput["wordingPublication"],
  ) =>
    legislationSourceHash(
      { ...HASH_INPUT, wordingPublication },
      window,
      classification,
    );

  expect(hashWith(undefined)).toBe(hash);
  const stated = [
    hashWith({ type: "incomplete-evidence" }),
    hashWith({ type: "published", on: "2024-02-09", act: "32011L0083R(05)" }),
    hashWith({ type: "published", on: "2024-02-10", act: "32011L0083R(05)" }),
    hashWith({ type: "published", on: "2024-02-09", act: "32019L2161" }),
  ];
  expect(new Set([hash, ...stated]).size).toBe(stated.length + 1);
});

test("a typed classification moves the source hash, and each one differently", () => {
  const { window, hash } = UNTYPED_HASHES[0];
  const typed = [
    { ...EFFECTIVE_CONSOLIDATION, expressionKind: "promulgated" },
    { ...EFFECTIVE_CONSOLIDATION, expressionKind: "as-published" },
    {
      ...EFFECTIVE_CONSOLIDATION,
      windowDisposition: "withdrawn",
      windowDispositionBasis: "publisher-unlisted",
    },
    {
      ...EFFECTIVE_CONSOLIDATION,
      windowDisposition: "withdrawn",
      windowDispositionBasis: "listed-not-stored",
    },
    {
      ...EFFECTIVE_CONSOLIDATION,
      windowDisposition: "invalid-window",
      windowDispositionBasis: "reversed",
    },
  ] as const satisfies readonly LegislationExpressionClassification[];
  const hashes = typed.map((classification) =>
    legislationSourceHash(HASH_INPUT, window, classification),
  );

  expect(hashes).not.toContain(hash);
  expect(new Set(hashes).size).toBe(typed.length);
});

test("the publisher's payload round-trips onto the row", async () => {
  const sourceRaw =
    '<html lang="sk"><body><div class="paragraf" id="paragraf-1">§ 1</div></body></html>';
  const raw = recordingRawWriter();
  const result = stored(
    await processSingleLegislationDocument(
      {
        ...docInput("the consolidated wording"),
        eli: "SK/2020/42",
        sourceRaw,
        sourceRawContentType: "text/html; charset=utf-8",
      },
      scopedDb,
      { writeSourceRaw: raw.write },
    ),
  );

  expect(raw.calls).toHaveLength(1);
  expect(raw.calls[0]?.data).toBe(sourceRaw);
  expect(raw.calls[0]?.contentType).toBe("text/html; charset=utf-8");
  expect(raw.calls[0]?.owner.family).toBe("legislation");

  const [row] = await db
    .select({
      sourceRawS3Key: legislationDocuments.sourceRawS3Key,
      sourceRawContentType: legislationDocuments.sourceRawContentType,
    })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, result.id));
  const expectedKey = `legislation/raw/${sourceId}/${hashSha256Hex(sourceRaw)}`;
  expect(row?.sourceRawS3Key).toBe(expectedKey);
  expect(row?.sourceRawContentType).toBe("text/html; charset=utf-8");
});

test("a later observation without a payload keeps the stored one", async () => {
  const sourceRaw = "<html><body>original capture</body></html>";
  const raw = recordingRawWriter();
  const base = { ...docInput("first wording"), eli: "SK/2020/43", sourceRaw };
  const first = stored(
    await processSingleLegislationDocument(base, scopedDb, {
      writeSourceRaw: raw.write,
    }),
  );
  const refreshed = stored(
    await processSingleLegislationDocument(
      { ...docInput("second wording"), eli: "SK/2020/43" },
      scopedDb,
      { writeSourceRaw: raw.write },
    ),
  );
  expect(refreshed.id).toBe(first.id);

  const [row] = await db
    .select({ sourceRawS3Key: legislationDocuments.sourceRawS3Key })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, first.id));
  expect(row?.sourceRawS3Key).toBe(
    `legislation/raw/${sourceId}/${hashSha256Hex(sourceRaw)}`,
  );
});

test("a failed payload write stores no row at all", async () => {
  const failing: WriteRawSourcePayload = async () =>
    await Promise.reject(new Error("object storage unavailable"));
  const result = await processSingleLegislationDocument(
    {
      ...docInput("wording whose payload cannot be stored"),
      eli: "SK/2020/44",
      sourceRaw: "<html><body>unstorable</body></html>",
    },
    scopedDb,
    { writeSourceRaw: failing },
  );
  expect(result.type).toBe("source-raw-write-failed");

  const rows = await db
    .select({ id: legislationDocuments.id })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.eli, "SK/2020/44"));
  expect(rows).toHaveLength(0);
});

const PUBLISHER_ORIGIN = "https://legislation.example.gov";

const runnerDocument = (
  eli: string,
  documentUrl: string,
): LegislationDocumentInput => ({
  sourceId: runnerSourceId,
  eli,
  title: "An act",
  country: "SVK",
  language: "sk",
  version: { type: "unversioned" },
  fulltext: "the wording",
  documentUrl,
  rawHash: hashSha256Hex(eli),
});

const answeredPage = (
  page: Omit<LegislationSyncPage, "publisherRequest">,
): LegislationSyncPage => ({
  ...page,
  publisherRequest: PUBLISHER_REQUEST.ANSWERED,
});

const runnerAdapter = (
  page: Omit<LegislationSyncPage, "publisherRequest">,
): LegislationSourceAdapter => ({
  key: "test-runner",
  name: "Test runner adapter",
  outboundHostPolicy: { type: "exact-origin", origins: [PUBLISHER_ORIGIN] },
  fetchPage: async () => await Promise.resolve(Result.ok(answeredPage(page))),
  minRequestIntervalMs: 0,
  getTotalCount: async () =>
    await Promise.resolve({
      type: "count",
      total: 2,
      basis: "publisher-stated",
    } as const),
  reconciliation: {
    type: "unsupported",
    reason: "the fake publishes no addressable slices",
  },
});

test("a document URL off the adapter's declared origins is nulled, not dropped", async () => {
  const id = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values({
    id,
    adapterKey: "runner-url-policy",
    name: "Legislation URL policy",
  });
  const result = await runLegislationIngestion({
    adapter: runnerAdapter({
      documents: [
        runnerDocument("SVK/act/1", `${PUBLISHER_ORIGIN}/act/1`),
        // The shape the URL boundary exists for: a publisher payload that
        // points the ingestion worker at the instance metadata service.
        runnerDocument("SVK/act/2", "http://169.254.169.254/latest/meta-data/"),
      ].map((document) => ({ ...document, sourceId: id })),
      nextCursor: null,
    }),
    source: { id, syncCursor: null },
    scopedDb,
    signal: new AbortController().signal,
  });

  expect(result.urlsRefused).toBe(1);
  // Both documents are stored: the statute survives its off-policy link.
  expect(result.inserted).toBe(2);

  const rows = await db
    .select({
      eli: legislationDocuments.eli,
      documentUrl: legislationDocuments.documentUrl,
    })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.sourceId, id))
    .orderBy(legislationDocuments.eli);
  expect(rows).toEqual([
    { eli: "SVK/act/1", documentUrl: `${PUBLISHER_ORIGIN}/act/1` },
    { eli: "SVK/act/2", documentUrl: null },
  ]);
});

test("a document naming a foreign source is stored under the source being run", async () => {
  const result = await runLegislationIngestion({
    adapter: runnerAdapter({
      documents: [
        {
          ...runnerDocument("SVK/act/3", `${PUBLISHER_ORIGIN}/act/3`),
          // What an adapter that guessed its own identity would emit.
          sourceId,
        },
      ],
      nextCursor: null,
    }),
    source: { id: runnerSourceId, syncCursor: null },
    scopedDb,
    signal: new AbortController().signal,
  });
  expect(result.inserted).toBe(1);

  const rows = await db
    .select({ sourceId: legislationDocuments.sourceId })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.eli, "SVK/act/3"));
  expect(rows).toEqual([{ sourceId: runnerSourceId }]);
});

test("the last of two listings of one version on a page is the stored one", async () => {
  const listed = runnerDocument("SVK/act/6", `${PUBLISHER_ORIGIN}/act/6`);
  await runLegislationIngestion({
    adapter: runnerAdapter({
      documents: [
        { ...listed, title: "First listing" },
        { ...listed, title: "Last listing" },
      ],
      nextCursor: null,
    }),
    source: { id: runnerSourceId, syncCursor: null },
    scopedDb,
    signal: new AbortController().signal,
  });

  const rows = await db
    .select({ title: legislationDocuments.title })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.eli, "SVK/act/6"));
  expect(rows).toEqual([{ title: "Last listing" }]);
});

test("a page the runner fetched is a live listing, so it restores a version withdrawn for being unlisted", async () => {
  const run = async () =>
    await runLegislationIngestion({
      adapter: runnerAdapter({
        documents: [runnerDocument("SVK/act/5", `${PUBLISHER_ORIGIN}/act/5`)],
        nextCursor: null,
      }),
      source: { id: runnerSourceId, syncCursor: null },
      scopedDb,
      signal: new AbortController().signal,
    });
  const disposition = async () =>
    await db
      .select({ disposition: legislationDocuments.windowDisposition })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.eli, "SVK/act/5"));

  await run();
  await db
    .update(legislationDocuments)
    .set({
      windowDisposition: "withdrawn",
      windowDispositionBasis: "publisher-unlisted",
    })
    .where(eq(legislationDocuments.eli, "SVK/act/5"));
  const withdrawn = await disposition();
  await run();

  expect(withdrawn).toEqual([{ disposition: "withdrawn" }]);
  expect(await disposition()).toEqual([{ disposition: "effective" }]);
});

test("a page the adapter could not fetch holds the cursor", async () => {
  const adapter = runnerAdapter({ documents: [], nextCursor: null });
  let fetchCalls = 0;
  const failing: LegislationSourceAdapter = {
    ...adapter,
    fetchPage: async () => {
      fetchCalls += 1;
      return await Promise.resolve(
        Result.err(
          new AdapterFetchError({
            message: "publisher unavailable",
            adapterKey: "test-runner",
            cursor: "page-1",
          }),
        ),
      );
    },
  };
  const result = await runLegislationIngestion({
    adapter: failing,
    source: { id: heldCursorSourceId, syncCursor: "page-1" },
    scopedDb,
    signal: new AbortController().signal,
  });
  // The page this cursor names was never read, so advancing past it would
  // skip whatever it held, permanently: a forward-only cursor never returns.
  expect(result.nextCursor).toBe("page-1");
  expect(result.inserted).toBe(0);
  // One attempt: without the break the cycle would re-ask a down publisher
  // once per page budget, and the two assertions above would still hold.
  expect(fetchCalls).toBe(1);
});

const unavailable = (cursor: string | null) =>
  Result.err(
    new AdapterFetchError({
      message: "publisher unavailable",
      adapterKey: "test-runner",
      cursor,
    }),
  );

const quietPage = (
  publisherRequest: LegislationSyncPage["publisherRequest"],
): LegislationSyncPage => ({
  documents: [],
  nextCursor: "parked",
  publisherRequest,
});

test.each([
  {
    run: "the publisher answered, even with nothing new",
    pages: [Result.ok(quietPage(PUBLISHER_REQUEST.ANSWERED))],
    lastSync: "moves",
  },
  {
    run: "an answered page is followed by a failed one",
    pages: [
      Result.ok(
        answeredPage({
          documents: [
            runnerDocument("SVK/act/sync", `${PUBLISHER_ORIGIN}/act/sync`),
          ],
          nextCursor: "page-2",
        }),
      ),
      unavailable("page-2"),
    ],
    lastSync: "moves",
  },
  {
    run: "the adapter did not ask the publisher",
    pages: [Result.ok(quietPage(PUBLISHER_REQUEST.NONE))],
    lastSync: "stays",
  },
  {
    run: "the page states its requests failed",
    pages: [Result.ok(quietPage(PUBLISHER_REQUEST.FAILED))],
    lastSync: "stays",
  },
  {
    run: "the page could not be fetched",
    pages: [unavailable(null)],
    lastSync: "stays",
  },
])("the last sync $lastSync when $run", async ({ pages, lastSync }) => {
  const id = createSafeId<"legislationSource">();
  const previousSync = new Date("2026-01-01T00:00:00.000Z");
  await db.insert(legislationSources).values({
    id,
    adapterKey: `last-sync-${id}`,
    name: "Last sync source",
    lastSyncAt: previousSync,
  });
  const remaining = [...pages];
  await runLegislationIngestion({
    adapter: {
      ...runnerAdapter({ documents: [], nextCursor: null }),
      fetchPage: async () =>
        await Promise.resolve(
          remaining.shift() ?? panic("asked for an unexpected page"),
        ),
    },
    source: { id, syncCursor: null },
    scopedDb,
    signal: new AbortController().signal,
  });

  expect(remaining).toEqual([]);
  const source = (
    await db
      .select({ lastSyncAt: legislationSources.lastSyncAt })
      .from(legislationSources)
      .where(eq(legislationSources.id, id))
  ).at(0);
  const storedMs = source?.lastSyncAt?.getTime() ?? panic("no last sync");
  if (lastSync === "moves") {
    expect(storedMs).toBeGreaterThan(previousSync.getTime());
  } else {
    expect(storedMs).toBe(previousSync.getTime());
  }
});

test("coverage is reported only for a page that fully persisted", async () => {
  const coverage = { slice: "2026-08-18", reported: 1, collected: 1 };
  const page = {
    documents: [
      {
        ...runnerDocument("SVK/act/4", `${PUBLISHER_ORIGIN}/act/4`),
        sourceRaw: "<html><body>unstorable</body></html>",
      },
    ],
    nextCursor: null,
    coverage,
  };
  const failing: WriteRawSourcePayload = async () =>
    await Promise.reject(new Error("object storage unavailable"));

  const held = await runLegislationIngestion({
    adapter: runnerAdapter(page),
    source: { id: coverageSourceId, syncCursor: null },
    scopedDb,
    signal: new AbortController().signal,
    writeSourceRaw: failing,
  });
  // `collected` counts durably held records, so a page whose writes failed
  // must report none of it.
  expect(held.coverage).toEqual([]);

  const raw = recordingRawWriter();
  const interrupted = await runLegislationIngestion({
    adapter: runnerAdapter({ ...page, nextCursor: "next-edition" }),
    source: { id: coverageSourceId, syncCursor: null },
    scopedDb,
    signal: new AbortController().signal,
    writeSourceRaw: raw.write,
    corpus: {
      mode: "dual-write",
      write: async () => {
        throw new Error("Corpus storage unavailable");
      },
    },
  });
  expect(interrupted).toMatchObject({
    inserted: 0,
    skipped: 0,
    nextCursor: null,
    coverage: [],
  });
  const settled = await runLegislationIngestion({
    adapter: runnerAdapter(page),
    source: { id: coverageSourceId, syncCursor: null },
    scopedDb,
    signal: new AbortController().signal,
    writeSourceRaw: raw.write,
  });
  expect(settled.inserted).toBe(1);
  expect(settled.coverage).toEqual([coverage]);
});

test("a page with a statute whose stored pack is being removed keeps its cursor", async () => {
  const packKey = `${packJurisdictionPrefix("SVK")}${hashSha256Hex("removing")}.stlpack`;
  const member = (offset: number) =>
    formatCorpusLocation({
      type: "packed",
      packKey,
      offset,
      length: 8,
      sha256: hashSha256Hex(`removing:${offset}`),
    });
  const observed = {
    ...runnerDocument("SVK/act/removing", `${PUBLISHER_ORIGIN}/act/removing`),
    sourceId: coverageSourceId,
  };
  const corpus = {
    mode: "dual-write",
    write: async (payload) => {
      const plan = planCorpusDocumentWrite(payload);
      return await Promise.resolve(
        Result.ok(
          plan.type === "put"
            ? { type: "written" as const, written: plan.written }
            : plan,
        ),
      );
    },
  } satisfies LegislationCorpusDependencies;
  const run = async (title: string, nextCursor: string | null = null) =>
    await runLegislationIngestion({
      adapter: runnerAdapter({
        documents: [{ ...observed, title }],
        nextCursor,
      }),
      source: { id: coverageSourceId, syncCursor: null },
      scopedDb,
      signal: new AbortController().signal,
      corpus,
    });
  expect(await run("An act")).toMatchObject({ inserted: 1 });
  await db
    .update(legislationDocuments)
    .set({
      textS3Key: member(8),
      normalizedS3Key: member(16),
      astS3Key: member(24),
    })
    .where(eq(legislationDocuments.eli, observed.eli));
  await scopedDb(
    async (tx) =>
      await holdCorpusAddressTx(tx, {
        address: packKey,
        findUser: async () => await Promise.resolve(null),
      }),
  );

  expect(await run("An amended act", "next-edition")).toMatchObject({
    inserted: 0,
    skipped: 0,
    nextCursor: null,
  });

  await db
    .delete(corpusAddressHolds)
    .where(eq(corpusAddressHolds.address, packKey));
  expect(await run("An amended act")).toMatchObject({ inserted: 1 });
});

test("a decided country refusal advances past A, B and C without revisiting the page on later runs", async () => {
  const b = {
    ...runnerDocument("SVK/country/B", `${PUBLISHER_ORIGIN}/country/B`),
    sourceId: countryRefusalSourceId,
    expression: { publisherId: "test-runner:work:SVK/country/B" },
  };
  const existingB = await processSingleLegislationDocument(b, scopedDb);
  expect(existingB.type).toBe("stored");
  const before = await db
    .select()
    .from(legislationDocuments)
    .where(eq(legislationDocuments.eli, b.eli));
  const reported = spyOn(
    failureObservation,
    "observeFailure",
  ).mockImplementation(() => undefined);
  try {
    let rawWrites = 0;
    const visited: (string | null)[] = [];
    const adapter: LegislationSourceAdapter = {
      ...runnerAdapter({ documents: [], nextCursor: null }),
      fetchPage: async (cursor) => {
        visited.push(cursor);
        return Result.ok(
          answeredPage(
            cursor === "country-page-1"
              ? {
                  documents: [
                    runnerDocument(
                      "SVK/country/A",
                      `${PUBLISHER_ORIGIN}/country/A`,
                    ),
                    { ...b, country: "CZE", sourceRaw: "refused payload" },
                    runnerDocument(
                      "SVK/country/C",
                      `${PUBLISHER_ORIGIN}/country/C`,
                    ),
                  ],
                  nextCursor: "country-page-2",
                  coverage: {
                    slice: "country-page-1",
                    reported: 3,
                    collected: 3,
                  },
                }
              : { documents: [], nextCursor: cursor },
          ),
        );
      },
    };
    const run = async () => {
      const source = (
        await db
          .select({
            id: legislationSources.id,
            syncCursor: legislationSources.syncCursor,
          })
          .from(legislationSources)
          .where(eq(legislationSources.id, countryRefusalSourceId))
      ).at(0);
      if (source === undefined) {
        return panic("fixture source missing");
      }
      return await runLegislationIngestion({
        adapter,
        source,
        scopedDb,
        signal: new AbortController().signal,
        maxPages: 1,
        writeSourceRaw: async () => {
          rawWrites += 1;
          return "legislation/raw/country-page";
        },
      });
    };
    const first = await run();
    const second = await run();
    const third = await run();
    expect(first).toMatchObject({
      inserted: 2,
      nextCursor: "country-page-2",
      countryRefreshRefused: 1,
      coverage: [{ slice: "country-page-1", reported: 3, collected: 3 }],
    });
    expect(second).toMatchObject({ inserted: 0, countryRefreshRefused: 0 });
    expect(third).toMatchObject({ inserted: 0, countryRefreshRefused: 0 });
    expect(visited).toEqual([
      "country-page-1",
      "country-page-2",
      "country-page-2",
    ]);
    expect(rawWrites).toBe(0);
    expect(reported).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledWith(
      expect.objectContaining({ _tag: "LegislationCountryChangeRefused" }),
      expect.objectContaining({
        ctx: expect.objectContaining({
          source: countryRefusalSourceId,
          stage: "country-refresh",
        }),
      }),
    );
    expect(
      await db
        .select()
        .from(legislationDocuments)
        .where(eq(legislationDocuments.eli, b.eli)),
    ).toEqual(
      before.map((row) => ({
        ...row,
        metadata: {
          ...row.metadata,
          countryDisagreement: expect.objectContaining({
            type: "country-disagreement",
            entries: expect.objectContaining({
              [JSON.stringify(b.expression.publisherId)]:
                expect.objectContaining({
                  requestedCountry: "CZE",
                  publisherIdentity: b.expression.publisherId,
                }),
            }),
            overflow: false,
            overflowObservationCount: 0,
          }),
        },
      })),
    );
    expect(
      (
        await db
          .select({ eli: legislationDocuments.eli })
          .from(legislationDocuments)
          .where(eq(legislationDocuments.sourceId, countryRefusalSourceId))
          .orderBy(legislationDocuments.eli)
      ).map((row) => row.eli),
    ).toEqual(["SVK/country/A", "SVK/country/B", "SVK/country/C"]);
  } finally {
    reported.mockRestore();
  }
});

test("a real raw-object failure on B still visits C and holds its page for retry", async () => {
  const sourceIdForFailure = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values({
    id: sourceIdForFailure,
    adapterKey: "test-country-object-failure",
    name: "Object failure control",
    syncCursor: "object-page-1",
  });
  const refusedInput = {
    ...runnerDocument("SVK/object/D", `${PUBLISHER_ORIGIN}/object/D`),
    sourceId: sourceIdForFailure,
  };
  await processSingleLegislationDocument(refusedInput, scopedDb);
  const result = await runLegislationIngestion({
    adapter: runnerAdapter({
      documents: [
        runnerDocument("SVK/object/A", `${PUBLISHER_ORIGIN}/object/A`),
        {
          ...runnerDocument("SVK/object/B", `${PUBLISHER_ORIGIN}/object/B`),
          sourceRaw: "unstorable",
        },
        runnerDocument("SVK/object/C", `${PUBLISHER_ORIGIN}/object/C`),
        { ...refusedInput, country: "CZE" },
      ],
      nextCursor: "object-page-2",
    }),
    source: { id: sourceIdForFailure, syncCursor: "object-page-1" },
    scopedDb,
    signal: new AbortController().signal,
    maxPages: 1,
    writeSourceRaw: async () =>
      await Promise.reject(new Error("object storage unavailable")),
  });
  expect(result).toMatchObject({
    inserted: 2,
    nextCursor: "object-page-1",
    countryRefreshRefused: 1,
  });
  expect(
    (
      await db
        .select({ eli: legislationDocuments.eli })
        .from(legislationDocuments)
        .where(eq(legislationDocuments.sourceId, sourceIdForFailure))
        .orderBy(legislationDocuments.eli)
    ).map((row) => row.eli),
  ).toEqual(["SVK/object/A", "SVK/object/C", "SVK/object/D"]);
  expect(
    (
      await db
        .select({ cursor: legislationSources.syncCursor })
        .from(legislationSources)
        .where(eq(legislationSources.id, sourceIdForFailure))
    ).at(0)?.cursor,
  ).toBe("object-page-1");
});

test("an identical listing adds newly available raw bytes in one confirmation", async () => {
  const base = { ...docInput("§ 2"), eli: "SK/2020/152" };
  const first = stored(await processSingleLegislationDocument(base, scopedDb));
  const raw = recordingRawWriter();
  const result = stored(
    await processSingleLegislationDocument(
      { ...base, sourceRaw: base.fulltext },
      scopedDb,
      { writeSourceRaw: raw.write },
    ),
  );
  expect(result).toMatchObject({ id: first.id, skipped: true });
  expect(raw.calls).toHaveLength(1);
  const [row] = await db
    .select({ key: legislationDocuments.sourceRawS3Key })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, first.id));
  expect(row?.key).toBe(`legislation/raw/${sourceId}/${base.rawHash}`);
});

test("each page takes one order before fetch and shares it across documents", async () => {
  const id = createSafeId<"legislationSource">();
  await db
    .insert(legislationSources)
    .values({ id, adapterKey: "page-order", name: "Zbierka zákonov" });
  const documents = ["153", "154", "155"].map((number) =>
    runnerDocument(`SVK/act/${number}`, `${PUBLISHER_ORIGIN}/act/${number}`),
  );
  const orders: bigint[] = [];
  const measured = drizzle({
    client: client ?? panic("Missing client"),
    logger: {
      logQuery: (query) => {
        if (/^update "legislation_documents"/iu.test(query)) {
          updates += 1;
        }
      },
    },
  });
  let updates = 0;
  await runLegislationIngestion({
    adapter: {
      ...runnerAdapter({ documents, nextCursor: null }),
      fetchPage: async (cursor) => {
        const [row] = await db
          .select({ order: legislationSources.observationOrder })
          .from(legislationSources)
          .where(eq(legislationSources.id, id));
        orders.push(row?.order ?? panic("Missing source"));
        updates = 0;
        return Result.ok(
          answeredPage({
            documents,
            nextCursor: cursor === null ? "second" : null,
          }),
        );
      },
    },
    source: { id, syncCursor: null },
    scopedDb: transactionScopedDb(measured),
    signal: new AbortController().signal,
  });
  expect(orders).toEqual([1n, 2n]);
  expect(updates).toBe(documents.length);
  expect(
    await db
      .select({ order: legislationDocuments.sourceObservationOrder })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.sourceId, id)),
  ).toEqual(documents.map(() => ({ order: 2n })));
});

test.each(["direct", "runner", "adapter", "override"] as const)(
  "%s keeps the same original and listing updates; the AI warning is right because a loader that drops scripts can miss powers",
  async (path) => {
    const raw = recordingRawWriter();
    const writes: string[] = [];
    const corpus = {
      mode: "dual-write",
      write: async (input) => {
        writes.push("corpus");
        const plan = planCorpusDocumentWrite(input);
        return await Promise.resolve(
          Result.ok(
            plan.type === "put"
              ? { type: "written" as const, written: plan.written }
              : plan,
          ),
        );
      },
    } satisfies LegislationCorpusDependencies;
    const sourceRaw = `<article><table><tr><td>10<sup>−2</sup></td><td>10<sup>6</sup></td></tr></table><p>2026<a href="#fn3">3</a></p><aside id="fn3" role="doc-footnote">Účinnosť.</aside></article>`;
    const ast = buildHtmlDocumentAst({
      scripts: { sup: "keep", sub: "keep" },
      html: sourceRaw,
      contentRoot: "article",
      baseUrl: PUBLISHER_ORIGIN,
      source: {
        system: "zbierka",
        documentId: "2020/40",
        webUrl: PUBLISHER_ORIGIN,
        printUrl: "",
      },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
    }).unwrap();
    const fulltext = ast.blocks.map((block) => block.plainText).join("\n");
    expect(fulltext).toBe("10^-2\t10^6\n2026 3\nÚčinnosť.");
    const base = {
      ...docInput("10−2\t106\n20263\nÚčinnosť."),
      eli: `SK/2020/reading-${path}`,
      sourceRaw,
      rawHash: hashSha256Hex(sourceRaw),
    };
    const options = { corpus, writeSourceRaw: raw.write };
    const { id } = stored(
      await processSingleLegislationDocument(base, scopedDb, options),
    );
    const read = async () =>
      (
        await db
          .select()
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, id))
      ).at(0) ?? panic("Missing law");
    const before = await read();
    const indexState = async () =>
      await db
        .select()
        .from(corpusIndexProjectionStates)
        .where(eq(corpusIndexProjectionStates.entityId, id));
    const indexed = await indexState();
    expect(indexed).toMatchObject([
      { desiredEpoch: 1n, desiredAction: "upsert" },
    ]);
    const next = {
      ...base,
      sourceUrl: `${PUBLISHER_ORIGIN}/akt/40`,
      fulltext,
      ast,
    };
    const inlineScripts = {
      version: 1,
      publisherWording: (data: string) => data,
    } as const;
    if (path === "direct") {
      expect(
        (await processSingleLegislationDocument(next, scopedDb, options)).type,
      ).toBe("text-held-for-reread");
    } else {
      const result = await runLegislationIngestion({
        ...options,
        ...(path === "override" ? { inlineScripts } : {}),
        adapter: {
          ...runnerAdapter({ documents: [next], nextCursor: null }),
          ...(path === "adapter" ? { inlineScripts } : {}),
        },
        source: { id: sourceId, syncCursor: null },
        scopedDb,
        signal: new AbortController().signal,
      });
      expect(result).toMatchObject({ inserted: 0, textHeldForReread: 1 });
    }
    const after = await read();
    expect(after).toMatchObject({
      sourceUrl: next.sourceUrl,
      projectionEpoch: before.projectionEpoch,
      fulltext: before.fulltext,
      documentAst: before.documentAst,
      contentHash: before.contentHash,
      textS3Key: before.textS3Key,
      sourceRawS3Key: before.sourceRawS3Key,
    });
    expect(await indexState()).toEqual(indexed);
    expect(after.metadata?.["inlineScriptVersion"]).toBeUndefined();
    expect(inlineScriptWarning(after.metadata ?? {})).toHaveProperty(
      "inlineScriptWarning",
    );
    expect(writes).toEqual(["corpus"]);
    expect(raw.calls).toHaveLength(1);
  },
);

test.each(["document", "bindings"] as const)(
  "a new reading of the same publisher %s holds the text across visits until replay or changed wording",
  async (kind) => {
    const eli = `SK/2020/inline-${kind}`;
    const original = "<p>10<sup>6</sup> Bq</p>";
    const payload = (wording: string, visit: number) => {
      if (kind === "document") {
        return wording;
      }
      const bindings = ["1:§ 1", `2:${wording}`];
      return JSON.stringify({
        title: `Predpis ${visit}`,
        bindings: visit % 2 ? bindings : bindings.toReversed(),
      });
    };
    const raw = recordingRawWriter();
    const writes: string[] = [];
    const corpus = {
      mode: "dual-write",
      write: async (input) => {
        writes.push("corpus");
        const plan = planCorpusDocumentWrite(input);
        return await Promise.resolve(
          Result.ok(
            plan.type === "put"
              ? { type: "written" as const, written: plan.written }
              : plan,
          ),
        );
      },
    } satisfies LegislationCorpusDependencies;
    const base = {
      ...docInput("106 Bq"),
      eli,
      version: {
        type: "consolidation",
        validFrom: "2020-01-01",
        end: { type: "open" },
      } as const,
      sourceRaw: payload(original, 1),
      ast: {
        version: 1,
        source: {
          system: "test",
          documentId: eli,
          webUrl: "https://example.test/act",
          printUrl: "https://example.test/print",
        },
        metadata: {
          caseNumber: null,
          ecli: null,
          court: null,
          decisionDate: null,
          decisionType: null,
          keywords: [],
          statutes: [],
        },
        blocks: [
          {
            type: "paragraph",
            id: "p1",
            anchorId: "par_1",
            plainText: "106 Bq",
            inlines: [{ type: "text", text: "106 Bq" }],
          },
        ],
      },
    } satisfies LegislationDocumentInput;
    const { id } = stored(
      await processSingleLegislationDocument(base, scopedDb, {
        corpus,
        writeSourceRaw: raw.write,
      }),
    );
    const read = async () =>
      (
        await db
          .select()
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, id))
      ).at(0) ?? panic("Missing act");
    const before = await read();
    const revised = (index: string) =>
      ({
        ...base,
        fulltext: `10^${index} Bq`,
        ast: {
          ...base.ast,
          blocks: [
            {
              type: "paragraph",
              id: "p1",
              anchorId: "par_1",
              plainText: `10^${index} Bq`,
              inlines: [
                { type: "text", text: "10" },
                {
                  type: "superscript",
                  children: [{ type: "text", text: index }],
                },
                { type: "text", text: " Bq" },
              ],
            },
          ],
        },
        title: "Predpis o meraní",
        status: "repealed",
        sourceRaw: payload(`<p>10<sup>${index}</sup> Bq</p>`, 2),
        rawHash: "observation-2",
        version: {
          ...base.version,
          end: { type: "exclusive", on: "2022-01-01" },
        },
      }) satisfies LegislationDocumentInput;
    const next = revised("6");
    const reads: string[] = [];
    const options = {
      writeSourceRaw: raw.write,
      corpus,
      inlineScripts: {
        version: 1,
        publisherWording: (data: string) => {
          if (kind === "document") {
            return data;
          }
          const { bindings }: { bindings: string[] } = JSON.parse(data);
          return JSON.stringify(bindings.toSorted());
        },
      },
      readSourceRaw: async (key: string) => {
        reads.push(key);
        return await Promise.resolve(
          Result.ok(new TextEncoder().encode(base.sourceRaw)),
        );
      },
    } as const;
    const readingOnly = { ...base, fulltext: next.fulltext, ast: next.ast };
    expect(
      (await processSingleLegislationDocument(readingOnly, scopedDb, options))
        .type,
    ).toBe("text-held-for-reread");
    const { sourceObservationOrder: oldOrder, ...untouched } = before;
    const { sourceObservationOrder: newOrder, ...revisited } = await read();
    expect(newOrder).toBeGreaterThan(oldOrder);
    expect(revisited).toEqual(untouched);
    expect(
      (await processSingleLegislationDocument(next, scopedDb, options)).type,
    ).toBe("text-held-for-reread");
    expect(
      (await processSingleLegislationDocument(next, scopedDb, options)).type,
    ).toBe("text-held-for-reread");
    const rawKey = before.sourceRawS3Key ?? panic("No original");
    expect(reads).toEqual(kind === "document" ? [] : [rawKey, rawKey]);
    expect(raw.calls.length).toBe(1);
    expect(writes).toEqual(["corpus"]);
    const held = await read();
    expect(held.title).toBe(next.title);
    expect(held.status).toBe(next.status);
    expect(held.versionValidTo).toBe("2022-01-01");
    expect(held.metadata?.["inlineScriptVersion"]).toBeUndefined();
    for (const field of [
      "fulltext",
      "documentAst",
      "textS3Key",
      "astS3Key",
      "contentHash",
      "sourceRawS3Key",
    ] as const) {
      expect(held[field]).toEqual(before[field]);
    }
    const refreshed =
      kind === "document"
        ? { ...next, origin: "stored-raw-replay" as const }
        : revised("8");
    expect(
      stored(
        await processSingleLegislationDocument(refreshed, scopedDb, options),
      ).skipped,
    ).toBe(false);
    const after = await read();
    expect(after.metadata?.["inlineScriptVersion"]).toBe(1);
    expect(after.fulltext).toBe(refreshed.fulltext);
    expect(after.contentHash).not.toBe(before.contentHash);
    expect(
      stored(
        await processSingleLegislationDocument(
          { ...refreshed, origin: "live" },
          scopedDb,
          options,
        ),
      ).skipped,
    ).toBe(true);
  },
);

test("the runner counts a held wording separately and closes it at the next consolidation", async () => {
  const id = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values({
    id,
    adapterKey: "consolidation-powers",
    name: "Zbierka zákonov",
  });
  const raw = recordingRawWriter();
  const original = {
    ...docInput("106 Bq"),
    eli: "SK/2020/211",
    sourceId: id,
    sourceRaw: "<p>10<sup>6</sup> Bq</p>",
    version: {
      type: "consolidation",
      validFrom: "2020-01-01",
      end: { type: "open" },
    } as const,
  } satisfies LegislationDocumentInput;
  const run = async (adapter: LegislationSourceAdapter) =>
    await runLegislationIngestion({
      adapter,
      source: { id, syncCursor: null },
      scopedDb,
      signal: new AbortController().signal,
      writeSourceRaw: raw.write,
    });
  const page = (documents: LegislationDocumentInput[]) =>
    runnerAdapter({ documents, nextCursor: null });
  expect((await run(page([original]))).inserted).toBe(1);
  const revised = { ...original, fulltext: "10^6 Bq" };
  const successor = {
    ...original,
    fulltext: "10^7 Bq",
    sourceRaw: "<p>10<sup>7</sup> Bq</p>",
    version: { ...original.version, validFrom: "2022-01-01" },
  };
  const inlineScripts = {
    version: 1,
    publisherWording: (data: string) => data,
  } as const;
  expect(
    await run({ ...page([revised, successor]), inlineScripts }),
  ).toMatchObject({
    inserted: 1,
    skipped: 0,
    textHeldForReread: 1,
  });
  expect(await run({ ...page([revised]), inlineScripts })).toMatchObject({
    inserted: 0,
    skipped: 0,
    textHeldForReread: 1,
  });
  const rows = await db
    .select({
      text: legislationDocuments.fulltext,
      end: legislationDocuments.versionValidTo,
      metadata: legislationDocuments.metadata,
    })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.sourceId, id))
    .orderBy(legislationDocuments.versionValidFrom);
  expect(rows).toMatchObject([
    { text: "106 Bq", end: "2022-01-01" },
    { text: "10^7 Bq", end: null, metadata: { inlineScriptVersion: 1 } },
  ]);
  expect(rows.at(0)?.metadata?.["inlineScriptVersion"]).toBeUndefined();
  expect(raw.calls).toHaveLength(2);
});

test("an unproved publisher wording leaves the cursor, row and originals alone", async () => {
  const id = createSafeId<"legislationSource">();
  const source = { id, syncCursor: "first" };
  await db.insert(legislationSources).values({
    ...source,
    adapterKey: "unproved-wording",
    name: "Zbierka zákonov",
  });
  const raw = recordingRawWriter();
  const original = {
    ...docInput("106 Bq"),
    sourceId: id,
    eli: "SK/2020/311",
    sourceRaw: "10<sup>6</sup> Bq",
  };
  const before = stored(
    await processSingleLegislationDocument(original, scopedDb, {
      writeSourceRaw: raw.write,
    }),
  );
  const read = async () =>
    await db
      .select()
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, before.id));
  const unchanged = await read();
  const next = {
    ...original,
    fulltext: "10^6 Bq",
    sourceRaw: "<p>10<sup>6</sup> Bq</p>",
  };
  const page = runnerAdapter({ documents: [next], nextCursor: "second" });
  for (const bytes of [
    null,
    new TextEncoder().encode("unrelated"),
    new TextEncoder().encode(original.sourceRaw),
  ]) {
    // db-await-in-loop: each refused delivery observes the prior cursor and row
    const result = await runLegislationIngestion({
      adapter: {
        ...page,
        inlineScripts: {
          version: 1,
          publisherWording: (data) =>
            data === original.sourceRaw ? null : data,
        },
      },
      source,
      scopedDb,
      signal: new AbortController().signal,
      maxPages: 1,
      writeSourceRaw: raw.write,
      readSourceRaw: async () => await Promise.resolve(Result.ok(bytes)),
    });
    expect(result).toMatchObject({
      nextCursor: "first",
      inserted: 0,
      skipped: 0,
      textHeldForReread: 0,
    });
  }
  expect(await read()).toEqual(unchanged);
  expect(raw.calls).toHaveLength(1);
});

test(
  "listing changes keep the ordinary revision for unchanged text and tree",
  async () => {
    const sourceRaw = "<article><p>10<sup>6</sup> Bq</p></article>";
    const ast = buildHtmlDocumentAst({
      scripts: { sup: "keep", sub: "keep" },
      html: sourceRaw,
      contentRoot: "article",
      baseUrl: PUBLISHER_ORIGIN,
      source: {
        system: "zbierka",
        documentId: "2020/41",
        webUrl: PUBLISHER_ORIGIN,
        printUrl: "",
      },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
    }).unwrap();
    const raw = recordingRawWriter();
    const visit = async (document: LegislationDocumentInput) =>
      await runLegislationIngestion({
        adapter: runnerAdapter({ documents: [document], nextCursor: null }),
        inlineScripts: { version: 1, publisherWording: (data) => data },
        source: { id: sourceId, syncCursor: null },
        scopedDb,
        signal: new AbortController().signal,
        writeSourceRaw: raw.write,
      });
    await assertProperty(
      "listing changes keep the ordinary revision for unchanged text and tree",
      fc.property(
        fc.shuffledSubarray(
          ["title", "status", "effectiveDate", "metadata"] as const,
          { minLength: 4 },
        ),
        async (fields) => {
          const base = {
            ...docInput("10^6 Bq"),
            eli: `SK/2020/${fields.join("-")}`,
            sourceRaw,
            ast,
          };
          const renamed = { ...base, title: "Predpis o meraní" };
          const changes = {
            title: { title: "Jednotky merania" },
            status: { status: "repealed" },
            effectiveDate: { effectiveDate: "2020-03-01" },
            metadata: { metadata: { edition: 2 } },
          } as const;
          await visit(base);
          const current: LegislationDocumentInput = renamed;
          for (const field of [null, ...fields]) {
            if (field !== null) {
              Object.assign(current, changes[field]);
            }
            // db-await-in-loop: each visit revises the same stored listing
            expect(await visit(current)).toMatchObject({
              inserted: 1,
              skipped: 0,
              textHeldForReread: 0,
            });
            // db-await-in-loop: read the committed revision before the next change
            const [row] = await db
              .select()
              .from(legislationDocuments)
              .where(eq(legislationDocuments.eli, base.eli));
            expect(row).toMatchObject({
              title: current.title,
              status: current.status,
              effectiveDate: current.effectiveDate,
              fulltext: base.fulltext,
              documentAst: ast,
              sourceHash: legislationSourceHash(
                {
                  ...current,
                  metadata: { ...current.metadata, inlineScriptVersion: 1 },
                },
                { versionValidFrom: null, versionValidTo: null },
                { ...EFFECTIVE_CONSOLIDATION, expressionKind: "unversioned" },
              ),
            });
          }
          expect(await visit(current)).toMatchObject({
            inserted: 0,
            skipped: 1,
            textHeldForReread: 0,
          });
        },
      ),
      { numRuns: 12 },
    );
  },
  propertyTestTimeout(20_000),
);

test("a replacement original between comparison and lock requires new wording evidence", async () => {
  const raw = recordingRawWriter();
  const original = {
    ...docInput("106 Bq"),
    eli: "SK/2020/321",
    sourceRaw: "10<sup>6</sup> Bq",
  };
  const { id } = stored(
    await processSingleLegislationDocument(original, scopedDb, {
      writeSourceRaw: raw.write,
    }),
  );
  const replacement = "10<sup>8</sup> Bq";
  let reads = 0;
  const result = await processSingleLegislationDocument(
    { ...original, fulltext: "10^6 Bq", sourceRaw: `${original.sourceRaw} ` },
    scopedDb,
    {
      writeSourceRaw: raw.write,
      inlineScripts: { version: 1, publisherWording: (data) => data.trim() },
      readSourceRaw: async () => {
        reads += 1;
        if (reads === 1) {
          await db
            .update(legislationDocuments)
            .set({
              sourceRawS3Key: `legislation/raw/${sourceId}/${hashSha256Hex(replacement)}`,
              fulltext: "108 Bq",
            })
            .where(eq(legislationDocuments.id, id));
        }
        return Result.ok(
          new TextEncoder().encode(
            reads === 1 ? original.sourceRaw : replacement,
          ),
        );
      },
    },
  );
  expect(reads).toBe(2);
  expect(stored(result).skipped).toBe(false);
  const [row] = await db
    .select()
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, id));
  expect(row?.fulltext).toBe("10^6 Bq");
  expect(row?.metadata?.["inlineScriptVersion"]).toBe(1);
  expect(raw.calls).toHaveLength(2);
});

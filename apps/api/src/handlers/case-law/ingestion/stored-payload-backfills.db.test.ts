import { panic } from "better-result";
import type { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";

import { authRelationsPart } from "@/api/db/auth-schema";
import { caseLawDecisions, caseLawSources, relations } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import {
  assembleCzRegionalDecision,
  isCzRegionalApiItem,
  readCzRegionalDocument,
} from "@/api/handlers/case-law/ingestion/adapters/cz-regional";
import { runCzRegionalChainBackfill } from "@/api/handlers/case-law/ingestion/cz-regional-chain-backfill";
import { runCzUsJudgesBackfill } from "@/api/handlers/case-law/ingestion/cz-us-judges-backfill";
import type { CzUsJudgesBackfillReport } from "@/api/handlers/case-law/ingestion/cz-us-judges-backfill";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readSourceRawCensusPage } from "@/api/lib/case-law/corpus-ast-census";
import { readAdmittedCaseLawPayload } from "@/api/lib/case-law/payload-read-admission";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { logger } from "@/api/lib/observability/logger";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { createStoredRawCliReader } from "@/api/scripts/stored-raw-cli";
import { DAMAGED_PAYLOADS } from "@/api/tests/helpers/damaged-payload";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

/**
 * Both backfills add a part the publisher serves to the payload already
 * stored and write the whole back under a key made from it, so a damaged
 * payload would come out of them as one its key vouches for.
 */

const testFetchState = createTestFetch();
let client: Awaited<ReturnType<typeof createTestPglite>>;
const connect = (pglite: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client: pglite,
    relations: { ...relations, ...authRelationsPart },
  });
let db: ReturnType<typeof connect>;
let fake: FakeS3;

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
});

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  fake = startFakeS3();
});

afterEach(() => {
  mock.restore();
  testFetchState.restore();
  fake.stop();
});

const FIXTURES = new URL("adapters/__fixtures__/", import.meta.url);

const readFixture = async (name: string): Promise<string> =>
  new TextDecoder().decode(
    Bun.gunzipSync(await Bun.file(new URL(name, FIXTURES)).bytes()),
  );

/** The publisher answers every request with one body; the store is separate. */
const servePublisher = (body: string): { requests: () => number } => {
  const passThrough = globalThis.fetch;
  let requests = 0;
  testFetchState.set(
    asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).hostname === "127.0.0.1") {
        return await passThrough(input, init);
      }
      requests += 1;
      return new Response(body);
    }),
  );
  return { requests: () => requests };
};

const nalusTextPage = (caseNumber: string): string => `
<html><body>
  <span id="lblRegistrySign">${caseNumber} ze dne 3. 2. 2026</span>
  <span id="lblDecisionForm">Nález</span>
  <input name="registrySignHidden" value="${caseNumber} #1 ze dne 3. 2. 2026" />
  <table class="DocContent"><tr><td>
    ${"Ústavní stížnost se zamítá. ".repeat(10)}
    Irena Bartošová (soudce zpravodaj)
  </td></tr></table>
</body></html>`;

const NALUS_CARD = `
<html><body>
  <table id="tableDocumentHeader"><tr><td>Soudce zpravodaj</td></tr></table>
  <table class='recordCardTable'>
    <tr><td>Spisová značka</td><td>Pl.ÚS 9/26</td></tr>
    <tr><td>Datum rozhodnutí</td><td>3. 2. 2026</td></tr>
    <tr><td>Forma rozhodnutí</td><td>Nález</td></tr>
    <tr><td>Soudce zpravodaj</td><td>Bartošová Irena</td></tr>
    <tr><td>Odlišné stanovisko</td><td>Dvořák Petr</td></tr>
  </table>
</body></html>`;

type StoredRow = {
  id: SafeId<"caseLawDecision">;
  key: string;
  envelope: Uint8Array;
};

type SeedRowOptions = {
  sourceId: SafeId<"caseLawSource">;
  parts: Record<string, string>;
  row: Omit<
    typeof caseLawDecisions.$inferInsert,
    "id" | "sourceId" | "sourceRawS3Key" | "sourceRawContentType"
  >;
};

const seedRow = async ({
  sourceId,
  parts,
  row,
}: SeedRowOptions): Promise<StoredRow> => {
  const id = createSafeId<"caseLawDecision">();
  const envelope = new TextEncoder().encode(encodeSourceRawEnvelope(parts));
  const key = rawSourcePayloadKey({
    owner: { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: id },
    data: envelope,
  });
  fake.put(envBase.S3_BUCKET, key, envelope, SOURCE_RAW_ENVELOPE_CONTENT_TYPE);
  await db.insert(caseLawDecisions).values({
    ...row,
    id,
    sourceId,
    sourceRawS3Key: key,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  });
  return { id, key, envelope };
};

const createSource = async (
  adapterKey: string,
): Promise<SafeId<"caseLawSource">> => {
  const id = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id,
    adapterKey: `${adapterKey}-${id}`,
    name: "stored payload backfill fixture",
  });
  return id;
};

type Backfill = {
  name: string;
  /** The envelope part the run adds. */
  addedPart: string;
  seed: () => Promise<{
    sourceId: SafeId<"caseLawSource">;
    rows: StoredRow[];
  }>;
  /** What the publisher serves for it. */
  answer: () => Promise<string>;
  run: (
    options: Omit<
      Parameters<typeof runCzUsJudgesBackfill>[0],
      "openSession" | "onProgress"
    >,
  ) => Promise<
    Result<
      Pick<
        CzUsJudgesBackfillReport,
        "applied" | "mismatched" | "stoppedBecause" | "unreadable"
      >,
      unknown
    >
  >;
};

/** A decision as the crawl built it from the recorded responses. */
const crawledRegionalDecision = async (docket: string, document: string) => {
  const page: unknown = JSON.parse(
    await readFixture("cz-regional-listing.json.gz"),
  );
  const items = isRecord(page) ? page["items"] : undefined;
  const item =
    (isUnknownArray(items) ? items : [])
      .filter(isCzRegionalApiItem)
      .find(({ jednaciCislo }) => jednaciCislo === docket) ??
    panic(`The recorded listing holds no ${docket}`);
  const built = assembleCzRegionalDecision({
    item,
    document: readCzRegionalDocument(await readFixture(document)),
    chain: null,
  });
  return built.type === "built"
    ? built.decision
    : panic(`${docket} did not build: ${built.type}`);
};

/** One of the two backfills, over two rows of its own court. */
const BACKFILLS = [
  {
    name: "the record card",
    addedPart: "detail",
    seed: async () => {
      const sourceId = await createSource(ADAPTER_KEYS.CZ_US);
      const rows: StoredRow[] = [];
      for (const nr of [8, 9]) {
        const caseNumber = `Pl.ÚS ${nr}/26`;
        rows.push(
          // db-await-in-loop: two fixture rows
          await seedRow({
            sourceId,
            parts: { document: nalusTextPage(caseNumber) },
            row: {
              caseNumber,
              sourceDocumentId: `nalus-record:${nr}`,
              language: "cs",
              country: "CZE",
              court: "Ústavní soud",
              decisionDate: "2026-02-03",
              decisionType: "nález",
              sourceUrl: `https://nalus.usoud.cz/Search/GetText.aspx?sz=Pl-${nr}-26_1`,
              metadata: {
                nalusRecordId: String(nr),
                nalusSz: `Pl-${nr}-26_1`,
              },
            },
          }),
        );
      }
      return { sourceId, rows };
    },
    answer: async () => await Promise.resolve(NALUS_CARD),
    run: async (options) =>
      await runCzUsJudgesBackfill({
        ...options,
        openSession: async () => await Promise.resolve({ cookie: "test" }),
      }),
  },
  {
    name: "the chain of affecting documents",
    addedPart: "chain",
    seed: async () => {
      const sourceId = await createSource(ADAPTER_KEYS.CZ_REGIONAL);
      const rows: StoredRow[] = [];
      for (const { docket, document } of [
        {
          docket: "18 C 130/2024-27",
          document: "cz-regional-finaldoc-district.json.gz",
        },
        {
          docket: "26 Co 43/2025-49",
          document: "cz-regional-finaldoc-appellate.json.gz",
        },
      ]) {
        // db-await-in-loop: two fixture rows
        const crawled = await crawledRegionalDecision(docket, document);
        rows.push(
          // db-await-in-loop: two fixture rows
          await seedRow({
            sourceId,
            parts:
              decodeSourceRawEnvelope(crawled.sourceRaw ?? "") ??
              panic("A crawled decision stores an envelope"),
            row: {
              caseNumber: crawled.caseNumber,
              sourceDocumentId: crawled.sourceDocumentId ?? null,
              language: crawled.language,
              country: crawled.country,
              court: crawled.court,
              ecli: crawled.ecli ?? null,
              decisionDate: crawled.decisionDate ?? null,
              decisionType: crawled.decisionType ?? null,
              sourceUrl: crawled.sourceUrl ?? null,
              documentUrl: crawled.documentUrl ?? null,
              metadata: crawled.metadata,
            },
          }),
        );
      }
      return { sourceId, rows };
    },
    answer: async () => await readFixture("cz-regional-chain.json.gz"),
    run: async (options) => await runCzRegionalChainBackfill(options),
  },
] as const satisfies readonly Backfill[];

const rowsOf = async (sourceId: SafeId<"caseLawSource">) =>
  await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId))
    .orderBy(asc(caseLawDecisions.id));

describe.each([...BACKFILLS])(
  "the backfill of $name",
  ({ addedPart, answer, run, seed }) => {
    const runBackfill = async (sourceId: SafeId<"caseLawSource">) => {
      const publisher = servePublisher(await answer());
      const scopedDb = createIngestionRoleScopedDb(db);
      const before = fake.requests.length;
      const result = await withCaseLawSourceIngestionLease(
        { scopedDb, sourceId },
        async (sourceLease) =>
          await run({
            publisherGate: getPublisherRequestGate(),
            scopedDb,
            sourceId,
            sourceLease,
            readStoredRaw: createStoredRawCliReader(
              readAdmittedCaseLawPayload,
              {
                reads: "paged",
                readTombstones: async () =>
                  await Promise.resolve(new Set<string>()),
              },
            ),
          }),
      );
      if (result === null) {
        return panic("The source is leased to another run");
      }
      const report = result.unwrap();
      const readsOf = (key: string) =>
        fake.requests
          .slice(before)
          .filter((request) => request.method === "GET" && request.key === key)
          .length;
      return {
        report,
        publisherRequests: publisher.requests(),
        readsOf,
      };
    };

    test.each([...DAMAGED_PAYLOADS])(
      "names a payload $form, leaves its row and goes on",
      async ({ damage }) => {
        const { sourceId, rows } = await seed();
        const sorted = rows.toSorted((a, b) => (a.id < b.id ? -1 : 1));
        const damaged = sorted[0] ?? panic("Two rows are seeded");
        const intact = sorted[1] ?? panic("Two rows are seeded");
        fake.put(
          envBase.S3_BUCKET,
          damaged.key,
          damage(damaged.envelope),
          SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        );
        const [rowBefore] = await rowsOf(sourceId);
        const warned = spyOn(logger, "warn");

        const { report, readsOf } = await runBackfill(sourceId);
        const named = warned.mock.calls.filter(
          ([event]) => event === "case_law.stored_backfill.payload_mismatched",
        );

        const [rowAfter, next] = await rowsOf(sourceId);
        expect(rowAfter).toEqual(rowBefore);
        expect(report).toMatchObject({
          applied: 1,
          unreadable: 0,
          mismatched: 1,
          stoppedBecause: "source-exhausted",
        });
        expect(named.map(([, attributes]) => attributes)).toEqual([
          { decisionId: damaged.id, key: damaged.key },
        ]);
        expect(next?.id).toBe(intact.id);
        expect(next?.sourceRawS3Key).not.toBe(intact.key);
        // Nothing was stored for the damaged row beside its own object.
        const prefix = damaged.key.slice(0, damaged.key.indexOf("payloads/"));
        expect(
          [...fake.objects.keys()].filter((key) => key.includes(prefix)),
        ).toEqual([`${envBase.S3_BUCKET}/${damaged.key}`]);
        expect(readsOf(damaged.key)).toBe(1);
      },
    );

    test("adds its part to a whole payload, reading it once", async () => {
      const { sourceId, rows } = await seed();

      const { publisherRequests, readsOf, report } =
        await runBackfill(sourceId);

      expect(report).toMatchObject({
        applied: 2,
        unreadable: 0,
        mismatched: 0,
      });
      expect(publisherRequests).toBe(2);
      for (const { key } of rows) {
        expect(readsOf(key)).toBe(1);
      }
      for (const { sourceRawS3Key } of await rowsOf(sourceId)) {
        const stored = fake.objects.get(
          `${envBase.S3_BUCKET}/${sourceRawS3Key ?? panic("The row lost its payload")}`,
        );
        expect(
          Object.keys(
            decodeSourceRawEnvelope(new TextDecoder().decode(stored?.bytes)) ??
              {},
          ),
        ).toContain(addedPart);
      }
    });
  },
);

// The regional conflict count reads the same payloads the chain run writes.
test.each([...DAMAGED_PAYLOADS])(
  "the source census counts a payload $form as unreadable and inspects the next",
  async ({ damage }) => {
    const { sourceId, rows } = await BACKFILLS[1].seed();
    const damaged = rows[0] ?? panic("Two rows are seeded");
    const intact = rows[1] ?? panic("Two rows are seeded");
    fake.put(
      envBase.S3_BUCKET,
      damaged.key,
      damage(damaged.envelope),
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    const warned = spyOn(logger, "warn");

    const { observations } = await readSourceRawCensusPage({
      ingestionDb: createIngestionRoleScopedDb(db),
      sourceKey: `${ADAPTER_KEYS.CZ_REGIONAL}-${sourceId}`,
      after: undefined,
      signal: new AbortController().signal,
      inspect: sha256Hex,
    });

    expect(
      observations.toSorted((a, b) => compareCodeUnit(a.type, b.type)),
    ).toEqual([
      { type: "inspected", inspection: sha256Hex(intact.envelope) },
      { type: "unreadable" },
    ]);
    expect(
      warned.mock.calls.filter(
        ([event]) => event === "case_law.source_raw_census.payload_mismatched",
      ),
    ).toEqual([
      [
        "case_law.source_raw_census.payload_mismatched",
        { decisionId: damaged.id, key: damaged.key },
      ],
    ]);
    for (const { key } of rows) {
      expect(
        fake.requests.filter((request) => request.key === key),
      ).toHaveLength(1);
    }
  },
);

import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type {
  ListingIdentity,
  SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { DAY_IN_MS } from "@stll/time";

import { authRelationsPart } from "@/api/db/auth-schema";
import { caseLawDecisions, caseLawSources, relations } from "@/api/db/schema";
import { CZ_UOHS_SYNTHETIC_LISTING } from "@/api/handlers/case-law/ingestion/adapters/__fixtures__/cz-uohs.synthetic";
import { listAdapters } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { HUDOC_ROW } from "@/api/handlers/case-law/ingestion/adapters/coe-echr-record";
import { parseCzUohsListing } from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import { runReconciliationWorkUnit } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { createSafeId } from "@/api/lib/branded-types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

/**
 * A source that compares a stored row with its listing asks for a record
 * again when the two differ. What the write itself changes in a value (a
 * no-break space, a zero width character, an encoded ampersand, an address it
 * refuses) is no difference, for every source of the registry that compares.
 */

const NO_BREAK = "\u00A0";
const ZERO_WIDTH = "\u200B";
const ENCODED_AMPERSAND = "&amp;";
const NOW = new Date("2026-12-16T12:00:00.000Z");
const MAX_UNITS = 8;

type ListedFixture = {
  identity: ListingIdentity;
  payload: unknown;
  serve: () => Response;
};

/** One listed record per comparing source, its compared value marked up. */
const LISTED: Readonly<Record<string, () => Promise<ListedFixture>>> = {
  [ADAPTER_KEYS.CZ_UOHS]: async () => {
    const [record] = parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING);
    const listed = record ?? panic("A synthetic record");
    const files = "https://uohs.gov.cz/download/sbirky_rozhodnuti/dokumenty";
    return await Promise.resolve({
      identity: { type: "document", sourceDocumentId: listed.iri },
      payload: {
        ...listed,
        dokument: [
          {
            typ: `Digitální${NO_BREAK}objekt`,
            url: `${files}/first.rtf?a=1${ENCODED_AMPERSAND}b=2`,
          },
          {
            typ: `Digi${ZERO_WIDTH}tální objekt`,
            url: `${files}/an${NO_BREAK}nex${ZERO_WIDTH}.rtf`,
          },
          { typ: "Digitální objekt", url: "ftp://uohs.gov.cz/annex.rtf" },
        ],
      },
      serve: () => new Response("{\\rtf1\\ansi The wording\\par}"),
    });
  },
  [ADAPTER_KEYS.COE_ECHR]: async () => {
    const fixtures = new URL("__fixtures__/coe-echr/", import.meta.url);
    const { results } = v.parse(
      v.object({ results: v.array(v.unknown()) }),
      await Bun.file(new URL("pair.json", fixtures)).json(),
    );
    const sourceDocumentId = "001-181821";
    const listed =
      results
        .flatMap((result) => {
          const parsed = v.safeParse(HUDOC_ROW, result);
          return parsed.success ? [parsed.output] : [];
        })
        .find(({ columns }) => columns.itemid === sourceDocumentId) ??
      panic("A recorded listing row");
    const docx = await Bun.file(
      new URL("zubac-verified.docx", fixtures),
    ).arrayBuffer();
    return {
      identity: { type: "document", sourceDocumentId },
      payload: {
        ...listed,
        columns: {
          ...listed.columns,
          docname: `CASE${NO_BREAK}OF ZU${ZERO_WIDTH}BAC v. CROATIA`,
        },
      },
      serve: () => new Response(docx),
    };
  },
};

const comparing = listAdapters().filter(
  ({ reconciliation }) => reconciliation.storedListingRevisionKey !== undefined,
);

const testFetchState = createTestFetch();
const connect = (pglite: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client: pglite,
    relations: { ...relations, ...authRelationsPart },
  });
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;
let fakeS3: ReturnType<typeof startFakeS3>;

// timeout: the embedded Postgres migrates its whole schema once for the file.
beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
  fakeS3 = startFakeS3();
}, 120_000);

afterAll(async () => {
  fakeS3.stop();
  await client.close();
});

afterEach(() => {
  mock.restore();
  setSystemTime();
  testFetchState.restore();
});

test("the registry has a source that compares", () => {
  expect(comparing.length).toBeGreaterThan(0);
});

test.each(comparing.map((adapter) => [adapter.key, adapter] as const))(
  "a record %s stored equals its own listing",
  async (key, adapter) => {
    const fixture =
      LISTED[key] ?? panic(`Give ${key} a listed record in this test`);
    const { identity, payload, serve } = await fixture();
    const sourceId = createSafeId<"caseLawSource">();
    await db
      .insert(caseLawSources)
      .values({ id: sourceId, adapterKey: key, name: `${key} fixture` });
    const requested: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        requested.push(input instanceof Request ? input.url : String(input));
        return await Promise.resolve(serve());
      }),
    );
    const walk = async (at: Date) => {
      setSystemTime(at);
      requested.length = 0;
      const slice = adapter.reconciliation.sliceOf(NOW);
      const reconciliation: SourceReconciliation = {
        ...adapter.reconciliation,
        listSlicePage: async (options) =>
          await Promise.resolve({
            items: options.slice === slice ? [{ identity, payload }] : [],
            totalPages: 1,
          }),
      };
      const units: Awaited<ReturnType<typeof runReconciliationWorkUnit>>[] = [];
      for (let turn = 0; turn < MAX_UNITS; turn += 1) {
        // db-await-in-loop: each unit plans from what the last one stored
        units.push(
          await runReconciliationWorkUnit({
            publisherGate: getPublisherRequestGate(),
            adapterKey: key,
            sourceId,
            reconciliation,
            reparseStoredRaw: adapter.reparseStoredRaw,
            scopedDb: createIngestionRoleScopedDb(db),
            now: () => at,
            fetchDelayMs: 0,
            sleep: async () => {
              await Promise.resolve();
            },
            sliceRetries: new Map(),
          }),
        );
      }
      return units;
    };

    await walk(NOW);
    expect(requested.length).toBeGreaterThan(0);
    const [row] = await db
      .select({
        fulltext: caseLawDecisions.fulltext,
        metadata: caseLawDecisions.metadata,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
    expect(row?.fulltext).toBeString();
    // The write did change the marked-up value.
    const revisionKey =
      adapter.reconciliation.storedListingRevisionKey ??
      panic("A revision key");
    const stored = JSON.stringify(row?.metadata?.[revisionKey]);
    expect(stored).not.toContain(NO_BREAK);
    expect(stored).not.toContain(ZERO_WIDTH);
    expect(stored).not.toContain(ENCODED_AMPERSAND);
    expect(stored).not.toContain("ftp://");

    const again = await walk(new Date(NOW.getTime() + 2 * DAY_IN_MS));
    expect(again).toContainEqual(
      expect.objectContaining({
        summary: expect.objectContaining({
          unit: "slice",
          keyable: 1,
          heldBefore: 1,
          scheduled: 0,
        }),
      }),
    );
    expect(requested).toEqual([]);
  },
);

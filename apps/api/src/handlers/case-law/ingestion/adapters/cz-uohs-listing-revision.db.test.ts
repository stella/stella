import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { DAY_IN_MS } from "@stll/time";

import { authRelationsPart } from "@/api/db/auth-schema";
import {
  caseLawDecisions,
  caseLawReconciliationItems,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { CZ_UOHS_SYNTHETIC_LISTING } from "@/api/handlers/case-law/ingestion/adapters/__fixtures__/cz-uohs.synthetic";
import {
  czUohsAdapter,
  parseCzUohsListing,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { runReconciliationWorkUnit } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { metadataWithDecisionAbsorption } from "@/api/lib/case-law/decision-absorption";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

/**
 * The office's one listing against the rows the pipeline stored from it: the
 * real adapter, crawl, reconciliation and database, with the office and the
 * object store answered in process.
 */

const LISTING_URL = "https://uohs.gov.cz/opendata/rozhodnuti.jsonld";
const FIRST_DAY = new Date("2026-12-16T12:00:00.000Z");
/** Past the tip's staleness, so every day's walk is due. */
const WALK_INTERVAL_MS = DAY_IN_MS + 60 * 60_000;
const MAX_UNITS_PER_DAY = 8;
const fileUrl = (name: string) =>
  `https://uohs.gov.cz/download/sbirky_rozhodnuti/dokumenty/${name}`;

const testFetchState = createTestFetch();
const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations: { ...relations, ...authRelationsPart } });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;
let fakeS3: ReturnType<typeof startFakeS3>;
let sourceId: SafeId<"caseLawSource">;

// timeout: the embedded Postgres migrates its whole schema once for the file.
beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
}, 120_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  // The crawl's pause after a page; no test here is about pace.
  spyOn(Bun, "sleep").mockResolvedValue(undefined);
  fakeS3 = startFakeS3();
  office.files.clear();
  office.records = [];
  office.requested = [];
  sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: ADAPTER_KEYS.CZ_UOHS,
    name: "ÚOHS listing fixture",
  });
});

afterEach(async () => {
  mock.restore();
  setSystemTime();
  fakeS3.stop();
  await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
});

type StatedRecord = Record<string, unknown> & { iri: string };

/** What the office serves now, and the files it was asked for. */
const office: {
  records: StatedRecord[];
  files: Map<string, () => Response>;
  requested: string[];
} = { records: [], files: new Map(), requested: [] };

/** One day of the source: a crawl turn, then its walk and due retries. */
const runDay = async (day: number) => {
  const at = new Date(FIRST_DAY.getTime() + day * WALK_INTERVAL_MS);
  setSystemTime(at);
  office.requested = [];
  testFetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === LISTING_URL) {
        return Response.json({ rozhodnutí: office.records });
      }
      office.requested.push(url);
      const serve = office.files.get(url);
      return serve === undefined
        ? panic(`The office serves no ${url}`)
        : serve();
    }),
  );
  const scopedDb = createIngestionRoleScopedDb(db);
  await withCaseLawSourceIngestionLease(
    { scopedDb, sourceId },
    async (sourceLease) =>
      await runIngestionPipeline({
        publisherGate: getPublisherRequestGate(),
        checkPublisherProceedings: undefined,
        source: sourceLease.source,
        sourceLease,
        scopedDb,
        maxPages: 1,
      }),
  );
  const crawled = [...office.requested];
  office.requested = [];
  const units: Awaited<ReturnType<typeof runReconciliationWorkUnit>>[] = [];
  for (let turn = 0; turn < MAX_UNITS_PER_DAY; turn += 1) {
    // db-await-in-loop: each unit plans from what the last one stored
    const unit = await runReconciliationWorkUnit({
      publisherGate: getPublisherRequestGate(),
      adapterKey: ADAPTER_KEYS.CZ_UOHS,
      sourceId,
      reconciliation: czUohsAdapter.reconciliation,
      reparseStoredRaw: czUohsAdapter.reparseStoredRaw,
      scopedDb,
      now: () => at,
      fetchDelayMs: 0,
      sleep: async () => {
        await Promise.resolve();
      },
      sliceRetries: new Map(),
    });
    units.push(unit);
    if (unit.type === "idle") {
      break;
    }
  }
  // A day whose walk was not due proves nothing about what the walk asks for.
  expect(units[0]).toMatchObject({
    type: "worked",
    summary: { unit: "slice", slice: "all" },
  });
  expect(units.at(-1)?.type).toBe("idle");
  return { crawled, reconciled: [...office.requested] };
};

const storedRow = async (iri: string) =>
  (
    await db
      .select()
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          eq(caseLawDecisions.sourceDocumentId, iri),
        ),
      )
  ).at(0) ?? panic(`No stored row for ${iri}`);

const owedItems = async () =>
  await db
    .select()
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));

const [TEMPLATE] = parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING);
const recordWith = (dokument: unknown, detail = 90_001): StatedRecord => {
  const template = TEMPLATE ?? panic("A synthetic record");
  return {
    ...template,
    iri: template.iri.replace("90001", () => String(detail)),
    číslo_jednací: `${detail}/2026/163`,
    spisová_značka: `R${detail}/2026/VZ`,
    dokument,
  };
};
const listedFile = (name: string) => ({
  typ: "Digitální objekt",
  url: fileUrl(name),
});
/** A readable file whose text says which one it is. */
const serveText = (name: string, text: string) => {
  office.files.set(
    fileUrl(name),
    () => new Response(`{\\rtf1\\ansi ${text}\\par}`),
  );
};
const serveUnreadable = (name: string) => {
  office.files.set(fileUrl(name), () => new Response("an unknown format"));
};

test("a document the office adds to a record stored without one is fetched and stored", async () => {
  const before = recordWith(null);
  office.records = [before];
  await runDay(0);
  expect((await storedRow(before.iri)).fulltext).toBeNull();

  serveText("late.rtf", "The late document");
  office.records = [recordWith([listedFile("late.rtf")])];
  const day = await runDay(1);
  expect(day.crawled).toEqual([]);
  expect(day.reconciled).toEqual([fileUrl("late.rtf")]);
  expect((await storedRow(before.iri)).fulltext).toContain("The late document");
});

test("a readable document added to a record stored with an unreadable one is fetched and stored", async () => {
  serveUnreadable("scan.bin");
  const before = recordWith([listedFile("scan.bin")]);
  office.records = [before];
  await runDay(0);
  expect((await storedRow(before.iri)).fulltext).toBeNull();

  serveText("late.rtf", "The late document");
  office.records = [
    recordWith([listedFile("scan.bin"), listedFile("late.rtf")]),
  ];
  const day = await runDay(1);
  expect(day.crawled).toEqual([]);
  expect(day.reconciled).toContain(fileUrl("late.rtf"));
  expect((await storedRow(before.iri)).fulltext).toContain("The late document");
});

test.each([
  ["no-document-published", null],
  ["unsupported-format", [listedFile("scan.bin")]],
])(
  "a textless row stating %s is held while its record lists the same documents",
  async (documentAbsence, dokument) => {
    serveUnreadable("scan.bin");
    const before = recordWith(dokument);
    office.records = [before];
    await runDay(0);
    expect(await storedRow(before.iri)).toMatchObject({
      fulltext: null,
      metadata: { documents: dokument ?? [], documentAbsence },
    });
    expect(await runDay(1)).toEqual({ crawled: [], reconciled: [] });
    expect(await owedItems()).toEqual([]);
  },
);

test.each([
  ["no-document-published", null],
  ["unsupported-format", [listedFile("scan.bin")]],
])(
  "a textless row stating %s without its document list stays owed",
  async (_reason, dokument) => {
    serveUnreadable("scan.bin");
    const before = recordWith(dokument);
    office.records = [before];
    await runDay(0);
    await db
      .update(caseLawDecisions)
      .set({ metadata: sql`${caseLawDecisions.metadata} - 'documents'` })
      .where(eq(caseLawDecisions.sourceDocumentId, before.iri));
    await runDay(1);

    serveText("late.rtf", "The late document");
    office.records = [
      recordWith([...(dokument ?? []), listedFile("late.rtf")]),
    ];
    expect((await runDay(2)).reconciled).toContain(fileUrl("late.rtf"));
    expect((await storedRow(before.iri)).fulltext).toContain(
      "The late document",
    );
  },
);

test("a record without a document that gains an unreadable one is read once", async () => {
  const before = recordWith(null);
  office.records = [before];
  await runDay(0);
  expect((await storedRow(before.iri)).metadata).toMatchObject({
    documents: [],
    documentAbsence: "no-document-published",
  });

  serveUnreadable("scan.bin");
  office.records = [recordWith([listedFile("scan.bin")])];
  expect((await runDay(1)).reconciled).toEqual([fileUrl("scan.bin")]);
  expect((await storedRow(before.iri)).metadata).toMatchObject({
    documents: [listedFile("scan.bin")],
    documentAbsence: "unsupported-format",
  });
  expect((await runDay(2)).reconciled).toEqual([]);
  expect(await owedItems()).toEqual([]);
});

test.each([
  ["refused", 403],
  ["missing", 404],
])(
  "a row stored without text over a %s document is asked for on every walk",
  async (_name, status) => {
    office.files.set(
      fileUrl("first.rtf"),
      () => new Response("no document", { status }),
    );
    const before = recordWith([listedFile("first.rtf")]);
    office.records = [before];
    await runDay(0);
    const stored = await storedRow(before.iri);
    expect(stored.fulltext).toBeNull();
    expect(stored.metadata).not.toHaveProperty("documentAbsence");
    expect((await runDay(1)).reconciled).toContain(fileUrl("first.rtf"));
    expect((await runDay(2)).reconciled).toContain(fileUrl("first.rtf"));
  },
);

test("a row stored without text or a reason is owed on every walk", async () => {
  serveUnreadable("scan.bin");
  const before = recordWith([listedFile("scan.bin")]);
  office.records = [before];
  await runDay(0);
  await db
    .update(caseLawDecisions)
    .set({ metadata: sql`${caseLawDecisions.metadata} - 'documentAbsence'` })
    .where(eq(caseLawDecisions.sourceDocumentId, before.iri));
  expect((await runDay(1)).reconciled).toEqual([fileUrl("scan.bin")]);
  expect((await runDay(2)).reconciled).toEqual([fileUrl("scan.bin")]);
});

test("a record stored with text whose document address changed is read again", async () => {
  serveText("first.rtf", "The first wording");
  const before = recordWith([listedFile("first.rtf")]);
  office.records = [before];
  await runDay(0);
  expect((await storedRow(before.iri)).fulltext).toContain("The first wording");

  serveText("second.rtf", "The second wording");
  office.records = [recordWith([listedFile("second.rtf")])];
  const day = await runDay(1);
  expect(day.crawled).toEqual([]);
  expect(day.reconciled).toEqual([fileUrl("second.rtf")]);
  expect((await storedRow(before.iri)).fulltext).toContain(
    "The second wording",
  );
  expect(await owedItems()).toEqual([]);
});

test("a readable document added beside the one a record's text came from is stored with it", async () => {
  serveText("first.rtf", "The first wording");
  const before = recordWith([listedFile("first.rtf")]);
  office.records = [before];
  await runDay(0);

  serveText("annex.rtf", "The annex");
  const files = [listedFile("first.rtf"), listedFile("annex.rtf")];
  office.records = [recordWith(files)];
  expect((await runDay(1)).reconciled).toEqual(files.map(({ url }) => url));
  expect((await storedRow(before.iri)).metadata).toMatchObject({
    documents: files,
  });
  expect((await runDay(2)).reconciled).toEqual([]);
});

test("a record that lost one of its documents is read once and keeps its text", async () => {
  serveText("first.rtf", "The first wording");
  serveText("annex.rtf", "The annex");
  const before = recordWith([listedFile("first.rtf"), listedFile("annex.rtf")]);
  office.records = [before];
  await runDay(0);

  office.records = [recordWith([listedFile("first.rtf")])];
  expect((await runDay(1)).reconciled).toEqual([fileUrl("first.rtf")]);
  const stored = await storedRow(before.iri);
  expect(stored.fulltext).toContain("The first wording");
  expect(stored.metadata).toMatchObject({
    documents: [listedFile("first.rtf")],
  });
  expect((await runDay(2)).reconciled).toEqual([]);
});

test("a record that lost its only document keeps the text and asks for no file", async () => {
  serveText("first.rtf", "The first wording");
  const before = recordWith([listedFile("first.rtf")]);
  office.records = [before];
  await runDay(0);

  office.records = [recordWith(null)];
  expect((await runDay(1)).reconciled).toEqual([]);
  const stored = await storedRow(before.iri);
  expect(stored.fulltext).toContain("The first wording");
  expect(stored.metadata).toMatchObject({ documents: [] });
  expect(await owedItems()).toEqual([]);
});

test.each([
  ["is unavailable", 503],
  ["is refused", 403],
  ["is not there yet", 404],
])(
  "a changed record whose new document %s stays owed until it is read",
  async (_name, status) => {
    serveText("first.rtf", "The first wording");
    const before = recordWith([listedFile("first.rtf")]);
    office.records = [before];
    await runDay(0);

    office.files.set(
      fileUrl("second.rtf"),
      () => new Response("no document", { status }),
    );
    office.records = [recordWith([listedFile("second.rtf")])];
    expect((await runDay(1)).reconciled).toContain(fileUrl("second.rtf"));
    const unread = await storedRow(before.iri);
    expect(unread.fulltext).toContain("The first wording");
    expect(unread.metadata).toMatchObject({
      documents: [listedFile("first.rtf")],
    });
    expect(await owedItems()).toMatchObject([
      { status: "parked", attempts: 1 },
    ]);
    // A later walk of the same listing keeps the item's retry history.
    await runDay(3);
    expect(await owedItems()).toMatchObject([
      { status: "parked", attempts: 2 },
    ]);

    serveText("second.rtf", "The second wording");
    // Past the longest retry backoff.
    await runDay(13);
    const stored = await storedRow(before.iri);
    expect(stored.fulltext).toContain("The second wording");
    expect(stored.metadata).toMatchObject({
      documents: [listedFile("second.rtf")],
    });
    expect(await owedItems()).toEqual([]);
  },
);

test.each([403, 404])(
  "a new document that answers %d for good is asked for weekly and stays listed as owed",
  async (status) => {
    serveText("first.rtf", "The first wording");
    const before = recordWith([listedFile("first.rtf")]);
    office.records = [before];
    await runDay(0);
    office.files.set(
      fileUrl("second.rtf"),
      () => new Response("no document", { status }),
    );
    office.records = [recordWith([listedFile("second.rtf")])];
    const askedOn: number[] = [];
    // Each day a retry falls due, and the day before it.
    for (const day of [1, 2, 3, 4, 6, 7, 13, 14, 20, 21]) {
      // db-await-in-loop: each day continues from what the last one stored
      if ((await runDay(day)).reconciled.length > 0) {
        askedOn.push(day);
      }
    }
    expect(askedOn).toEqual([1, 2, 3, 4, 7, 14, 21]);
    expect(await owedItems()).toMatchObject([
      {
        status: "parked",
        attempts: askedOn.length,
        lastError: "listing-revision-unread",
      },
    ]);
    const stored = await storedRow(before.iri);
    expect(stored.fulltext).toContain("The first wording");
    expect(stored.metadata).toMatchObject({
      documents: [listedFile("first.rtf")],
    });
  },
);

test("a refused document does not let the text of another one mark the record read", async () => {
  serveText("first.rtf", "The first wording");
  const before = recordWith([listedFile("first.rtf")]);
  office.records = [before];
  await runDay(0);

  serveText("annex.rtf", "The annex");
  office.files.set(
    fileUrl("second.rtf"),
    () => new Response("no document", { status: 404 }),
  );
  const files = [listedFile("second.rtf"), listedFile("annex.rtf")];
  office.records = [recordWith(files)];
  await runDay(1);
  const unread = await storedRow(before.iri);
  expect(unread.fulltext).toContain("The first wording");
  expect(unread.metadata).toMatchObject({
    documents: [listedFile("first.rtf")],
  });
  expect(await owedItems()).toMatchObject([{ status: "parked" }]);

  serveText("second.rtf", "The second wording");
  await runDay(13);
  const stored = await storedRow(before.iri);
  expect(stored.fulltext).toContain("The second wording");
  expect(stored.metadata).toMatchObject({ documents: files });
});

test("a redacted, an absorbed and a withdrawn row are left alone when their listing changes", async () => {
  serveText("first.rtf", "The first wording");
  const redacted = recordWith([listedFile("first.rtf")], 90_001);
  const absorbed = recordWith([listedFile("first.rtf")], 90_002);
  const judgment = recordWith([listedFile("first.rtf")], 90_003);
  const withdrawn = recordWith([listedFile("first.rtf")], 90_004);
  office.records = [redacted, absorbed, judgment, withdrawn];
  await runDay(0);
  const judgmentId = (await storedRow(judgment.iri)).id;
  await db
    .update(caseLawDecisions)
    .set({
      redactedAt: FIRST_DAY,
      fulltext: null,
      sections: null,
      documentAst: null,
      contentHash: null,
      sourceRaw: null,
    })
    .where(eq(caseLawDecisions.sourceDocumentId, redacted.iri));
  await db
    .update(caseLawDecisions)
    .set({
      metadata: metadataWithDecisionAbsorption(
        sql`${caseLawDecisions.metadata}`,
        {
          decisionId: judgmentId,
          kind: DECISION_SUPPLEMENT_KIND.REASONS,
          sourceDocumentId: absorbed.iri,
        },
      ),
    })
    .where(eq(caseLawDecisions.sourceDocumentId, absorbed.iri));
  await db
    .update(caseLawDecisions)
    .set({ textWithdrawnAt: FIRST_DAY })
    .where(eq(caseLawDecisions.sourceDocumentId, withdrawn.iri));
  const settled = async () =>
    await Promise.all(
      [redacted, absorbed, withdrawn].map(
        async ({ iri }) => await storedRow(iri),
      ),
    );
  const before = await settled();

  office.records = [
    recordWith([listedFile("second.rtf")], 90_001),
    recordWith([listedFile("second.rtf")], 90_002),
    judgment,
    recordWith([listedFile("second.rtf")], 90_004),
  ];
  expect((await runDay(1)).reconciled).toEqual([]);
  expect(await settled()).toEqual(before);
});

test("the first walk over rows an earlier crawl stored asks for no unchanged record", async () => {
  serveText("plain.rtf", "Plain");
  serveText("extra.rtf", "Extra keys");
  const spaced = "https://uohs.gov.cz/download/a  b.rtf?x=1&amp;y=2";
  office.files.set(spaced, () => new Response("{\\rtf1\\ansi Spaced\\par}"));
  office.files.set(
    "https://uohs.gov.cz/download/a%20%20b.rtf?x=1&amp;y=2",
    () => new Response("{\\rtf1\\ansi Spaced\\par}"),
  );
  office.records = [
    recordWith([listedFile("plain.rtf")], 90_001),
    // jsonb returns the entry's keys in its own order.
    recordWith(
      [
        {
          url: fileUrl("extra.rtf"),
          název: { en: "Text", cs: "Znění" },
          typ: "Digitální objekt",
          a: null,
        },
      ],
      90_002,
    ),
    recordWith(
      [
        { typ: " Digitální &amp; objekt ", url: spaced },
        { typ: "Digitální objekt", url: "not an address" },
        listedFile("plain.rtf"),
      ],
      90_003,
    ),
    recordWith(null, 90_004),
    recordWith([], 90_005),
  ];
  await runDay(0);
  for (const { iri } of office.records.slice(0, 3)) {
    // db-await-in-loop: three fixture rows
    expect((await storedRow(iri)).fulltext).not.toBeNull();
  }
  expect(await runDay(1)).toEqual({ crawled: [], reconciled: [] });
  expect(await owedItems()).toEqual([]);
});

test("a row stored without its document list is not asked for on every walk", async () => {
  serveText("first.rtf", "The first wording");
  serveText("other.rtf", "Another decision");
  const bare = recordWith([listedFile("first.rtf")], 90_001);
  office.records = [bare, recordWith([listedFile("other.rtf")], 90_002)];
  await runDay(0);
  await db
    .update(caseLawDecisions)
    .set({ metadata: sql`${caseLawDecisions.metadata} - 'documents'` })
    .where(eq(caseLawDecisions.sourceDocumentId, bare.iri));

  expect((await runDay(1)).reconciled).toEqual([]);
  expect(await owedItems()).toEqual([]);
});

test("a change of the listing outside its documents asks for no file", async () => {
  serveText("first.rtf", "The first wording");
  const before = recordWith([listedFile("first.rtf")]);
  office.records = [before];
  await runDay(0);
  office.records = [{ ...before, věc: { cs: "Upravený předmět" } }];
  expect((await runDay(1)).reconciled).toEqual([]);
});

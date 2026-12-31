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
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { PUBLISHER_REFUSAL_UNTIL } from "@stll/case-law-ingestion-core/publisher-refusal-hold";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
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
import { resetPublisherGateFixtures } from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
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
const RETRY_PAUSE_MS = 250;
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

/** A source with no rows and no cursor of its own. */
const openSource = async () => {
  sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: ADAPTER_KEYS.CZ_UOHS,
    name: "ÚOHS listing fixture",
  });
};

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
  await openSource();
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
  /** Every pause of the retries, and what was asked for before it. */
  pauses: { ms: number; requestedBefore: number }[];
} = { records: [], files: new Map(), requested: [], pauses: [] };

/** One day of the source: a crawl turn, then its walk and due retries. */
/** End the hold two refused documents in a row began; false when there is none. */
const endPublisherHold = async (): Promise<boolean> => {
  const ended = await db
    .update(caseLawSources)
    .set({
      config: sql`jsonb_set(${caseLawSources.config}, array[${PUBLISHER_REFUSAL_UNTIL}::text], '1')`,
    })
    .where(
      and(
        eq(caseLawSources.id, sourceId),
        sql`(${caseLawSources.config} ->> ${PUBLISHER_REFUSAL_UNTIL})::float8 > 1`,
      ),
    )
    .returning({ id: caseLawSources.id });
  resetPublisherGateFixtures();
  return ended.length > 0;
};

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
  office.pauses = [];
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
      fetchDelayMs: RETRY_PAUSE_MS,
      sleep: async (ms) => {
        office.pauses.push({ ms, requestedBefore: office.requested.length });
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
  expect(units).toContainEqual(
    expect.objectContaining({
      summary: expect.objectContaining({ unit: "slice", slice: "all" }),
    }),
  );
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

test("a refused address in a stored list keeps the note that says why", async () => {
  const instance = "https://uohs.gov.cz/cs/ciselniky/instance/2.html";
  const listed = {
    ...recordWith(null),
    instance: ["ftp://uohs.gov.cz/instance/2.html", instance],
  };
  office.records = [listed];
  await runDay(0);
  const { metadata } = await storedRow(listed.iri);
  expect(metadata).toMatchObject({
    instance: [null, instance],
    metadataUrlDiagnostics: {
      entries: [{ address: "instance[0]", reason: "unsafe-protocol" }],
    },
  });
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
    expect((await runDay(1)).reconciled).toEqual(
      (dokument ?? []).map(({ url }) => url),
    );
    const unlisted = await storedRow(before.iri);
    expect(unlisted.fulltext).toBeNull();
    expect(unlisted.metadata).not.toHaveProperty("documents");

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
  const kept = [...fakeS3.objects.values()].map(({ bytes }) =>
    new TextDecoder().decode(bytes),
  );
  expect(kept.some((text) => text.includes("The annex"))).toBe(true);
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

test.each([403, 404])(
  "a changed document that answers %d does not let the text of another one mark the record read",
  async (status) => {
    serveText("first.rtf", "The first wording");
    const before = recordWith([listedFile("first.rtf")]);
    office.records = [before];
    await runDay(0);

    serveText("annex.rtf", "The annex");
    office.files.set(
      fileUrl("second.rtf"),
      () => new Response("no document", { status }),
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
  },
);

/** A record first stored by the crawl, or behind its frontier by the walk. */
const storeNewRecord = async (
  by: "crawl" | "walk",
  dokument: ReturnType<typeof listedFile>[],
) => {
  const record = recordWith(dokument, 90_001);
  if (by === "walk") {
    office.records = [recordWith(null, 90_009)];
    await runDay(-1);
  }
  office.records = [record, ...office.records];
  const day = await runDay(0);
  expect(day[by === "crawl" ? "crawled" : "reconciled"]).toEqual(
    dokument.map(({ url }) => url),
  );
  return record;
};

test.each([
  ["crawl", 403],
  ["crawl", 404],
  ["walk", 403],
  ["walk", 404],
] as const)(
  "a new record the %s stores with one document answering %d is read again until it has both",
  async (by, status) => {
    serveText("annex.rtf", "The annex");
    office.files.set(
      fileUrl("first.rtf"),
      () => new Response("no document", { status }),
    );
    const files = [listedFile("first.rtf"), listedFile("annex.rtf")];
    const { iri } = await storeNewRecord(by, files);
    const partial = await storedRow(iri);
    expect(partial.fulltext).toContain("The annex");
    expect(partial.metadata).toMatchObject({ documents: files });

    // Past the first retry delays, still refused: the text stays.
    expect((await runDay(1)).reconciled).toContain(fileUrl("first.rtf"));
    expect((await runDay(2)).reconciled).toContain(fileUrl("first.rtf"));
    expect(await owedItems()).toMatchObject([
      { status: "parked", lastError: "listing-revision-unread" },
    ]);
    expect((await storedRow(iri)).fulltext).toContain("The annex");

    serveText("first.rtf", "The first wording");
    await runDay(10);
    const whole = await storedRow(iri);
    expect(whole.fulltext).toContain("The first wording");
    expect(whole.metadata).not.toHaveProperty("readOutcome");
    expect(await owedItems()).toEqual([]);
    expect((await runDay(11)).reconciled).toEqual([]);
  },
);

test("a new record with the text of one document and another gone for good is asked for weekly", async () => {
  serveText("annex.rtf", "The annex");
  office.files.set(
    fileUrl("first.rtf"),
    () => new Response("no document", { status: 404 }),
  );
  await storeNewRecord("crawl", [
    listedFile("first.rtf"),
    listedFile("annex.rtf"),
  ]);
  const askedOn: number[] = [];
  // Each day a retry falls due, and the day before it.
  for (const day of [1, 2, 3, 5, 6, 12, 13, 19, 20]) {
    // db-await-in-loop: each day continues from what the last one stored
    if ((await runDay(day)).reconciled.length > 0) {
      askedOn.push(day);
    }
  }
  expect(askedOn).toEqual([1, 2, 3, 6, 13, 20]);
  expect(await owedItems()).toMatchObject([
    { status: "parked", lastError: "listing-revision-unread" },
  ]);
});

test("a withdrawn row is read when its documents change, and not otherwise", async () => {
  serveText("first.rtf", "The first wording");
  serveText("second.rtf", "The second wording");
  const files = [listedFile("first.rtf")];
  const same = recordWith(files, 90_001);
  const changed = recordWith(files, 90_002);
  const unlisted = recordWith(files, 90_003);
  const unlistedEmptied = recordWith(null, 90_004);
  office.records = [same, changed, unlisted, unlistedEmptied];
  await runDay(0);
  await db
    .update(caseLawDecisions)
    .set({ textWithdrawnAt: FIRST_DAY })
    .where(eq(caseLawDecisions.sourceId, sourceId));
  await db
    .update(caseLawDecisions)
    .set({
      metadata: sql`(${caseLawDecisions.metadata} - 'documents') || '{"readOutcome":{"type":"absent"}}'::jsonb`,
    })
    .where(
      inArray(caseLawDecisions.sourceDocumentId, [
        unlisted.iri,
        unlistedEmptied.iri,
      ]),
    );
  expect((await runDay(1)).reconciled).toEqual([]);
  expect(await owedItems()).toEqual([]);

  office.records = [
    same,
    recordWith([listedFile("second.rtf")], 90_002),
    unlisted,
    unlistedEmptied,
  ];
  expect((await runDay(2)).reconciled).toEqual([fileUrl("second.rtf")]);
  expect((await storedRow(changed.iri)).textWithdrawnAt).toEqual(FIRST_DAY);
  expect((await runDay(3)).reconciled).toEqual([]);
});

test("the walk pauses before it builds each owed record", async () => {
  serveText("first.rtf", "The first wording");
  serveText("second.rtf", "The second wording");
  const listing = (name: string) => [
    recordWith([listedFile(name)], 90_001),
    recordWith([listedFile(name)], 90_002),
  ];
  office.records = listing("first.rtf");
  await runDay(0);
  office.records = listing("second.rtf");
  expect((await runDay(1)).reconciled).toHaveLength(2);
  expect(office.pauses.filter(({ ms }) => ms === RETRY_PAUSE_MS)).toEqual([
    { ms: RETRY_PAUSE_MS, requestedBefore: 0 },
    { ms: RETRY_PAUSE_MS, requestedBefore: 1 },
  ]);
});

test("a redacted row and an absorbed row are left alone when their listing changes", async () => {
  serveText("first.rtf", "The first wording");
  const redacted = recordWith([listedFile("first.rtf")], 90_001);
  const absorbed = recordWith([listedFile("first.rtf")], 90_002);
  const judgment = recordWith([listedFile("first.rtf")], 90_003);
  office.records = [redacted, absorbed, judgment];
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
  const settled = async () =>
    await Promise.all(
      [redacted, absorbed].map(async ({ iri }) => await storedRow(iri)),
    );
  const before = await settled();

  office.records = [
    recordWith([listedFile("second.rtf")], 90_001),
    recordWith([listedFile("second.rtf")], 90_002),
    judgment,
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

const FILE_OUTCOMES = {
  read: (name: string) => new Response(`{\\rtf1\\ansi Text of ${name}\\par}`),
  refused: () => new Response("no document", { status: 403 }),
  absent: () => new Response("no document", { status: 404 }),
  "parse-failed": () => new Response("{\\rtf1\\ansi }"),
  unsupported: () => new Response("an unknown format"),
} as const satisfies Record<string, (name: string) => Response>;
type FileOutcome = keyof typeof FILE_OUTCOMES;
const FILE_OUTCOME_NAMES: readonly FileOutcome[] = [
  "read",
  "refused",
  "absent",
  "parse-failed",
  "unsupported",
];

/** List the files and serve each as its outcome says. */
const serveOutcomes = (outcomes: readonly FileOutcome[]) =>
  outcomes.map((outcome, index) => {
    const name = `${outcome}-${index}.rtf`;
    office.files.set(fileUrl(name), () => FILE_OUTCOMES[outcome](name));
    return listedFile(name);
  });

test(
  "stored text gives way only to a file no unread one precedes, and a record without text takes the first readable file",
  async () => {
    await assertProperty(
      "stored text gives way only to a file no unread one precedes, and a record without text takes the first readable file",
      fc.property(
        fc.array(
          fc.record({
            holdsText: fc.boolean(),
            outcomes: fc.array(fc.constantFrom(...FILE_OUTCOME_NAMES), {
              minLength: 1,
              maxLength: 3,
            }),
          }),
          { minLength: 4, maxLength: 10 },
        ),
        async (cases) => {
          await db
            .delete(caseLawSources)
            .where(eq(caseLawSources.id, sourceId));
          await openSource();
          office.files.clear();
          serveText("held.rtf", "The held wording");
          const before = [listedFile("held.rtf")];
          office.records = cases.map(({ holdsText }, index) =>
            recordWith(holdsText ? before : null, 90_001 + index),
          );
          await runDay(0);
          const originals = new Map(
            (await db.select().from(caseLawDecisions)).map((row) => [
              row.sourceDocumentId,
              {
                sourceHash: row.sourceHash,
                sourceRawS3Key: row.sourceRawS3Key,
              },
            ]),
          );
          const listed = cases.map(({ outcomes }) => serveOutcomes(outcomes));
          office.records = listed.map((files, index) =>
            recordWith(files, 90_001 + index),
          );
          await runDay(1);
          // Each hold remembers what was refused, so every return gets further.
          for (const later of cases.keys()) {
            // db-await-in-loop: a run starts from the hold the last one stored
            if (!(await endPublisherHold())) {
              break;
            }
            await runDay(2 + later);
          }
          expect(await endPublisherHold()).toBe(false);

          const owed = new Set(
            (await owedItems()).map(({ identityKey }) => identityKey),
          );
          for (const [index, { holdsText, outcomes }] of cases.entries()) {
            const { iri } = recordWith(null, 90_001 + index);
            // db-await-in-loop: at most ten rows
            const row = await storedRow(iri);
            const readable = outcomes.indexOf("read");
            if (holdsText && readable !== 0) {
              expect(row.fulltext).toContain("The held wording");
              expect(row.documentUrl).toBe(fileUrl("held.rtf"));
              expect(row).toMatchObject(
                originals.get(iri) ?? panic("The row stored first"),
              );
              expect(row.metadata).toMatchObject({ documents: before });
              expect(owed).toContain(`document:${iri}`);
              continue;
            }
            if (readable === -1) {
              expect(row.fulltext).toBeNull();
              continue;
            }
            expect(row.fulltext).toContain(`Text of read-${readable}.rtf`);
            expect(row.metadata).toMatchObject({ documents: listed[index] });
            // A file refused or missing is asked for again; one that was read
            // and gives no text is stored, for a later parser version.
            expect(owed.has(`document:${iri}`)).toBe(
              outcomes.some((o) => o === "refused" || o === "absent"),
            );
          }
        },
      ),
      { numRuns: 12 },
    );
  },
  propertyTestTimeout(60_000),
);

test.each([403, 404])(
  "a record without text takes its annex, and the decision takes over when its %d ends",
  async (status) => {
    const before = recordWith(null);
    office.records = [before];
    await runDay(0);
    serveText("annex.rtf", "The annex");
    office.files.set(
      fileUrl("decision.rtf"),
      () => new Response("no document", { status }),
    );
    const files = [listedFile("decision.rtf"), listedFile("annex.rtf")];
    office.records = [recordWith(files)];
    await runDay(1);
    expect((await storedRow(before.iri)).fulltext).toContain("The annex");
    expect(await owedItems()).toMatchObject([
      { status: "parked", lastError: "listing-revision-unread" },
    ]);

    serveText("decision.rtf", "The decision");
    await runDay(13);
    const whole = await storedRow(before.iri);
    expect(whole.fulltext).toContain("The decision");
    expect(whole.documentUrl).toBe(fileUrl("decision.rtf"));
    expect(whole.metadata).not.toHaveProperty("readOutcome");
    expect((await runDay(14)).reconciled).toEqual([]);
  },
);

test("a new text beside a file gone for good lands, and the file is asked for weekly", async () => {
  serveText("first.rtf", "The first wording");
  const before = recordWith([listedFile("first.rtf")]);
  office.records = [before];
  await runDay(0);
  office.records = [recordWith(serveOutcomes(["read", "absent"]))];
  const askedOn: number[] = [];
  // Each day a retry falls due, and days between them.
  for (const day of [1, 2, 3, 4, 6, 7, 13, 14, 20, 21]) {
    // db-await-in-loop: each day continues from what the last one stored
    if ((await runDay(day)).reconciled.length > 0) {
      askedOn.push(day);
    }
    expect((await storedRow(before.iri)).fulltext).toContain("Text of read-0");
  }
  expect(askedOn).toEqual([1, 2, 3, 4, 7, 14, 21]);
});

const UNPARSED_FIRST: readonly (readonly FileOutcome[])[] = [
  ["parse-failed", "read"],
  ["unsupported", "read"],
  ["parse-failed"],
  ["unsupported"],
];

test.each(
  UNPARSED_FIRST.map((outcomes) => [outcomes.join(", "), outcomes] as const),
)(
  "a row keeps its text and its original over a changed list of %s, and stays owed",
  async (_name, outcomes) => {
    serveText("first.rtf", "The first wording");
    const before = recordWith([listedFile("first.rtf")]);
    office.records = [before];
    await runDay(0);
    const held = await storedRow(before.iri);
    office.records = [recordWith(serveOutcomes(outcomes))];
    await runDay(1);
    expect(await storedRow(before.iri)).toMatchObject({
      fulltext: held.fulltext,
      documentUrl: held.documentUrl,
      sourceHash: held.sourceHash,
      sourceRawS3Key: held.sourceRawS3Key,
      metadata: { documents: [listedFile("first.rtf")] },
    });
    expect(await owedItems()).toMatchObject([
      { status: "parked", lastError: "listing-revision-unread" },
    ]);

    // The office replaces the file: the new text takes over.
    const repaired = serveOutcomes(["read"]);
    office.records = [recordWith(repaired)];
    await runDay(2);
    const read = await storedRow(before.iri);
    expect(read.fulltext).toContain("Text of read-0");
    expect(read.metadata).toMatchObject({ documents: repaired });
    expect(await owedItems()).toEqual([]);
  },
);

test.each(["parse-failed", "unsupported"] as const)(
  "a record whose text comes from behind a stored %s file is found by its extraction facts",
  async (unread) => {
    const behind = 90_001;
    const ahead = 90_002;
    office.records = [recordWith(null, behind), recordWith(null, ahead)];
    await runDay(0);
    office.records = [
      recordWith(serveOutcomes([unread, "read"]), behind),
      recordWith(serveOutcomes(["read", unread]), ahead),
    ];
    await runDay(1);
    expect(await owedItems()).toEqual([]);

    const found = await db
      .select({ iri: caseLawDecisions.sourceDocumentId })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          sql`exists (
            select 1
            from jsonb_array_elements(${caseLawDecisions.metadata} -> 'documentExtraction' -> 'failures') as failure
            join jsonb_array_elements(${caseLawDecisions.metadata} -> 'documents')
              with ordinality as listed(document, position)
              on listed.document ->> 'url' = ${caseLawDecisions.documentUrl}
            where failure ->> 'type' <> 'fetch-failed'
              and (failure ->> 'index')::int < listed.position - 1
          )`,
        ),
      );
    expect(found).toEqual([{ iri: recordWith(null, behind).iri }]);
  },
);

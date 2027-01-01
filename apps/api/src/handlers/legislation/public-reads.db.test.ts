import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  PUBLIC_COUNTRY_UNAVAILABLE_STATUS,
  publicCountryUnavailable,
} from "@stll/api-contract/public-country-capability";
import type { StatuteCitedBy } from "@stll/api-contract/statute-citation-tracking";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { EMPTY_AST } from "@stll/legal-ast/document-types";
import type { EmptyAst } from "@stll/legal-ast/document-types";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { foldToAscii, normalizeUnicode } from "@stll/text-normalize";

import {
  LEGISLATION_TITLE_SORT_KEY_CHARS,
  legislationDocuments,
  legislationFacetCounts,
  legislationFacetRefreshes,
  legislationSources,
} from "@/api/db/schema";
import { createStatuteCitationCountRepair } from "@/api/handlers/case-law/provisions/citation-count-repair";
import {
  readStatuteByEliHandler,
  resolveStatuteWorkVersion,
} from "@/api/handlers/legislation/by-eli";
import { legislationShelfSuccessResponseSchema } from "@/api/handlers/legislation/catalog-response";
import {
  buildLegislationFacetsQuery,
  LEGISLATION_FACET_STALE_AFTER_MS,
  readLegislationFacets as readLegislationFacetsResult,
  readLegislationFacetsHandler,
} from "@/api/handlers/legislation/facets";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import {
  LEGISLATION_LIST_CURSOR_KIND,
  listStatutesHandler,
} from "@/api/handlers/legislation/list";
import * as sourcePolicy from "@/api/handlers/legislation/non-redistributable-sources";
import { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import { createResolveStatutes } from "@/api/handlers/legislation/public-resolve";
import { resolveStatutesHandler } from "@/api/handlers/legislation/resolve";
import {
  readLegislationShelf,
  readLegislationShelfHandler,
} from "@/api/handlers/legislation/shelf";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { PAGINATION_CURSOR_MAX_CHARS } from "@/api/lib/custom-schema";
import { refreshLegislationFacetCounts } from "@/api/lib/legal-search/legislation-facet-refresh";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import type {
  LegislationPublicReadDb,
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { legalDayFromToday } from "@/api/tests/helpers/legal-day";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { serveForTest } from "@/api/tests/helpers/test-server";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/** The facets read, failing the test on an error result. */
const readLegislationFacets = async (
  ...args: Parameters<typeof readLegislationFacetsResult>
) => (await readLegislationFacetsResult(...args)).unwrap();

// Public statute reads over a fixture whose current version is neither the
// newest row nor the newest window: one superseded version, one in force and
// one that only opens in the future.

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let legislationDb: LegislationPublicReadDb;
let shelfDb: LegislationReadDb;
let shelfClient: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let historyDb: LegislationReadDb;
let historyClient: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let ownerDb: LegislationReadDb;

const unpublishedStatutes = ["POL", "DEU"].map((country) => ({
  country,
  id: createSafeId<"legislationDocument">(),
  eli: `${country}/2020/123`,
}));

const openSourceId = createSafeId<"legislationSource">();
const closedSourceId = createSafeId<"legislationSource">();
const lateSourceId = createSafeId<"legislationSource">();
const lateAct = createSafeId<"legislationDocument">();

const civilCodeSuperseded = createSafeId<"legislationDocument">();
const civilCodeOpenOlder = createSafeId<"legislationDocument">();
const civilCodeCurrent = createSafeId<"legislationDocument">();
const civilCodeFuture = createSafeId<"legislationDocument">();
const civilCodeEnglish = createSafeId<"legislationDocument">();
const labourCode = createSafeId<"legislationDocument">();
const longTitleAct = createSafeId<"legislationDocument">();
const registerAct = createSafeId<"legislationDocument">();
const sunsetAct = createSafeId<"legislationDocument">();
const withheldAct = createSafeId<"legislationDocument">();
const czechCivilCode = createSafeId<"legislationDocument">();
const czechCivilCodeAmendment = createSafeId<"legislationDocument">();
const corporationsAct = createSafeId<"legislationDocument">();
const shelfFreshSuperseded = createSafeId<"legislationDocument">();
const shelfFresh = createSafeId<"legislationDocument">();
const shelfEdgeRecent = createSafeId<"legislationDocument">();
const shelfStale = createSafeId<"legislationDocument">();
const shelfUpcomingCurrent = createSafeId<"legislationDocument">();
const shelfUpcomingNext = createSafeId<"legislationDocument">();
const shelfUpcomingLater = createSafeId<"legislationDocument">();
const shelfEdgeFuture = createSafeId<"legislationDocument">();
const shelfFarFuture = createSafeId<"legislationDocument">();
const shelfWithheldFuture = createSafeId<"legislationDocument">();

const LEGISLATION_SHELF_WINDOW_DAYS = LIMITS.legislationShelfWindowDays;

const daysFromToday = (days: number): string => legalDayFromToday("CZE", days);

/**
 * The default listing, newest consolidation first, ties broken by id
 * descending. The two civil code languages open on the same day, so their
 * mutual order is whatever the generated ids say.
 */
const recencyOrder = [
  corporationsAct,
  ...[civilCodeCurrent, civilCodeEnglish].toSorted((a, b) => (a < b ? 1 : -1)),
  czechCivilCodeAmendment,
  czechCivilCode,
  labourCode,
  // Its only wording closed today: listed as ended, not dropped.
  sunsetAct,
  longTitleAct,
  registerAct,
];
const enumeratedAmendments = Array.from(
  { length: 1000 },
  (_, index) => `act-${index.toString(36).padStart(4, "0")}`,
).join(", ");
const longOfficialTitle = `Long legislation title amending ${enumeratedAmendments}`;

/** The window boundary the half-open validity interval turns on. */
const today = daysFromToday(0);

type DocumentSeed = {
  id: SafeId<"legislationDocument">;
  documentType?: string;
  sourceId: SafeId<"legislationSource">;
  eli: string;
  title: string;
  country?: string;
  language?: string;
  metadata?: Record<string, unknown>;
  documentAst?: DocumentAst | EmptyAst;
  fulltext?: string;
  versionValidFrom: string | null;
  versionValidTo: string | null;
};

const seedDocument = ({
  id,
  documentType = "act",
  sourceId,
  eli,
  title,
  country = "CZE",
  language = "cs",
  metadata,
  documentAst,
  fulltext,
  versionValidFrom,
  versionValidTo,
}: DocumentSeed) => ({
  id,
  sourceId,
  eli,
  title,
  country,
  language,
  documentType,
  status: "current",
  versionValidFrom,
  versionValidTo,
  ...(metadata === undefined ? {} : { metadata }),
  ...(documentAst === undefined ? {} : { documentAst }),
  ...(fulltext === undefined ? {} : { fulltext }),
});

const DELIVERY_ANCHOR = "sec-2079";
const UNKNOWN_ANCHOR = "sec-9999";
const SECTION_SIGN = "\u00a7";

/**
 * One consolidation's structure: the provision under test, a paragraph that
 * belongs to it, and a sibling section that has to stay out of the extracted
 * text. Passing null repeals the provision, leaving the anchor absent.
 */
const statuteAst = (deliveryText: string | null): DocumentAst => {
  const provision: Block[] =
    deliveryText === null
      ? []
      : [
          {
            id: "b-1",
            anchorId: DELIVERY_ANCHOR,
            type: "heading",
            level: 2,
            inlines: [{ type: "text", text: `${SECTION_SIGN} 2079` }],
            plainText: `${SECTION_SIGN} 2079`,
          },
          {
            id: "b-2",
            anchorId: "p-2079-1",
            type: "paragraph",
            inlines: [{ type: "text", text: deliveryText }],
            plainText: deliveryText,
          },
        ];

  return {
    version: 1,
    source: { system: "test", documentId: "", webUrl: "", printUrl: "" },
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
      ...provision,
      {
        id: "b-3",
        anchorId: "sec-2080",
        type: "heading",
        level: 2,
        inlines: [{ type: "text", text: `${SECTION_SIGN} 2080` }],
        plainText: `${SECTION_SIGN} 2080`,
      },
      {
        id: "b-4",
        anchorId: "p-2080-1",
        type: "paragraph",
        inlines: [{ type: "text", text: "Unrelated neighbouring rule." }],
        plainText: "Unrelated neighbouring rule.",
      },
    ],
  };
};

const HISTORY_WINDOWS = [
  { validFrom: "2010-01-01", validTo: "2013-12-31" },
  { validFrom: "2014-01-01", validTo: "2016-12-31" },
  { validFrom: "2017-01-01", validTo: "2019-12-31" },
  { validFrom: "2020-01-01", validTo: null },
] as const;

/**
 * A Work whose provision keeps its words through a reprint that changed only
 * the spacing, with one consolidation whose structure cannot be read in
 * between, oldest first as `HISTORY_WINDOWS` orders them.
 */
const WORDING_WORK_ELI = "CZ/2002/1";
const WORDING_WORK_TEXTS = [
  "The seller shall deliver within thirty days.",
  // A no-break space and a doubled space: the same words, typeset anew.
  "The seller shall\u00a0deliver  within thirty days.",
  null,
  "The seller shall deliver within thirty days.",
] as const;
const WORDING_WORK = HISTORY_WINDOWS.map(({ validFrom, validTo }, index) => ({
  id: createSafeId<"legislationDocument">(),
  validFrom,
  validTo,
  wording: WORDING_WORK_TEXTS[index] ?? null,
}));

/**
 * Every pattern of which of a Work's four consecutive versions carry the
 * provision (bit i = the i-th oldest version), so a page boundary can fall
 * anywhere relative to the versions that predate or repeal it.
 */
const HISTORY_PATTERNS = Array.from(
  { length: 2 ** HISTORY_WINDOWS.length },
  (_, mask) => ({
    mask,
    eli: `CZ/2001/${String(mask + 1)}`,
    versions: HISTORY_WINDOWS.map(({ validFrom, validTo }, index) => ({
      validFrom,
      validTo,
      id: createSafeId<"legislationDocument">(),
      carries: Math.floor(mask / 2 ** index) % 2 === 1,
    })),
  }),
);

beforeAll(
  async () => {
    client = await createTestPglite();
    const db = drizzle({ client });
    await db.execute(sql.raw("SET TIME ZONE 'UTC'"));

    await db.insert(legislationSources).values([
      {
        id: openSourceId,
        adapterKey: "statutes-open",
        name: "Open statutes source",
      },
      {
        id: closedSourceId,
        adapterKey: "statutes-closed",
        name: "Withheld statutes source",
        descriptor: {
          license: "restricted",
          attribution: null,
          allowsRedistribution: false,
          allowsDerivedAi: false,
        },
      },
    ]);
    await db.insert(legislationDocuments).values([
      ...unpublishedStatutes.map(({ id, country, eli }) =>
        seedDocument({
          id,
          country,
          eli,
          sourceId: openSourceId,
          title: "Unpublished jurisdiction statute",
          documentAst: statuteAst("Withheld country wording"),
          versionValidFrom: "2020-01-01",
          versionValidTo: null,
        }),
      ),
      seedDocument({
        id: civilCodeSuperseded,
        sourceId: openSourceId,
        eli: "CZ/2012/89",
        title: "Civil Code",
        documentAst: statuteAst("The seller shall deliver within thirty days."),
        versionValidFrom: "2014-01-01",
        versionValidTo: "2019-12-31",
      }),
      // Also in force today: its window opened earlier and never closed, so
      // only the later `version_valid_from` separates it from the current one.
      seedDocument({
        id: civilCodeOpenOlder,
        sourceId: openSourceId,
        eli: "CZ/2012/89",
        title: "Civil Code",
        // Same provision text as its predecessor: a reader has to be able to
        // tell "another consolidation" from "another wording".
        documentAst: statuteAst("The seller shall deliver within thirty days."),
        versionValidFrom: "2016-01-01",
        versionValidTo: null,
      }),
      seedDocument({
        id: civilCodeCurrent,
        sourceId: openSourceId,
        eli: "CZ/2012/89",
        title: "Civil Code",
        metadata: { publisherNote: "not for public display" },
        fulltext: "The duplicate plain-text consolidation.",
        documentAst: statuteAst(
          "The seller shall deliver within fourteen days.",
        ),
        versionValidFrom: "2020-01-01",
        versionValidTo: null,
      }),
      // Same work key except the language, so the list has a second language
      // to narrow to.
      seedDocument({
        id: civilCodeEnglish,
        sourceId: openSourceId,
        eli: "CZ/2012/89",
        title: "Civil Code (English)",
        language: "en",
        fulltext: "The English plain-text consolidation.",
        versionValidFrom: "2020-01-01",
        versionValidTo: null,
      }),
      // Recast as another kind of act from a date still to come: the listing
      // does not show that wording yet, so no facet may offer its kind.
      seedDocument({
        id: civilCodeFuture,
        documentType: "regulation",
        sourceId: openSourceId,
        eli: "CZ/2012/89",
        title: "Civil Code",
        // The provision is repealed in this consolidation, so its anchor is
        // simply not there.
        documentAst: statuteAst(null),
        versionValidFrom: "2999-01-01",
        versionValidTo: null,
      }),
      seedDocument({
        id: labourCode,
        documentType: "code",
        sourceId: openSourceId,
        eli: "CZ/2006/262",
        title: "Labour Code",
        versionValidFrom: "2007-01-01",
        versionValidTo: null,
      }),
      seedDocument({
        id: longTitleAct,
        sourceId: openSourceId,
        eli: "CZ/1994/85",
        title: longOfficialTitle,
        versionValidFrom: "1994-06-01",
        versionValidTo: null,
      }),
      seedDocument({
        id: registerAct,
        sourceId: openSourceId,
        eli: "CZ/2013/304",
        title: "Public Registers Act",
        versionValidFrom: null,
        versionValidTo: null,
      }),
      // The window closes today and no successor opens: half-open validity
      // makes it historical from today, not tomorrow.
      seedDocument({
        id: sunsetAct,
        sourceId: openSourceId,
        eli: "CZ/1998/222",
        title: "Sunset Act",
        versionValidFrom: "2000-01-01",
        versionValidTo: today,
      }),
      seedDocument({
        id: withheldAct,
        sourceId: closedSourceId,
        eli: "CZ/1999/111",
        title: "Withheld Act",
        versionValidFrom: "2000-01-01",
        versionValidTo: null,
      }),
      // A code and the act amending it, titled the way the publisher titles
      // them: the amendment's title contains the code's name, the code's own
      // name starts with it. Its number shares a suffix with 89/2012.
      seedDocument({
        id: czechCivilCode,
        sourceId: openSourceId,
        eli: "CZ/2012/1089",
        title: "1089/2012 Sb., občanský zákoník",
        versionValidFrom: "2014-01-01",
        versionValidTo: null,
      }),
      seedDocument({
        id: czechCivilCodeAmendment,
        sourceId: openSourceId,
        eli: "CZ/2016/460",
        title:
          "460/2016 Sb., kterým se mění zákon č. 1089/2012 Sb., občanský zákoník",
        versionValidFrom: "2017-02-28",
        versionValidTo: null,
      }),
      // A publisher-shaped ELI, so the collection segment is there to match.
      seedDocument({
        id: corporationsAct,
        sourceId: openSourceId,
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/90",
        title:
          "90/2012 Sb., o obchodních společnostech a družstvech (zákon o obchodních korporacích)",
        versionValidFrom: "2021-01-01",
        versionValidTo: null,
      }),
    ]);

    const repairCitationCounts = createStatuteCitationCountRepair(db);
    let repair = await repairCitationCounts();
    if (repair.status === "advanced") {
      repair = await repairCitationCounts();
    }
    expect(repair).toEqual({ status: "ready", decisions: 0 });

    ownerDb = async (read) =>
      await db.transaction(
        async (tx) =>
          // SAFETY: the PGlite transaction has the statement surface under
          // test; only its driver-specific execute result differs nominally.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded owner transaction stands in for LegislationReadTransaction
          await read(tx as unknown as LegislationReadTransaction),
      );

    const readDb =
      (targetDb: typeof db): LegislationReadDb =>
      async (read) =>
        await withPublicLawReaderRole(
          targetDb,
          async (tx) =>
            // SAFETY: this PGlite transaction executes under the production
            // public-law role and exposes the same read surface to the callback.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded role transaction stands in for LegislationReadTransaction
            await read(tx as unknown as LegislationReadTransaction),
        );
    legislationDb = Object.assign(readDb(db), legislationPublicReadDb);

    // The shelf owns a separate fixture so both suites exercise an admitted
    // country without changing the listing's cursor ordering.
    shelfClient = await createTestPglite();
    const shelfOwner = drizzle({ client: shelfClient });
    await shelfOwner.execute(sql.raw("SET TIME ZONE 'UTC'"));
    await shelfOwner.insert(legislationSources).values([
      { id: openSourceId, adapterKey: "shelf-open", name: "Open shelf" },
      {
        id: closedSourceId,
        adapterKey: "shelf-closed",
        name: "Closed shelf",
        descriptor: {
          license: "restricted",
          attribution: null,
          allowsRedistribution: false,
          allowsDerivedAi: false,
        },
      },
    ]);
    await shelfOwner.insert(legislationDocuments).values([
      seedDocument({
        id: shelfFreshSuperseded,
        sourceId: openSourceId,
        eli: "CZ/2026/300",
        title: "Fresh Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: "2020-01-01",
        versionValidTo: daysFromToday(-5),
      }),
      seedDocument({
        id: shelfFresh,
        sourceId: openSourceId,
        eli: "CZ/2026/300",
        title: "Fresh Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: daysFromToday(-5),
        versionValidTo: null,
      }),
      seedDocument({
        id: shelfEdgeRecent,
        sourceId: openSourceId,
        eli: "CZ/2026/302",
        title: "Edge Recent Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: daysFromToday(-LEGISLATION_SHELF_WINDOW_DAYS),
        versionValidTo: null,
      }),
      seedDocument({
        id: shelfStale,
        sourceId: openSourceId,
        eli: "CZ/2026/303",
        title: "Stale Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: daysFromToday(-LEGISLATION_SHELF_WINDOW_DAYS - 1),
        versionValidTo: null,
      }),
      seedDocument({
        id: shelfUpcomingCurrent,
        sourceId: openSourceId,
        eli: "CZ/2026/301",
        title: "Upcoming Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: "2020-01-01",
        versionValidTo: daysFromToday(10),
      }),
      seedDocument({
        id: shelfUpcomingNext,
        sourceId: openSourceId,
        eli: "CZ/2026/301",
        title: "Upcoming Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: daysFromToday(10),
        versionValidTo: daysFromToday(20),
      }),
      // A later window of the same work: not the next one, so not shown.
      seedDocument({
        id: shelfUpcomingLater,
        sourceId: openSourceId,
        eli: "CZ/2026/301",
        title: "Upcoming Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: daysFromToday(20),
        versionValidTo: null,
      }),
      seedDocument({
        id: shelfEdgeFuture,
        sourceId: openSourceId,
        eli: "CZ/2026/304",
        title: "Edge Future Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: daysFromToday(LEGISLATION_SHELF_WINDOW_DAYS),
        versionValidTo: null,
      }),
      seedDocument({
        id: shelfFarFuture,
        sourceId: openSourceId,
        eli: "CZ/2026/305",
        title: "Far Future Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: daysFromToday(LEGISLATION_SHELF_WINDOW_DAYS + 1),
        versionValidTo: null,
      }),
      seedDocument({
        id: shelfWithheldFuture,
        sourceId: closedSourceId,
        eli: "CZ/2026/306",
        title: "Withheld Future Act",
        country: "CZE",
        language: "cs",
        versionValidFrom: daysFromToday(3),
        versionValidTo: null,
      }),
    ]);
    shelfDb = readDb(shelfOwner);

    // One Work per pattern of which versions carry the provision, in a
    // fixture of its own so the extra Works stay out of the listing suites.
    historyClient = await createTestPglite();
    const historyOwner = drizzle({ client: historyClient });
    await historyOwner.execute(sql.raw("SET TIME ZONE 'UTC'"));
    await historyOwner
      .insert(legislationSources)
      .values({ id: openSourceId, adapterKey: "history-open", name: "Open" });
    await historyOwner.insert(legislationDocuments).values(
      HISTORY_PATTERNS.flatMap(({ eli, versions }) =>
        versions.map(({ id, carries, validFrom, validTo }) =>
          seedDocument({
            id,
            sourceId: openSourceId,
            eli,
            title: `History walk ${eli}`,
            documentAst: statuteAst(carries ? `Wording of ${id}` : null),
            versionValidFrom: validFrom,
            versionValidTo: validTo,
          }),
        ),
      ),
    );
    await historyOwner.insert(legislationDocuments).values(
      WORDING_WORK.map(({ id, validFrom, validTo, wording }) =>
        seedDocument({
          id,
          sourceId: openSourceId,
          eli: WORDING_WORK_ELI,
          title: `History walk ${WORDING_WORK_ELI}`,
          // A source without a parser stores no structure at all.
          documentAst: wording === null ? EMPTY_AST : statuteAst(wording),
          versionValidFrom: validFrom,
          versionValidTo: validTo,
        }),
      ),
    );
    historyDb = readDb(historyOwner);
  },
  { timeout: propertyTestTimeout(30_000) },
);

afterAll(async () => {
  if (historyClient !== undefined) {
    await historyClient.close();
  }
  if (shelfClient !== undefined) {
    await shelfClient.close();
  }
  if (client !== undefined) {
    await client.close();
  }
});

describe("legislation shelf", () => {
  test("recently in force lists current consolidations opened within the window, newest first", async () => {
    const shelf = await readLegislationShelf({
      legislationDb: shelfDb,
      country: "CZE",
    });
    // The superseded window of the fresh act and the stale act are out; the
    // window's own edge is in.
    expect(shelf.recentlyInForce.map((item) => item.id)).toEqual([
      shelfFresh,
      shelfEdgeRecent,
    ]);
  });

  test("entering into force lists each work's next window only, soonest first, within the window", async () => {
    const shelf = await readLegislationShelf({
      legislationDb: shelfDb,
      country: "CZE",
    });
    expect(shelf.enteringIntoForce.map((item) => item.id)).toEqual([
      shelfUpcomingNext,
      shelfEdgeFuture,
    ]);
    const ids = new Set(shelf.enteringIntoForce.map((item) => item.id));
    expect(ids.has(shelfUpcomingLater)).toBe(false);
    expect(ids.has(shelfFarFuture)).toBe(false);
    expect(ids.has(shelfWithheldFuture)).toBe(false);
    expect(ids.has(shelfUpcomingCurrent)).toBe(false);
  });

  test("the shelf is bounded and column-restricted for the public reader", async () => {
    const shelf = await readLegislationShelf({
      legislationDb: shelfDb,
      country: "CZE",
    });
    expect(shelf.recentlyInForce.length).toBeLessThanOrEqual(
      LIMITS.legislationShelfPerList,
    );
    expect(Object.keys(shelf.recentlyInForce[0] ?? {}).toSorted()).toEqual([
      "country",
      "documentType",
      "eli",
      "id",
      "language",
      "slug",
      "status",
      "title",
      "versionValidFrom",
    ]);
  });

  test("the handler rejects a malformed jurisdiction before reading anything", async () => {
    const rejected = await readLegislationShelfHandler(
      { country: "s-k" },
      shelfDb,
    );
    expect("recentlyInForce" in rejected).toBe(false);
  });

  test("a shelf that could not be read says so beside its empty lists", async () => {
    // The source policy answers, so the read that fails is the shelf's own.
    const policy = spyOn(
      sourcePolicy,
      "readNonRedistributableLegislationSourceIds",
    ).mockResolvedValue(Result.ok([closedSourceId]));
    try {
      const readShelf = mock(
        async () => await Promise.reject(new TypeError("shelf store is down")),
      );
      const unread = await readLegislationShelfHandler(
        { country: "CZE" },
        readShelf,
      );
      expect(readShelf).toHaveBeenCalledTimes(1);
      // The route answers through this schema, which drops a field it lacks.
      expect(v.parse(legislationShelfSuccessResponseSchema, unread)).toEqual({
        country: "CZE",
        recentlyInForce: [],
        enteringIntoForce: [],
        unavailableReason: "read_failed",
      });
    } finally {
      policy.mockRestore();
    }
  });

  test("the shelf reads the jurisdiction in its corpus form", async () => {
    const shelf = await readLegislationShelf({
      legislationDb: shelfDb,
      country: "CZE",
    });
    expect(shelf.country).toBe("CZE");
    expect(shelf.recentlyInForce.every((item) => item.country === "CZE")).toBe(
      true,
    );
  });

  test("a jurisdiction without legislation has an empty shelf, not an error", async () => {
    const shelf = await readLegislationShelf({
      legislationDb: shelfDb,
      country: "POL",
    });
    expect(shelf).toEqual({
      country: "POL",
      recentlyInForce: [],
      enteringIntoForce: [],
    });
  });
});

type StatutePage = {
  items: {
    amendmentCount: number;
    citedBy: StatuteCitedBy;
    firstVersionValidFrom: string | null;
    id: string;
    lastAmendedOn: string | null;
    title: string;
    validity: string;
    versionValidFrom: string | null;
  }[];
  nextCursor: string | null;
};

const expectPage = (result: unknown): StatutePage => {
  if (typeof result !== "object" || result === null || !("items" in result)) {
    throw new Error(`expected a page, got ${JSON.stringify(result)}`);
  }

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by the guard above
  return result as StatutePage;
};

type ProvisionHistoryPage = Extract<
  Awaited<ReturnType<typeof readProvisionHistoryHandler>>,
  { items: unknown[] }
>;

const foundText = (item: ProvisionHistoryPage["items"][number]) =>
  item.status === "found" ? item.text : null;

/** What each item of a walk says about its wording, page after page. */
const walkWordingChanges = async ({
  anchor,
  documentId,
  limit,
  db,
}: {
  anchor: string;
  documentId: SafeId<"legislationDocument">;
  limit: number;
  db: LegislationReadDb;
}) => {
  const seen: [string, string][] = [];
  let cursor: string | null = null;
  let requests = 0;
  do {
    requests += 1;
    const page: ProvisionHistoryPage = expectHistoryPage(
      // db-await-in-loop: a cursor walk, each page names the next
      await readProvisionHistoryHandler({
        documentId,
        anchor,
        query: { limit, ...(cursor === null ? {} : { cursor }) },
        legislationDb: db,
        surface: "pages",
      }),
    );
    seen.push(
      ...page.items.map((item): [string, string] => [
        item.documentId,
        item.status === "found" ? item.wordingChange : item.status,
      ]),
    );
    cursor = page.nextCursor;
  } while (cursor !== null && requests <= 20);
  return { cursor, seen };
};

const expectHistoryPage = (result: unknown): ProvisionHistoryPage => {
  if (typeof result !== "object" || result === null || !("items" in result)) {
    throw new Error(`expected a page, got ${JSON.stringify(result)}`);
  }

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by the guard above
  return result as ProvisionHistoryPage;
};

const expectDocumentId = (result: unknown): string => {
  if (typeof result !== "object" || result === null || !("id" in result)) {
    throw new Error(`expected a document, got ${JSON.stringify(result)}`);
  }

  return String(result.id);
};

const readEliAsOf = async (
  eli: string,
  asOf: string | undefined,
  language?: string,
) =>
  await readStatuteByEliHandler(
    {
      eli,
      ...(asOf === undefined ? {} : { asOf }),
      ...(language === undefined ? {} : { language }),
    },
    legislationDb,
  );

const readAsOf = async (asOf: string | undefined, language?: string) =>
  await readEliAsOf("CZ/2012/89", asOf, language);

const yesterday = daysFromToday(-1);

describe("public statute list", () => {
  test("returns the version in force, not the superseded or future one", async () => {
    const page = expectPage(
      await listStatutesHandler({ country: "CZE" }, legislationDb),
    );
    const ids = page.items.map((item) => item.id);

    expect(ids).toContain(civilCodeCurrent);
    expect(ids).not.toContain(civilCodeOpenOlder);
    expect(ids).not.toContain(civilCodeSuperseded);
    expect(ids).not.toContain(civilCodeFuture);
  });

  test("returns one row per work, newest consolidation first", async () => {
    const page = expectPage(
      await listStatutesHandler({ country: "CZE" }, legislationDb),
    );

    expect(longOfficialTitle.length).toBeGreaterThan(1024);
    expect(page.items.map((item) => item.id)).toEqual(recencyOrder);
    expect(page.items.map((item) => item.citedBy)).toEqual(
      page.items.map(() => ({
        status: "counted",
        count: 0,
        tracking: "partly_tracked",
      })),
    );
    expect(
      page.items.every(
        (item) =>
          !Object.hasOwn(item, "titleSortKey") &&
          !Object.hasOwn(item, "validFromKey") &&
          !Object.hasOwn(item, "rank"),
      ),
    ).toBe(true);
  });

  test("lists a work whose last window closes today as ended", async () => {
    const page = expectPage(
      await listStatutesHandler({ country: "CZE" }, legislationDb),
    );

    expect(page.items.find((item) => item.id === sunsetAct)?.validity).toBe(
      "ended",
    );
    expect(
      page.items
        .filter((item) => item.id !== sunsetAct)
        .every((item) => item.validity === "in-force"),
    ).toBe(true);
  });

  test("narrows to works in force or to works that ended", async () => {
    const inForce = expectPage(
      await listStatutesHandler(
        { country: "CZE", validity: "in-force" },
        legislationDb,
      ),
    );
    const ended = expectPage(
      await listStatutesHandler(
        { country: "CZE", validity: "ended" },
        legislationDb,
      ),
    );

    expect(inForce.items.map((item) => item.id)).toEqual(
      recencyOrder.filter((id) => id !== sunsetAct),
    );
    expect(ended.items.map((item) => item.id)).toEqual([sunsetAct]);
  });

  test("dates the first wording and counts the wordings that replaced it up to today", async () => {
    const page = expectPage(
      await listStatutesHandler({ country: "CZE" }, legislationDb),
    );
    const byId = new Map(page.items.map((item) => [item.id, item]));

    // Three windows opened by today; the one opening in 2999 is not counted.
    expect(byId.get(civilCodeCurrent)).toMatchObject({
      amendmentCount: 2,
      firstVersionValidFrom: "2014-01-01",
      lastAmendedOn: "2020-01-01",
      versionValidFrom: "2020-01-01",
    });
    // Each language is its own Work: the English text has one wording.
    expect(byId.get(civilCodeEnglish)).toMatchObject({
      amendmentCount: 0,
      firstVersionValidFrom: "2020-01-01",
      lastAmendedOn: null,
    });
    expect(byId.get(registerAct)).toMatchObject({
      amendmentCount: 0,
      firstVersionValidFrom: null,
      lastAmendedOn: null,
    });
  });

  test("counts wordings up to the requested date", async () => {
    const page = expectPage(
      await listStatutesHandler(
        { asOf: "2017-06-01", country: "CZE", number: "89/2012" },
        legislationDb,
      ),
    );

    expect(page.items).toMatchObject([
      {
        amendmentCount: 1,
        id: civilCodeOpenOlder,
        lastAmendedOn: "2016-01-01",
      },
    ]);
  });

  test("narrows to one kind of act", async () => {
    const page = expectPage(
      await listStatutesHandler(
        { country: "CZE", documentType: "code" },
        legislationDb,
      ),
    );

    expect(page.items.map((item) => item.id)).toEqual([labourCode]);
  });

  test("returns a historical work when the requested date covers it", async () => {
    const page = expectPage(
      await listStatutesHandler(
        { asOf: yesterday, country: "CZE", number: "222/1998" },
        legislationDb,
      ),
    );

    expect(page.items.map((item) => item.id)).toEqual([sunsetAct]);
  });

  test("narrows the page to one language", async () => {
    const inEnglish = expectPage(
      await listStatutesHandler(
        { country: "CZE", language: "en" },
        legislationDb,
      ),
    );
    const inCzech = expectPage(
      await listStatutesHandler(
        { country: "CZE", language: "cs" },
        legislationDb,
      ),
    );

    expect(inEnglish.items.map((item) => item.id)).toEqual([civilCodeEnglish]);
    expect(inCzech.items.map((item) => item.id)).not.toContain(
      civilCodeEnglish,
    );
  });

  test("omits sources not cleared for redistribution", async () => {
    const page = expectPage(
      await listStatutesHandler({ country: "CZE" }, legislationDb),
    );

    expect(page.items.map((item) => item.id)).not.toContain(withheldAct);
  });

  test("filters on title and ELI", async () => {
    const byTitle = expectPage(
      await listStatutesHandler(
        { country: "CZE", query: "labour" },
        legislationDb,
      ),
    );
    const byEli = expectPage(
      await listStatutesHandler(
        { country: "CZE", query: "CZ/2013" },
        legislationDb,
      ),
    );

    expect(byTitle.items.map((item) => item.id)).toEqual([labourCode]);
    expect(byEli.items.map((item) => item.id)).toEqual([registerAct]);
  });

  test("matches a title typed without diacritics or case", async () => {
    // The fixture differs from the query before folding, so the match below
    // is the fold's doing and not a coincidence of the seed.
    expect(normalizeUnicode("občanský zákoník", "NFC")).not.toBe(
      "OBCANSKY zakonik",
    );
    const page = expectPage(
      await listStatutesHandler(
        { country: "CZE", query: "OBCANSKY zakonik" },
        legislationDb,
      ),
    );

    expect(page.items.map((item) => item.id)).toEqual([
      czechCivilCode,
      czechCivilCodeAmendment,
    ]);
  });

  test("ranks the act named by the text above the acts amending it", async () => {
    const page = expectPage(
      await listStatutesHandler(
        { country: "CZE", query: "občanský zákoník" },
        legislationDb,
      ),
    );

    // Both titles contain the term; only the code's own name starts with it.
    expect(page.items.map((item) => item.id)).toEqual([
      czechCivilCode,
      czechCivilCodeAmendment,
    ]);
  });

  test("resolves an act by its number across the work's languages", async () => {
    const page = expectPage(
      await listStatutesHandler(
        { country: "CZE", number: "89/2012" },
        legislationDb,
      ),
    );

    // The tail is anchored: 1089/2012 shares a suffix and must stay out.
    expect(new Set(page.items.map((item) => item.id))).toEqual(
      new Set([civilCodeCurrent, civilCodeEnglish]),
    );
  });

  test("resolves an act by number within a named collection only", async () => {
    const inCollection = expectPage(
      await listStatutesHandler(
        { country: "CZE", collection: "sb", number: "90/2012" },
        legislationDb,
      ),
    );
    const elsewhere = expectPage(
      await listStatutesHandler(
        { country: "CZE", collection: "ul1", number: "90/2012" },
        legislationDb,
      ),
    );

    expect(inCollection.items.map((item) => item.id)).toEqual([
      corporationsAct,
    ]);
    expect(elsewhere.items).toEqual([]);
  });

  test("walks every work exactly once across recency cursor pages", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;

    for (let request = 0; request < 10; request += 1) {
      // Cursor pagination is sequential by construction: each request needs
      // the cursor the previous one returned.
      const page: StatutePage = expectPage(
        await listStatutesHandler(
          {
            country: "CZE",
            limit: 1,
            ...(cursor === null ? {} : { cursor }),
          },
          legislationDb,
        ),
      );

      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;

      if (cursor === null) {
        break;
      }
      expect(cursor.length).toBeLessThanOrEqual(PAGINATION_CURSOR_MAX_CHARS);
      const cursorParts = decodePaginationCursor(cursor);
      expect(cursorParts).toHaveLength(3);
      expect(cursorParts?.at(0)).toBe(LEGISLATION_LIST_CURSOR_KIND.recent);
      expect(cursorParts?.at(1)).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    }

    expect(cursor).toBeNull();
    expect(seen).toEqual(recencyOrder);
  });

  test("walks every search hit exactly once across search cursor pages", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;

    for (let request = 0; request < 10; request += 1) {
      const page: StatutePage = expectPage(
        await listStatutesHandler(
          {
            country: "CZE",
            limit: 1,
            query: "code",
            ...(cursor === null ? {} : { cursor }),
          },
          legislationDb,
        ),
      );

      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;

      if (cursor === null) {
        break;
      }
      const cursorParts = decodePaginationCursor(cursor);
      expect(cursorParts).toHaveLength(4);
      expect(cursorParts?.at(0)).toBe(LEGISLATION_LIST_CURSOR_KIND.search);
      const sortKey = cursorParts?.at(2);
      expect(typeof sortKey).toBe("string");
      if (typeof sortKey !== "string") {
        throw new TypeError("Expected a title sort key in the tagged cursor");
      }
      expect(sortKey.length).toBeLessThanOrEqual(
        LEGISLATION_TITLE_SORT_KEY_CHARS,
      );
    }

    expect(cursor).toBeNull();
    // Nothing is named "code", so every hit ranks alike and title order rules.
    expect(seen).toEqual([civilCodeCurrent, civilCodeEnglish, labourCode]);
  });

  test("rejects the retired title cursor protocol", async () => {
    const legacyCursor = encodePaginationCursor([
      "title-prefix-v1",
      "Labour Code",
      labourCode,
    ]);
    const result = await listStatutesHandler(
      { country: "CZE", cursor: legacyCursor, limit: 1 },
      legislationDb,
    );

    expect(result).not.toHaveProperty("items");
    expect(result).toMatchObject({
      code: 400,
      response: { message: "Invalid cursor" },
    });
  });

  test("rejects a cursor from the other ordering", async () => {
    const searchCursor = encodePaginationCursor([
      LEGISLATION_LIST_CURSOR_KIND.search,
      "1",
      "Labour Code",
      labourCode,
    ]);
    const result = await listStatutesHandler(
      { country: "CZE", cursor: searchCursor, limit: 1 },
      legislationDb,
    );

    expect(result).not.toHaveProperty("items");
    expect(result).toMatchObject({
      code: 400,
      response: { message: "Invalid cursor" },
    });
  });

  test("rejects a cursor outside either protocol", async () => {
    // A date that is well-formed but not a calendar day would otherwise
    // reach the `::date` cast and surface as a server error.
    const forgedDate = encodePaginationCursor([
      LEGISLATION_LIST_CURSOR_KIND.recent,
      "2026-99-99",
      labourCode,
    ]);
    for (const cursor of ["not-a-cursor", forgedDate]) {
      const result = await listStatutesHandler(
        { country: "CZE", cursor },
        legislationDb,
      );

      expect(result).not.toHaveProperty("items");
      expect(result).toMatchObject({
        code: 400,
        response: { message: "Invalid cursor" },
      });
    }
  });

  test("the title fold agrees with the client-side fold", async () => {
    const latinText = fc.string({
      unit: fc.constantFrom(
        ..."aábcčdďeéěfghiíjklľĺmnňoóôöőpqrřsštťuúůüűvwxyýzžAÁČĎÉĚÍŇÓŘŠŤÚŮÝŽłŁßøØæÆ 0123456789/.,()-".split(
          "",
        ),
      ),
      maxLength: 40,
    });
    await assertProperty(
      "the title fold agrees with the client-side fold",
      fc.property(latinText, async (text) => {
        const folded = await legislationDb(async (tx) => {
          const [row] = await tx
            .select({ folded: sql<string>`legislation_title_fold(${text})` })
            .from(legislationSources)
            .limit(1);
          return row?.folded;
        });

        expect(folded).toBe(foldToAscii(text).toLowerCase());
      }),
      { numRuns: 40 },
    );
  });
});

describe("statute facets", () => {
  test("counts each published work once per kind of act, most common first", async () => {
    const facets = await readLegislationFacets(legislationDb, "CZE");

    // The civil code's two languages are two Works; the withheld source's act
    // and the superseded windows add nothing.
    expect(facets).toEqual({
      documentType: [
        { value: "act", count: 8 },
        { value: "code", count: 1 },
      ],
    });
  });

  test("the refreshed snapshot answers exactly what the live aggregate answers", async () => {
    if (client === undefined) {
      throw new Error("the fixture database is not open");
    }
    const owner = drizzle({ client });
    const live = await readLegislationFacets(legislationDb, "CZE");
    try {
      // SAFETY: the PGlite handle implements the root select and transaction
      // surface the scheduled refresh uses.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded test database stands in for the root pool
      const refreshDb = owner as unknown as Parameters<
        typeof refreshLegislationFacetCounts
      >[0];
      const { buckets } = await refreshLegislationFacetCounts(refreshDb);
      expect(buckets).toBeGreaterThan(0);

      // The owner counts the withheld source too; the public read drops it.
      const stored = await owner
        .select({ sourceId: legislationFacetCounts.sourceId })
        .from(legislationFacetCounts);
      expect(stored.map(({ sourceId }) => sourceId)).toContain(closedSourceId);

      expect(await readLegislationFacets(legislationDb, "CZE")).toEqual(live);
      // A refresh replaces the snapshot rather than adding to it.
      expect(await refreshLegislationFacetCounts(refreshDb)).toEqual({
        buckets,
        overflowing: [],
      });
      expect(await readLegislationFacets(legislationDb, "CZE")).toEqual(live);

      // Policy is read live: revoking the open source empties the answer at
      // once, before any refresh runs.
      await owner
        .update(legislationSources)
        .set({
          descriptor: {
            license: "restricted",
            attribution: "Publisher",
            allowsRedistribution: false,
            allowsDerivedAi: false,
          },
        })
        .where(eq(legislationSources.id, openSourceId));
      expect(await readLegislationFacets(legislationDb, "CZE")).toEqual({
        documentType: [],
      });

      // Every stored bucket is now invisible to the reader, and that is still
      // a refreshed snapshot, not a fresh install: the live aggregation must
      // not run. A publishable act added after the refresh is what the live
      // count would report and the snapshot cannot, so its absence proves it.
      await owner.insert(legislationSources).values({
        id: lateSourceId,
        adapterKey: "statutes-late",
        name: "Source added after the refresh",
      });
      await owner.insert(legislationDocuments).values(
        seedDocument({
          id: lateAct,
          documentType: "decree",
          sourceId: lateSourceId,
          eli: "CZ/2026/901",
          title: "Act Added After The Refresh",
          versionValidFrom: "2001-01-01",
          versionValidTo: null,
        }),
      );
      expect(
        (
          await ownerDb(
            async (tx) => await buildLegislationFacetsQuery(tx, "CZE"),
          )
        ).map(({ value }) => value),
      ).toContain("decree");
      expect(await readLegislationFacets(legislationDb, "CZE")).toEqual({
        documentType: [],
      });
    } finally {
      await owner
        .delete(legislationDocuments)
        .where(eq(legislationDocuments.id, lateAct));
      await owner
        .delete(legislationSources)
        .where(eq(legislationSources.id, lateSourceId));
      await owner
        .update(legislationSources)
        .set({ descriptor: null })
        .where(eq(legislationSources.id, openSourceId));
      await owner.delete(legislationFacetCounts).where(sql`true`);
      await owner.delete(legislationFacetRefreshes).where(sql`true`);
    }
    // With no refresh on record the live aggregation answers again.
    expect(await readLegislationFacets(legislationDb, "CZE")).toEqual(live);
  });

  test("an aged snapshot is still served and reported stale", async () => {
    if (client === undefined) {
      throw new Error("the fixture database is not open");
    }
    const owner = drizzle({ client });
    // SAFETY: the PGlite handle implements the transaction surface the
    // scheduled refresh uses.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded test database stands in for the root pool
    const refreshDb = owner as unknown as Parameters<
      typeof refreshLegislationFacetCounts
    >[0];
    const logs = installRecordingLogger();
    try {
      await refreshLegislationFacetCounts(refreshDb);
      const [marker] = await owner
        .select({ refreshedAt: legislationFacetRefreshes.refreshedAt })
        .from(legislationFacetRefreshes);
      const refreshedAt =
        marker?.refreshedAt ?? panic("the refresh wrote no marker");
      const fresh = await readLegislationFacets(
        legislationDb,
        "CZE",
        refreshedAt,
      );
      expect(
        logs
          .at("WARN")
          .filter(
            ({ message }) => message === "legislation.facets.snapshot_stale",
          ),
      ).toEqual([]);

      // One millisecond past the stale window: served unchanged, and said so.
      const aged = new Date(
        refreshedAt.getTime() + LEGISLATION_FACET_STALE_AFTER_MS + 1,
      );
      expect(await readLegislationFacets(legislationDb, "CZE", aged)).toEqual(
        fresh,
      );
      expect(
        logs
          .at("WARN")
          .filter(
            ({ message }) => message === "legislation.facets.snapshot_stale",
          ),
      ).toMatchObject([
        {
          attributes: {
            country: "CZE",
            "snapshot.ageMs": LEGISLATION_FACET_STALE_AFTER_MS + 1,
          },
        },
      ]);
    } finally {
      logs.restore();
      await owner.delete(legislationFacetCounts).where(sql`true`);
      await owner.delete(legislationFacetRefreshes).where(sql`true`);
    }
  });

  test("a jurisdiction past the bucket cap is reported once, by the refresh", async () => {
    if (client === undefined) {
      throw new Error("the fixture database is not open");
    }
    const owner = drizzle({ client });
    // SAFETY: the PGlite handle implements the transaction surface the
    // scheduled refresh uses.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded test database stands in for the root pool
    const refreshDb = owner as unknown as Parameters<
      typeof refreshLegislationFacetCounts
    >[0];
    const logs = installRecordingLogger();
    try {
      // The fixture holds two kinds of act in CZE; a cap of one overflows it.
      const outcome = await refreshLegislationFacetCounts(refreshDb, {
        bucketCap: 1,
      });
      expect(outcome.overflowing).toEqual(["CZE"]);
      expect(
        logs
          .at("WARN")
          .filter(
            ({ message }) => message === "legislation.facets.bucket_overflow",
          ),
      ).toMatchObject([{ attributes: { country: "CZE", kinds: 2, cap: 1 } }]);

      // The read reports nothing and stays bounded: it serves the most common
      // kinds up to the response's own cap.
      const before = logs.records.length;
      const facets = await readLegislationFacets(legislationDb, "CZE");
      expect(facets.documentType.map(({ value }) => value)).toEqual([
        "act",
        "code",
      ]);
      expect(logs.records.slice(before)).toEqual([]);
    } finally {
      logs.restore();
      await owner.delete(legislationFacetCounts).where(sql`true`);
      await owner.delete(legislationFacetRefreshes).where(sql`true`);
    }
  });

  test("before any refresh the live aggregation is cached, not rerun per request", async () => {
    let reads = 0;
    const countingDb: LegislationReadDb = async (read) => {
      reads += 1;
      return await legislationDb(read);
    };
    const first = await readLegislationFacets(countingDb, "CZE");
    const afterFirst = reads;
    expect(await readLegislationFacets(countingDb, "CZE")).toEqual(first);
    // The second request reads only the refresh marker and the source policy.
    expect(reads - afterFirst).toBe(1);
  });

  test("each kind of act offered lists exactly as many works as it counts", async () => {
    const facets = await readLegislationFacets(legislationDb, "CZE");
    const listed = expectPage(
      await listStatutesHandler(
        { country: "CZE", limit: LIMITS.legislationListPageSizeMax },
        legislationDb,
      ),
    );

    for (const bucket of facets.documentType) {
      const narrowed = expectPage(
        await listStatutesHandler(
          {
            country: "CZE",
            documentType: bucket.value,
            limit: LIMITS.legislationListPageSizeMax,
          },
          legislationDb,
        ),
      );
      expect(narrowed.items).toHaveLength(bucket.count);
    }
    expect(
      facets.documentType.reduce((total, bucket) => total + bucket.count, 0),
    ).toBe(listed.items.length);
  });

  test("the handler rejects a malformed jurisdiction before reading anything", async () => {
    const rejected = await readLegislationFacetsHandler(
      { country: "s-k" },
      legislationDb,
    );

    expect("documentType" in rejected).toBe(false);
  });
});

describe("public statute versions", () => {
  test("lists every version of the work, newest window first", async () => {
    const page = expectPage(
      await listStatuteVersionsHandler({
        documentId: civilCodeCurrent,
        query: {},
        legislationDb,
        surface: "pages",
      }),
    );

    expect(page.items.map((item) => item.id)).toEqual([
      civilCodeFuture,
      civilCodeCurrent,
      civilCodeOpenOlder,
      civilCodeSuperseded,
    ]);
  });

  test("marks the version in force as the default, not the newer future one", async () => {
    const page = await listStatuteVersionsHandler({
      documentId: civilCodeFuture,
      query: {},
      legislationDb,
      surface: "pages",
    });
    if (!("items" in page)) {
      throw new Error(`expected a page, got ${JSON.stringify(page)}`);
    }

    // The default is what a bare statute address opens; a published future
    // consolidation is the newest window but does not apply yet.
    expect(
      page.items.filter((item) => item.isDefault).map((item) => item.id),
    ).toEqual([civilCodeCurrent]);
  });

  test("walks every version exactly once across cursor pages", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;

    for (let request = 0; request < 6; request += 1) {
      const page: StatutePage = expectPage(
        await listStatuteVersionsHandler({
          documentId: civilCodeSuperseded,
          query: { limit: 1, ...(cursor === null ? {} : { cursor }) },
          legislationDb,
          surface: "pages",
        }),
      );

      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;

      if (cursor === null) {
        break;
      }
    }

    expect(cursor).toBeNull();
    expect(seen).toEqual([
      civilCodeFuture,
      civilCodeCurrent,
      civilCodeOpenOlder,
      civilCodeSuperseded,
    ]);
  });

  test("reads as not found for a source not cleared for redistribution", async () => {
    const result = await listStatuteVersionsHandler({
      documentId: withheldAct,
      query: {},
      legislationDb,
      surface: "pages",
    });

    expect(result).not.toHaveProperty("items");
    expect(result).toMatchObject({
      code: 404,
      response: { message: "Legislation document not found" },
    });
  });
});

const readStoredColumns = async (id: SafeId<"legislationDocument">) =>
  await ownerDb(
    async (tx) =>
      await tx
        .select({
          metadata: legislationDocuments.metadata,
          fulltext: legislationDocuments.fulltext,
        })
        .from(legislationDocuments)
        .where(eq(legislationDocuments.id, id)),
  );

describe("public statute read", () => {
  test("keeps the stored publisher metadata off the public response", async () => {
    const publicRead = await readPublicLegislationHandler(
      civilCodeCurrent,
      legislationDb,
      "pages",
    );

    // The fixture must actually carry metadata, or the omission proves nothing.
    expect(await readStoredColumns(civilCodeCurrent)).toMatchObject([
      { metadata: { publisherNote: "not for public display" } },
    ]);
    expect(publicRead).not.toHaveProperty("metadata");
    expect(publicRead).toHaveProperty("title", "Civil Code");
    expect(publicRead).toHaveProperty("citedBy", {
      status: "counted",
      count: 0,
      tracking: "partly_tracked",
    });
  });

  test("returns full text only as the AST fallback", async () => {
    const structuredPublicRead = await readPublicLegislationHandler(
      civilCodeCurrent,
      legislationDb,
      "pages",
    );
    const plainPublicRead = await readPublicLegislationHandler(
      civilCodeEnglish,
      legislationDb,
      "pages",
    );

    // The structured version stores text too, so the null is the fallback.
    expect(await readStoredColumns(civilCodeCurrent)).toMatchObject([
      { fulltext: "The duplicate plain-text consolidation." },
    ]);
    expect(structuredPublicRead).toHaveProperty("fulltext", null);
    expect(plainPublicRead).toHaveProperty(
      "fulltext",
      "The English plain-text consolidation.",
    );
  });

  test("reads as not found for a source not cleared for redistribution", async () => {
    const result = await readPublicLegislationHandler(
      withheldAct,
      legislationDb,
      "pages",
    );

    expect(result).toMatchObject({
      code: 404,
      response: { message: "Legislation document not found" },
    });
  });
});

describe("point-in-time statute read", () => {
  test("returns the version whose window covers the date", async () => {
    expect(expectDocumentId(await readAsOf("2015-06-01"))).toBe(
      civilCodeSuperseded,
    );
  });

  test("counts the opening boundary as covered", async () => {
    expect(expectDocumentId(await readAsOf("2014-01-01"))).toBe(
      civilCodeSuperseded,
    );
  });

  test("counts the closing boundary as already elapsed", async () => {
    // Half-open validity: the closing date is the first day the version no
    // longer applies. The Sunset Act has no successor, so nothing else can
    // answer for it and the boundary alone decides.
    expect(expectDocumentId(await readEliAsOf("CZ/1998/222", yesterday))).toBe(
      sunsetAct,
    );
    expect(await readEliAsOf("CZ/1998/222", today)).toMatchObject({
      code: 404,
      response: {
        reason: "after_last_wording",
      },
    });
  });

  test("prefers the latest opening when several windows cover the date", async () => {
    // Both the 2016 and the 2020 consolidation are open-ended.
    expect(expectDocumentId(await readAsOf("2021-01-01"))).toBe(
      civilCodeCurrent,
    );
  });

  test("reads the text in force today without a date", async () => {
    expect(expectDocumentId(await readAsOf(undefined))).toBe(civilCodeCurrent);
  });

  test("reads as not found before the corpus covers the work", async () => {
    expect(await readAsOf("2013-01-01")).toMatchObject({
      code: 404,
      response: {
        reason: "before_first_wording",
      },
    });
  });

  test("narrows to one language", async () => {
    expect(expectDocumentId(await readAsOf("2021-01-01", "en"))).toBe(
      civilCodeEnglish,
    );
  });

  test("reads as not found for an unknown identifier", async () => {
    const result = await readStatuteByEliHandler(
      { eli: "CZ/1900/1" },
      legislationDb,
    );

    expect(result).toMatchObject({
      code: 404,
      response: { message: "Legislation document not found" },
    });
  });

  test("reads as not found for a source not cleared for redistribution", async () => {
    const result = await readStatuteByEliHandler(
      { eli: "CZ/1999/111" },
      legislationDb,
    );

    expect(result).toMatchObject({
      code: 404,
      response: { message: "Legislation document not found" },
    });
  });

  test("keeps the stored publisher metadata off the response", async () => {
    const result = await readAsOf("2021-01-01");

    expect(expectDocumentId(result)).toBe(civilCodeCurrent);
    expect(result).not.toHaveProperty("metadata");
  });
});

describe("batched point-in-time statute resolve", () => {
  const civilCode = "CZ/2012/89";

  test("answers each work at its own date, in request order, echoing the request", async () => {
    const works = [
      { country: "CZE", eli: civilCode, asOf: "2015-06-01" },
      { country: "CZE", eli: "CZ/2006/262", asOf: "2021-01-01" },
      { country: "CZE", eli: civilCode, asOf: "2021-01-01" },
      { country: "CZE", eli: "CZ/1900/1", asOf: "2021-01-01" },
    ];

    const { items } = await resolveStatutesHandler({ works }, legislationDb);

    expect(
      items.map(({ country, eli, asOf }) => ({ country, eli, asOf })),
    ).toEqual(works);
    expect(items.map((item) => item.statute?.id ?? null)).toEqual([
      civilCodeSuperseded,
      labourCode,
      civilCodeCurrent,
      null,
    ]);
    expect(items[0]?.statute).toMatchObject({
      eli: civilCode,
      country: "CZE",
      language: "cs",
      versionValidFrom: "2014-01-01",
      versionValidTo: "2019-12-31",
      windowDisposition: "effective",
      windowDispositionBasis: null,
    });
  });

  test("breaks ties the way the single point-in-time read does", async () => {
    // On 2021-01-01 three consolidations cover the date: the open-ended 2016
    // one, and the Czech and English 2020 ones. The latest opening wins, then
    // the language order, exactly as `by-eli` decides.
    const dates = ["2014-01-01", "2016-06-01", "2021-01-01", yesterday, today];
    const { items } = await resolveStatutesHandler(
      {
        works: dates.map((asOf) => ({ country: "CZE", eli: civilCode, asOf })),
      },
      legislationDb,
    );

    const single = await Promise.all(
      dates.map(async (asOf) => expectDocumentId(await readAsOf(asOf))),
    );
    expect(items.map((item): string | undefined => item.statute?.id)).toEqual(
      single,
    );
    expect(items[2]?.statute?.id).toBe(civilCodeCurrent);
  });

  test("answers null where no consolidation applies, without failing the batch", async () => {
    const { items } = await resolveStatutesHandler(
      {
        works: [
          // Before the corpus covers the work.
          { country: "CZE", eli: civilCode, asOf: "2013-01-01" },
          // A source not cleared for redistribution.
          { country: "CZE", eli: "CZ/1999/111", asOf: "2021-01-01" },
          // A jurisdiction this surface holds no law for.
          { country: "Freedonia", eli: civilCode, asOf: "2021-01-01" },
          // A jurisdiction not yet launched.
          { country: "AUT", eli: "AUT/2020/123", asOf: "2021-01-01" },
        ],
      },
      legislationDb,
    );

    expect(items.map((item) => item.statute?.id ?? null)).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect(items.at(3)).toMatchObject({
      unresolvedReason: "pending_public",
      availability: {
        status: "unavailable",
        country: "AUT",
        reason: "pending_public",
      },
    });
  });

  test("answers an act cited after it ended with its last consolidation", async () => {
    // A court keeps applying an ended act to the facts it governed; the
    // wording it read is the last one, on its closing day and long after.
    const { items } = await resolveStatutesHandler(
      {
        works: [yesterday, today, "2999-01-01"].map((asOf) => ({
          country: "CZE",
          eli: "CZ/1998/222",
          asOf,
        })),
      },
      legislationDb,
    );

    expect(items.map((item) => item.statute?.id ?? null)).toEqual([
      sunsetAct,
      sunsetAct,
      sunsetAct,
    ]);
  });

  test("leaves a date between two consolidations unanswered", async () => {
    // The corpus holds a Work's wording up to 2009 and again from 2012, but
    // not in between: a date in that stretch is uncovered, not the older
    // wording, while a date past the last consolidation still reads it.
    if (client === undefined) {
      throw new Error("the fixture database is not open");
    }
    const owner = drizzle({ client });
    const earlier = createSafeId<"legislationDocument">();
    const later = createSafeId<"legislationDocument">();
    const eli = "CZ/2001/77";
    await owner.insert(legislationDocuments).values([
      seedDocument({
        id: earlier,
        sourceId: openSourceId,
        eli,
        title: "Gapped Act",
        versionValidFrom: "2002-01-01",
        versionValidTo: "2010-01-01",
      }),
      seedDocument({
        id: later,
        sourceId: openSourceId,
        eli,
        title: "Gapped Act",
        versionValidFrom: "2012-01-01",
        versionValidTo: "2015-01-01",
      }),
    ]);

    try {
      const { items } = await resolveStatutesHandler(
        {
          works: ["2005-06-01", "2011-06-01", "2013-06-01", "2020-06-01"].map(
            (asOf) => ({ country: "CZE", eli, asOf }),
          ),
        },
        legislationDb,
      );

      expect(items.map((item) => item.statute?.id ?? null)).toEqual([
        earlier,
        null,
        later,
        later,
      ]);
    } finally {
      await owner
        .delete(legislationDocuments)
        .where(inArray(legislationDocuments.id, [earlier, later]));
    }
  });

  test("prefers the consolidation in force over an older one left open", async () => {
    const { items } = await resolveStatutesHandler(
      { works: [{ country: "CZE", eli: civilCode, asOf: "2016-06-01" }] },
      legislationDb,
    );

    const resolvedId: string | undefined = items[0]?.statute?.id;
    expect(resolvedId).toBe(expectDocumentId(await readAsOf("2016-06-01")));
  });

  test("matches the ELI exactly, not an act sharing its digits", async () => {
    // `CZ/2012/1089` ends in the digits of `CZ/2012/89`; `CZ/2012/8` is a
    // prefix of it. Neither may answer for the other.
    const { items } = await resolveStatutesHandler(
      {
        works: [
          { country: "CZE", eli: "CZ/2012/1089", asOf: "2021-01-01" },
          { country: "CZE", eli: "CZ/2012/8", asOf: "2021-01-01" },
        ],
      },
      legislationDb,
    );

    expect(items.map((item) => item.statute?.id ?? null)).toEqual([
      czechCivilCode,
      null,
    ]);
  });

  test("reads the country however the caller spelled it and echoes that spelling", async () => {
    const { items } = await resolveStatutesHandler(
      { works: [{ country: "cze", eli: "CZ/2006/262", asOf: "2021-01-01" }] },
      legislationDb,
    );

    expect(items).toEqual([
      expect.objectContaining({
        country: "cze",
        statute: expect.objectContaining({ id: labourCode, country: "CZE" }),
      }),
    ]);
  });

  // The route declares a read, so the test database refuses any write it makes.
  test("the public route answers the batch and only reads", async () => {
    await using server = serveForTest(
      createHttpApp({
        routes: routes({
          "/law/statutes/resolve": {
            POST: createResolveStatutes(legislationDb),
          },
        }),
        middleware: [errorBoundary],
      }),
    );
    const response = await server.fetch(
      new Request("http://localhost/law/statutes/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          works: [{ country: "CZE", eli: civilCode, asOf: "2021-01-01" }],
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      items: [{ statute: { id: civilCodeCurrent } }],
    });
  });

  test("an empty batch answers empty", async () => {
    expect(await resolveStatutesHandler({ works: [] }, legislationDb)).toEqual({
      items: [],
    });
  });
});

describe("statute work resolution", () => {
  test("resolves a work whose only window has already closed", async () => {
    // The Sunset Act's validity window closed today, so no consolidation of
    // it applies: a history read must still reach it.
    expect(
      await resolveStatuteWorkVersion(
        { eli: "CZ/1998/222" },
        legislationDb,
        "pages",
      ),
    ).toEqual({ type: "expression", asOf: null, id: sunsetAct });
    expect(
      await readStatuteByEliHandler({ eli: "CZ/1998/222" }, legislationDb),
    ).toMatchObject({ code: 404 });
  });

  test("resolves a work whose newest window has not opened yet", async () => {
    // Newest by validity sort, whatever the date: the future consolidation
    // wins over the one in force today.
    expect(
      await resolveStatuteWorkVersion(
        { eli: "CZ/2012/89", language: "cs" },
        legislationDb,
        "pages",
      ),
    ).toEqual({ type: "expression", asOf: null, id: civilCodeFuture });
  });

  test("reads as unknown for an ELI the corpus does not hold", async () => {
    expect(
      await resolveStatuteWorkVersion(
        { eli: "CZ/1900/1" },
        legislationDb,
        "pages",
      ),
    ).toMatchObject({ type: "unknown-work" });
  });

  test("reads as unknown for a source not cleared for redistribution", async () => {
    expect(
      await resolveStatuteWorkVersion(
        { eli: "CZ/1999/111" },
        legislationDb,
        "pages",
      ),
    ).toMatchObject({ type: "unknown-work" });
  });
});

describe("provision history", () => {
  test("returns the provision's own text per version, newest window first", async () => {
    const page = expectHistoryPage(
      await readProvisionHistoryHandler({
        documentId: civilCodeCurrent,
        anchor: DELIVERY_ANCHOR,
        query: {},
        legislationDb,
        surface: "pages",
      }),
    );

    expect(page.items.map((item) => item.documentId)).toEqual([
      civilCodeCurrent,
      civilCodeOpenOlder,
      civilCodeSuperseded,
    ]);
    // The neighbouring section is a sibling heading, so it ends the provision.
    expect(page.items.map(foundText)).toEqual([
      `${SECTION_SIGN} 2079\nThe seller shall deliver within fourteen days.`,
      `${SECTION_SIGN} 2079\nThe seller shall deliver within thirty days.`,
      `${SECTION_SIGN} 2079\nThe seller shall deliver within thirty days.`,
    ]);
  });

  test("drops the version in which the provision is repealed", async () => {
    const page = expectHistoryPage(
      await readProvisionHistoryHandler({
        documentId: civilCodeCurrent,
        anchor: DELIVERY_ANCHOR,
        query: {},
        legislationDb,
        surface: "pages",
      }),
    );

    // The future consolidation is in the walked version range and still has
    // to be absent from the answer.
    expect(page.items.map((item) => item.documentId)).not.toContain(
      civilCodeFuture,
    );
  });

  test("reads as not found for an anchor no version carries", async () => {
    const result = await readProvisionHistoryHandler({
      documentId: civilCodeCurrent,
      anchor: UNKNOWN_ANCHOR,
      query: {},
      legislationDb,
      surface: "pages",
    });

    expect(result).toMatchObject({
      code: 404,
      response: { message: "Provision not found" },
    });
  });

  test("answers from a version that dropped the anchor, not just from one that kept it", async () => {
    // Addressed at the consolidation in which the provision is repealed: the
    // document only establishes the Work key, so the older wordings are still
    // the history of that anchor.
    const page = expectHistoryPage(
      await readProvisionHistoryHandler({
        documentId: civilCodeFuture,
        anchor: DELIVERY_ANCHOR,
        query: {},
        legislationDb,
        surface: "pages",
      }),
    );

    expect(page.items.map((item) => item.documentId)).toEqual([
      civilCodeCurrent,
      civilCodeOpenOlder,
      civilCodeSuperseded,
    ]);
  });

  test("carries each version's derived-AI permission with its wording", async () => {
    const page = expectHistoryPage(
      await readProvisionHistoryHandler({
        documentId: civilCodeCurrent,
        anchor: DELIVERY_ANCHOR,
        query: {},
        legislationDb,
        surface: "pages",
      }),
    );

    // Every fixture version of this work comes from the open source, so the
    // flag is true; an agent-facing read withholds the text where it is not.
    expect(page.items.map((item) => item.allowsDerivedAi)).toEqual([
      true,
      true,
      true,
    ]);
  });

  test("reads as not found for a source not cleared for redistribution", async () => {
    const result = await readProvisionHistoryHandler({
      documentId: withheldAct,
      anchor: DELIVERY_ANCHOR,
      query: {},
      legislationDb,
      surface: "pages",
    });

    expect(result).toMatchObject({
      code: 404,
      response: { message: "Legislation document not found" },
    });
  });

  test("walks every carrying version exactly once across cursor pages", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;

    for (let request = 0; request < 6; request += 1) {
      const page: ProvisionHistoryPage = expectHistoryPage(
        await readProvisionHistoryHandler({
          documentId: civilCodeCurrent,
          anchor: DELIVERY_ANCHOR,
          query: { limit: 1, ...(cursor === null ? {} : { cursor }) },
          legislationDb,
          surface: "pages",
        }),
      );

      seen.push(...page.items.map((item) => item.documentId));
      cursor = page.nextCursor;

      if (cursor === null) {
        break;
      }
    }

    expect(cursor).toBeNull();
    expect(seen).toEqual([
      civilCodeCurrent,
      civilCodeOpenOlder,
      civilCodeSuperseded,
    ]);
  });

  test("marks where the provision's wording changed and where the act was only consolidated again", async () => {
    const { seen } = await walkWordingChanges({
      anchor: DELIVERY_ANCHOR,
      documentId: civilCodeCurrent,
      limit: LIMITS.legislationProvisionHistoryPageSizeMax,
      db: legislationDb,
    });

    expect(seen).toEqual([
      [civilCodeCurrent, "changed"],
      [civilCodeOpenOlder, "unchanged"],
      [civilCodeSuperseded, "earliest"],
    ]);
  });

  // The neighbouring section keeps its words in all four consolidations, the
  // one that repeals the delivery rule included, on every page size.
  test.each([1, 2, 3, 4, LIMITS.legislationProvisionHistoryPageSizeMax])(
    "reads a provision no consolidation rewrote as unchanged through every version (limit %i)",
    async (limit) => {
      expect(
        await walkWordingChanges({
          anchor: "sec-2080",
          documentId: civilCodeCurrent,
          limit,
          db: legislationDb,
        }),
      ).toEqual({
        cursor: null,
        seen: [
          [civilCodeFuture, "unchanged"],
          [civilCodeCurrent, "unchanged"],
          [civilCodeOpenOlder, "unchanged"],
          [civilCodeSuperseded, "earliest"],
        ],
      });
    },
  );

  test.each([1, 2, 3, 4])(
    "claims nothing across a version it cannot read and ignores a reprint's spacing (limit %i)",
    async (limit) => {
      const idAt = (index: number) =>
        WORDING_WORK[index]?.id ?? panic("wording fixture has four versions");

      expect(
        await walkWordingChanges({
          anchor: DELIVERY_ANCHOR,
          documentId: idAt(3),
          limit,
          db: historyDb,
        }),
      ).toEqual({
        cursor: null,
        seen: [
          // The wording equals the oldest one, yet the version between them
          // cannot be read, so nothing says it held all along.
          [idAt(3), "unknown"],
          [idAt(2), "unavailable"],
          [idAt(1), "unchanged"],
          [idAt(0), "earliest"],
        ],
      });
    },
  );

  // A walk that returned the provision must end in an ordinary last page,
  // whichever page the versions without the anchor land on. Not found is an
  // answer only a first page that holds every version can give; a Work no
  // version of which carries the anchor otherwise walks to an empty end.
  test.each(HISTORY_PATTERNS)(
    "walking every cursor collects each carrying version once (pattern $mask)",
    async ({ mask, versions }) => {
      const newest = versions.at(-1) ?? panic("history fixture has versions");
      const carrying = versions
        .filter(({ carries }) => carries)
        .map(({ id }) => id)
        .toReversed();

      for (let limit = 1; limit <= versions.length; limit += 1) {
        if (mask === 0 && limit >= versions.length) {
          expect(
            await readProvisionHistoryHandler({
              documentId: newest.id,
              anchor: DELIVERY_ANCHOR,
              query: { limit },
              legislationDb: historyDb,
              surface: "pages",
            }),
          ).toMatchObject({
            code: 404,
            response: { message: "Provision not found" },
          });
          continue;
        }

        const seen: string[] = [];
        let cursor: string | null = null;
        let requests = 0;
        do {
          requests += 1;
          const page: ProvisionHistoryPage = expectHistoryPage(
            await readProvisionHistoryHandler({
              documentId: newest.id,
              anchor: DELIVERY_ANCHOR,
              query: { limit, ...(cursor === null ? {} : { cursor }) },
              legislationDb: historyDb,
              surface: "pages",
            }),
          );
          seen.push(...page.items.map((item) => item.documentId));
          cursor = page.nextCursor;
        } while (cursor !== null && requests <= versions.length);

        expect({ limit, cursor, seen }).toEqual({
          limit,
          cursor: null,
          seen: carrying,
        });

        // Each version words the provision its own way, so a carrying
        // version after another one changed it, one after a gap added it,
        // and the oldest starts the record, whichever page it lands on.
        const expected = versions
          .flatMap(({ carries, id }, index): [string, string][] => {
            if (!carries) {
              return [];
            }
            const older = versions[index - 1];
            if (older === undefined) {
              return [[id, "earliest"]];
            }
            return [[id, older.carries ? "changed" : "added"]];
          })
          .toReversed();
        expect(
          // db-await-in-loop: one walk per page size under test
          await walkWordingChanges({
            anchor: DELIVERY_ANCHOR,
            documentId: newest.id,
            limit,
            db: historyDb,
          }),
        ).toEqual({ cursor: null, seen: expected });
      }
    },
  );
});

describe("statute country publication", () => {
  test.each(unpublishedStatutes)(
    "$country cannot be enumerated or reached through a document or work identifier",
    async ({ id, country, eli }) => {
      const unavailable = publicCountryUnavailable(country, {
        domain: "legislation",
        surface: "search",
      });
      const listed = await listStatutesHandler({ country }, legislationDb);
      if (unavailable === null) {
        const page = expectPage(listed);
        expect(page.items).toEqual([]);
        expect(page.nextCursor).toBeNull();
      } else {
        expect(listed).toMatchObject({
          code: PUBLIC_COUNTRY_UNAVAILABLE_STATUS,
          response: unavailable,
        });
      }
      expect(
        await readPublicLegislationHandler(id, legislationDb, "pages"),
      ).toMatchObject({ code: 404 });
      // The publication filter holds even without the public-law role.
      expect(
        await readPublicLegislationHandler(id, ownerDb, "pages"),
      ).toMatchObject({
        code: 404,
      });
      expect(
        await readStatuteByEliHandler({ eli }, legislationDb),
      ).toMatchObject({ code: 404 });
      expect(
        await listStatuteVersionsHandler({
          documentId: id,
          query: {},
          legislationDb,
          surface: "pages",
        }),
      ).toMatchObject({ code: 404 });
      expect(
        await readProvisionHistoryHandler({
          documentId: id,
          anchor: DELIVERY_ANCHOR,
          query: {},
          legislationDb,
          surface: "pages",
        }),
      ).toMatchObject({ code: 404 });
    },
  );
});

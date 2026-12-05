import { panic, type Result } from "better-result";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";

import { PublisherPageError } from "@stll/case-law-adapters/publisher-page";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import { createTestClock } from "@stll/test-kit";

import {
  getAdapter,
  listAdapters,
} from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { CZ_NSS_FIRST_PAGE_ROWS } from "@/api/handlers/case-law/ingestion/adapters/cz-nss";
import { probeUkFclRemoval } from "@/api/handlers/case-law/ingestion/adapters/uk-fcl-removal";
import {
  AT_FINDOK_MANIFEST,
  type AT_RIS_SOURCES,
  czRegionalFixture,
  euEcjFixture,
  plKioFixture,
  plSnFixture,
  plTkFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import {
  type CheckedPageFixture,
  isPublisherRefusalFault,
  type PageRequest,
  PUBLISHER_PAGE_FAULTS,
  type PublisherPageFault,
  runCheckedPageFixture,
} from "@/api/tests/helpers/checked-publisher-page-fixtures";
import {
  inspectPublisherModule,
  matchesSourceReader,
  type SourceReader,
} from "@/api/tests/helpers/unchecked-publisher-page-sources";

type Entrypoint = "crawl" | "reconciliation";
type Surface =
  | Entrypoint
  | "count"
  | "count-listing"
  | "crawl-listing"
  | "attachment"
  | "branch-notice"
  | "case"
  | "continuation"
  | "detail"
  | "docket-search"
  | "document"
  | "formex-xml"
  | "formex-zip"
  | "frontier"
  | "listing"
  | "manifestation"
  | "removal"
  | "reconciliation-continuation"
  | "search-form"
  | "search-submit"
  | "session"
  | "stage-search";
type PagePath = `${AdapterKey}/${Surface}`;

type ValidZero = {
  response: () => Response;
  normalRequests: number;
  accepted: object;
  refused: object;
  prerequisite?: CheckedPageFixture["prerequisite"];
};

type PageCase = CheckedPageFixture & {
  path: PagePath;
  zero: ValidZero | "no-zero";
  expectOutcome?: (value: unknown, fault: PublisherPageFault) => void;
  requests?: (fault: PublisherPageFault) => number;
};

const adapter = (key: AdapterKey) =>
  getAdapter(key) ?? panic(`No registered adapter for ${key}`);

const signal = () => new AbortController().signal;
const DAY = "2026-06-10";
// Keep the typed error instead of turning it into an unwrap panic.
const outcomeOf = <T, E>(result: Result<T, E>): T | E =>
  result.isErr() ? result.error : result.value;
const publisherHtml = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html" } });
const endpoint =
  (pattern: RegExp) =>
  ({ url }: PageRequest): boolean =>
    pattern.test(`${url.pathname}${url.search}`);

const crawl = (
  key: AdapterKey,
  matches: CheckedPageFixture["matches"],
  zero: PageCase["zero"],
  cursor: string | null = null,
): PageCase => ({
  path: `${key}/crawl`,
  zero,
  matches,
  run: async () => outcomeOf(await adapter(key).fetchPage(cursor, {})),
});

const reconciliation = (
  key: AdapterKey,
  matches: CheckedPageFixture["matches"],
  zero: PageCase["zero"],
  slice?: string,
): PageCase => ({
  path: `${key}/reconciliation`,
  zero,
  matches,
  run: async () => {
    const source = adapter(key).reconciliation;
    return await source.listSlicePage({
      slice: slice ?? source.firstSlice,
      page: 0,
    });
  },
});

const count = (
  key: AdapterKey,
  matches: CheckedPageFixture["matches"],
  zero: PageCase["zero"],
): PageCase => ({
  path: `${key}/count`,
  zero,
  matches,
  run: async () => await adapter(key).getTotalCount(signal()),
  // This public contract exposes probe failure instead of an adapter error.
  expectOutcome: (value) =>
    expect(value).toMatchObject({ type: "probe-failed" }),
});

const nssLanding =
  '<form><input type="hidden" name="__RequestVerificationToken" value="fixture-token"/></form>';
const nssSession = endpoint(/^\/$/u);
const nssSearch = endpoint(/^\/Home\/Index$/u);
const nssContinuation = endpoint(/^\/Home\/MyResTRowsCont$/u);
const nssSearchRows = Array.from(
  { length: CZ_NSS_FIRST_PAGE_ROWS },
  (_, index) =>
    `<tbody><tr><td>${index + 1}</td><td></td><td>10.06.2026</td><td>${index + 1} As 1/2026</td>
  <td>Nejvyšší správní soud</td><td>Rozsudek</td>
  <td><a href="/DokumentDetail/Index/${780_000 + index}">Detail</a></td></tr></tbody>`,
).join("");
const nssSearchPage = `<h6>Počet nalezených záznamů: ${CZ_NSS_FIRST_PAGE_ROWS + 1}</h6>
<table>${nssSearchRows}</table>
<script>var currParams = '[{"Id":19}]'; var currViewId = '1';
var currSort = ' order by zvhdt1.Hodnota DESC ';</script>`;
const nssPrerequisite = (request: PageRequest): Response | undefined => {
  if (nssSession(request)) {
    return publisherHtml(nssLanding);
  }
  if (nssSearch(request)) {
    return publisherHtml(nssSearchPage);
  }
  return undefined;
};

const hudocListing = endpoint(/^\/app\/query\/results\?/u);
const kioList = endpoint(/\/Home\/GetResults$/u);
const kioDetail = endpoint(/\/Home\/Details\//u);
const kioAttachment = endpoint(/\/Home\/ContentHtml\//u);
const saosDump = endpoint(/\/api\/dump\/judgments\?/u);
const saosSearch = endpoint(/\/api\/search\/judgments\?/u);
const snSearch = ({ url }: PageRequest): boolean =>
  url.searchParams.get("task") === "searchOrzeczenia";
const uokikView = endpoint(/\bReadViewEntries\b/iu);
const tkEntry = endpoint(/\/ipo\/?(?:\?.*)?$/u);
const findokManifest = endpoint(/\/bestandsliste-(?:bfg|ufs)\.gz$/u);
const tkSearch = endpoint(/\/ipo\/Szukaj\?/u);
const tkListing = endpoint(/\/ipo\/SzukajDrukuj\?/u);
const tkPrerequisite = (request: PageRequest): Response | undefined => {
  if (tkEntry(request)) {
    return new Response("<html></html>", {
      headers: { "Set-Cookie": "JSESSIONID=fixture-session; Path=/ipo" },
    });
  }
  if (tkSearch(request)) {
    return publisherHtml('<form id="wyszukiwanie"></form>');
  }
  return undefined;
};

const emptyCrawl = { decisions: [] };
const zeroPage = (
  response: () => Response,
  accepted: object = emptyCrawl,
  normalRequests = 1,
): ValidZero => ({
  response,
  normalRequests,
  accepted,
  refused: { stopKind: "publisher_refusal", retryAfter: "60" },
});
const zeroCount = (
  response: () => Response,
  refusalTag: string,
  normalRequests = 1,
): ValidZero => ({
  response,
  normalRequests,
  // Corpus-wide totals remain positive-only after an otherwise valid zero reply.
  accepted: { type: "probe-failed", errorTag: "unreadable-payload" },
  refused: { type: "probe-failed", errorTag: refusalTag },
});
const zeroJson = (value: object) => () => Response.json(value);
const dominoZero = zeroJson({ "@toplevelentries": "0", viewentry: [] });
const regionalZero = zeroJson({ items: [], totalPages: 0 });
const slovakZero = zeroJson({ rozhodnutieList: [], numFound: 0 });
const saosZero = zeroJson({ items: [], links: [], info: { totalResults: 0 } });
const kioZero = () =>
  publisherHtml('<input type="hidden" value="0,0,0,0,0" id="resultCounts" />');
const snZero = zeroJson({ success: true, data: [{ success: true, data: [] }] });
const tkZero = () =>
  publisherHtml(
    '<table><tbody id="wyszukiwanie:dataTable_data"><tr class="ui-datatable-empty-message"><td>Brak wyników</td></tr></tbody></table>',
  );
const hudocZero = zeroJson({ resultcount: 0, results: [] });
const nssZero = () =>
  publisherHtml("<h6>Počet nalezených záznamů: 0</h6><table></table>");
const findokZero = () =>
  new Response(
    Bun.gzipSync(
      JSON.stringify({ generierungsdatum: "18.09.2026 06:17", data: [] }),
    ),
    { headers: { "content-type": "application/gzip" } },
  );
const emptyListing = { items: [] };
const nssContinuationZero = (accepted: object): ValidZero => ({
  ...zeroPage(() => publisherHtml(""), accepted),
  prerequisite: (request) =>
    nssSearch(request)
      ? publisherHtml(
          nssSearchPage.replace(
            `Počet nalezených záznamů: ${CZ_NSS_FIRST_PAGE_ROWS + 1}`,
            () => `Počet nalezených záznamů: ${CZ_NSS_FIRST_PAGE_ROWS}`,
          ),
        )
      : nssPrerequisite(request),
});

const expectFormexOutcome = (
  value: unknown,
  fault: PublisherPageFault,
): void => {
  if (isPublisherRefusalFault(fault)) {
    expectPageFailure(value, fault);
    return;
  }
  expect(value).toMatchObject({
    observationDetail: "secondary-pending",
    sourceRaw: expect.stringContaining("formex:pending"),
  });
};

const formexCase = (type: "xml" | "zip", mime: string): PageCase => ({
  path: `eu-ecj/formex-${type}`,
  zero: "no-zero",
  matches: ({ headers }) => headers.get("accept")?.includes("fmx4") === true,
  enrolled: true,
  mime,
  run: euEcjFixture().buildDecision,
  expectOutcome: expectFormexOutcome,
});

const CHECKED_PUBLISHER_PAGES: readonly PageCase[] = [
  crawl("cz-ns", endpoint(/\bReadViewEntries\b/u), zeroPage(dominoZero), "1"),
  crawl("cz-nss", nssSession, "no-zero", `${DAY}:0`),
  {
    ...crawl("cz-nss", nssSearch, zeroPage(nssZero), `${DAY}:0`),
    prerequisite: nssPrerequisite,
    path: "cz-nss/listing",
  },
  {
    ...reconciliation(
      "cz-nss",
      nssSearch,
      zeroPage(nssZero, emptyListing),
      DAY,
    ),
    prerequisite: nssPrerequisite,
  },
  {
    ...crawl(
      "cz-nss",
      nssContinuation,
      nssContinuationZero({ decisions: [] }),
      `${DAY}:1`,
    ),
    path: "cz-nss/continuation",
    prerequisite: nssPrerequisite,
  },
  {
    path: "cz-nss/reconciliation-continuation",
    zero: nssContinuationZero(emptyListing),
    matches: nssContinuation,
    prerequisite: nssPrerequisite,
    run: async () =>
      await adapter("cz-nss").reconciliation.listSlicePage({
        slice: DAY,
        page: 1,
      }),
  },
  crawl(
    "cz-regional",
    endpoint(/\/api\/opendata\//u),
    zeroPage(regionalZero),
    `${DAY}:0`,
  ),
  reconciliation(
    "cz-regional",
    endpoint(/\/api\/opendata\//u),
    zeroPage(regionalZero, emptyListing),
    DAY,
  ),
  {
    path: "cz-regional/document",
    zero: "no-zero",
    matches: endpoint(/\/api\/finaldoc\//u),
    enrolled: true,
    run: czRegionalFixture().buildDecision,
  },
  crawl("sk-courts", endpoint(/\/rozhodnutie\?/u), zeroPage(slovakZero)),
  {
    ...crawl("pl-courts", saosDump, zeroPage(saosZero)),
    requests: (fault) => (isPublisherRefusalFault(fault) ? 1 : 2),
  },
  reconciliation(
    "pl-courts",
    saosSearch,
    zeroPage(saosZero, { ...emptyListing, publisherCount: 0 }),
    DAY,
  ),
  count("pl-courts", saosSearch, zeroCount(saosZero, "http-status")),
  crawl("pl-kio", kioList, zeroPage(kioZero, emptyCrawl, 13), "2025-09:0+0"),
  reconciliation(
    "pl-kio",
    kioList,
    zeroPage(kioZero, { ...emptyListing, publisherCount: 0 }),
    "2025-09-01",
  ),
  count("pl-kio", kioList, zeroCount(kioZero, "http-status")),
  {
    path: "pl-kio/detail",
    zero: "no-zero",
    matches: kioDetail,
    enrolled: true,
    run: plKioFixture().buildDecision,
  },
  {
    path: "pl-kio/attachment",
    zero: "no-zero",
    matches: kioAttachment,
    enrolled: true,
    run: plKioFixture().buildDecision,
  },
  crawl("pl-sn", snSearch, zeroPage(snZero, emptyCrawl, 13)),
  reconciliation("pl-sn", snSearch, zeroPage(snZero, emptyListing), DAY),
  {
    path: "pl-sn/detail",
    zero: "no-zero",
    matches: ({ url }) => url.searchParams.get("task") === "detailsOrzeczenie",
    enrolled: true,
    run: plSnFixture().buildDecision,
  },
  {
    path: "pl-sn/document",
    zero: "no-zero",
    matches: ({ url }) => url.searchParams.get("task") === "OrzeczeniePlikPdf",
    enrolled: true,
    run: plSnFixture().buildDecision,
  },
  crawl("pl-uokik", uokikView, zeroPage(dominoZero)),
  reconciliation(
    "pl-uokik",
    uokikView,
    zeroPage(dominoZero, emptyListing),
    "2019",
  ),
  count("pl-uokik", uokikView, zeroCount(dominoZero, "http-status")),
  crawl("pl-tk", tkEntry, "no-zero", "merits:1645,0,0"),
  reconciliation("pl-tk", tkEntry, "no-zero"),
  count("pl-tk", tkEntry, "no-zero"),
  {
    ...count("pl-tk", tkListing, zeroCount(tkZero, "AdapterFetchError", 3)),
    path: "pl-tk/count-listing",
    prerequisite: tkPrerequisite,
  },
  {
    ...crawl("pl-tk", tkListing, zeroPage(tkZero), "merits:0,0,0"),
    path: "pl-tk/crawl-listing",
    prerequisite: tkPrerequisite,
  },
  {
    ...crawl("pl-tk", tkSearch, "no-zero", "merits:1645,0,0"),
    path: "pl-tk/stage-search",
    prerequisite: tkPrerequisite,
  },
  {
    ...reconciliation("pl-tk", tkListing, zeroPage(tkZero, emptyListing)),
    path: "pl-tk/listing",
    prerequisite: tkPrerequisite,
  },
  {
    path: "pl-tk/case",
    zero: "no-zero",
    matches: endpoint(/\/ipo\/Sprawa\?/u),
    enrolled: true,
    run: plTkFixture().buildDecision,
    expectOutcome: (value, fault) => {
      expectPageFailure(value, fault);
      if (isPublisherRefusalFault(fault)) {
        expect(value).toMatchObject({
          refusalScope: "document",
          stopKind: "publisher_refusal",
        });
      }
    },
  },
  crawl("at-findok", findokManifest, zeroPage(findokZero)),
  reconciliation(
    "at-findok",
    findokManifest,
    zeroPage(findokZero, emptyListing),
  ),
  count(
    "at-findok",
    findokManifest,
    zeroCount(findokZero, "AdapterFetchError", 2),
  ),
  {
    path: "at-findok/document",
    zero: "no-zero",
    matches: ({ url }) => url.pathname.endsWith(".zip"),
    prerequisite: (request) =>
      findokManifest(request)
        ? new Response(Bun.gzipSync(AT_FINDOK_MANIFEST))
        : undefined,
    run: async () => {
      const source = adapter("at-findok").reconciliation;
      const page = await source.listSlicePage({ slice: "2026-bfg", page: 0 });
      const row = page.items[0] ?? panic("Findok manifest fixture has no row");
      return await source.buildDecision(row.payload, signal());
    },
  },
  {
    path: "uk-fcl/removal",
    zero: "no-zero",
    matches: endpoint(/\/data\.xml$/u),
    run: async () =>
      outcomeOf(await probeUkFclRemoval("uksc/2024/1", signal())),
    expectOutcome: (value, fault) => {
      if (!isPublisherRefusalFault(fault)) {
        expect(value).toMatchObject({ type: "unavailable" });
      } else {
        expectPageFailure(value, fault);
      }
    },
  },
  formexCase("xml", "application/xml"),
  formexCase("zip", "application/zip"),
  crawl("coe-echr", hudocListing, zeroPage(hudocZero)),
  reconciliation("coe-echr", hudocListing, zeroPage(hudocZero, emptyListing)),
];

const expectPageFailure = (
  value: unknown,
  fault: PublisherPageFault,
  expectsJson = false,
): void => {
  expect(value).toBeInstanceOf(PublisherPageError);
  if (fault === "truncated-json" && expectsJson) {
    expect(value).toMatchObject({
      classification: "unusable",
      reason: "invalid-syntax",
    });
    return;
  }
  expect(value).toMatchObject({
    classification: isPublisherRefusalFault(fault) ? "refusal" : "unavailable",
  });
};

const ADAPTER_SOURCE_ROOT =
  "apps/api/src/handlers/case-law/ingestion/adapters/";
const SHARED_SOURCE_ROOT = "packages/case-law-adapters/src/";

const sourceReader = (
  file: string,
  scope: string,
  callee: string,
  occurrences?: number,
): SourceReader => ({ file: `${file}.ts`, scope, callee, count: occurrences });

const apiReader = (
  name: string,
  scope: string,
  callee: string,
  occurrences?: number,
) => sourceReader(`${ADAPTER_SOURCE_ROOT}${name}`, scope, callee, occurrences);
const sharedReader = (
  name: string,
  scope: string,
  callee: string,
  occurrences?: number,
) => sourceReader(`${SHARED_SOURCE_ROOT}${name}`, scope, callee, occurrences);

type FullPageAllowance = {
  path: PagePath;
  reason: string;
  readers: readonly SourceReader[];
};

const allowedRead = (
  key: AdapterKey | readonly AdapterKey[],
  reason: string,
  readers: readonly SourceReader[],
  ...surfaces: readonly Surface[]
): FullPageAllowance[] =>
  (typeof key === "string" ? [key] : key).flatMap((adapterKey) =>
    surfaces.map((surface): FullPageAllowance => ({
      path: `${adapterKey}/${surface}`,
      reason,
      readers,
    })),
  );

// Name each alias so a newly registered RIS source gets no implicit exception.
const APPROVED_RIS_KEYS = [
  "at-courts",
  "at-vfgh",
  "at-vwgh",
  "at-bvwg",
  "at-lvwg",
  "at-asylgh",
  "at-ubas",
  "at-uvs",
  "at-verg",
  "at-umse",
  "at-bks",
] as const satisfies readonly (keyof typeof AT_RIS_SOURCES)[];

/**
 * Scope exceptions are by entry point or reader, never whole adapters.
 * The listed readers still consume a live body or binary stream without the
 * shared page owner. Remove an entry when its fixture is enrolled above.
 */
const UNCHECKED_PUBLISHER_PAGES = [
  ...allowedRead(
    "pl-kis",
    "EUREKA search JSON",
    [
      sharedReader("pl-kis", "search", "fetchEureka"),
      sharedReader("pl-kis", "fetchEureka", "readPublisher"),
    ],
    "crawl",
    "reconciliation",
    "count",
  ),
  ...allowedRead(
    "pl-uodo",
    "UODO search JSON",
    [sharedReader("pl-uodo", "search", "readPublisherBytes")],
    "crawl",
    "reconciliation",
    "count",
  ),
  ...allowedRead(
    "pl-ncourt",
    "Common-court listing XML",
    [
      sharedReader("pl-ncourt", "request", "readCappedPublisherBytes"),
      sharedReader("pl-ncourt", "listWindow", "readPlNcourtListing"),
    ],
    "crawl",
    "reconciliation",
    "count",
  ),
  ...allowedRead(
    "pl-ncourt",
    "Common-court detail and content XML",
    [
      sharedReader("pl-ncourt", "request", "readCappedPublisherBytes"),
      sharedReader("pl-ncourt", "fetchPlNcourtDecision", "request", 2),
    ],
    "detail",
    "document",
  ),
  ...allowedRead(
    APPROVED_RIS_KEYS,
    "Shared RIS listing JSON",
    [
      sharedReader("at-courts", "fetchListing", "dependencies.readText"),
      sharedReader("at-ris-throttle", "readAtRisText", "readPublisherText"),
    ],
    "crawl",
    "reconciliation",
    "count",
  ),
  ...allowedRead(
    "hu-bhgy",
    "BHGY search responses",
    [apiReader("hu-bhgy", "search", "readPublisherText")],
    "crawl",
    "reconciliation",
    "count",
  ),
  ...allowedRead(
    "hu-bhgy",
    "BHGY document download",
    [apiReader("hu-bhgy", "fetchDocument", "readPublisherBytes")],
    "document",
  ),
  ...allowedRead(
    "br-tjdft",
    "TJDFT search and details",
    [
      apiReader("br-tjdft", "postSearch", "readPublisherText"),
      apiReader("br-tjdft", "search", "postSearch"),
      apiReader("br-tjdft", "readDetail", "postSearch"),
    ],
    "crawl",
    "reconciliation",
    "count",
    "detail",
  ),
  ...allowedRead(
    "br-tst",
    "TST search responses",
    [apiReader("br-tst", "search", "readPublisherText")],
    "crawl",
    "reconciliation",
    "count",
  ),
  ...allowedRead(
    "cz-uohs",
    "ÚOHS export",
    [
      apiReader("cz-uohs", "readListing", "readListingText"),
      apiReader("cz-uohs", "readListingText", "readPublisherText"),
    ],
    "crawl",
    "reconciliation",
    "count",
  ),
  ...allowedRead(
    "sk-courts",
    "SK courts details",
    [apiReader("sk-courts", "fetchDetail", "readPublisherText")],
    "detail",
  ),
  ...allowedRead(
    "sk-courts",
    "SK courts date search and numeric count",
    [
      apiReader("sk-courts", "listSkCourtsDayPage", "readPublisherText"),
      apiReader(
        "sk-courts",
        "skCourtsAdapter/getTotalCount",
        "readPublisherText",
      ),
    ],
    "reconciliation",
    "frontier",
    "count",
  ),
  ...allowedRead(
    "sk-us",
    "SK ÚS search and document responses",
    [
      apiReader("sk-us", "executeSearch", "readPublisherText"),
      apiReader("sk-us", "fetchDocumentXhtml", "readJson"),
      apiReader("sk-us", "readJson", "readPublisherText"),
    ],
    "crawl",
    "reconciliation",
    "count",
    "document",
  ),
  ...allowedRead(
    "eu-ecj",
    "Cellar SPARQL JSON",
    [
      apiReader("eu-ecj", "queryDecisions", "readPublisherText"),
      apiReader("eu-ecj", "euEcjAdapter/getTotalCount", "readPublisherText"),
    ],
    "crawl",
    "reconciliation",
    "count",
  ),
  ...allowedRead(
    "eu-ecj",
    "Cellar branch notice XML",
    [apiReader("eu-ecj", "fetchNotice", "readBodyText")],
    "branch-notice",
  ),
  ...allowedRead(
    "eu-ecj",
    "Cellar manifestation challenge and absence paths await recorded answers for missing language versions",
    [apiReader("eu-ecj", "readDocumentResponse", "readBodyText")],
    "manifestation",
  ),
  ...allowedRead(
    "cz-isir",
    "ISIR SOAP event feed",
    [apiReader("cz-isir", "feedRead", "readPublisherText")],
    "crawl",
    "reconciliation",
  ),
  ...allowedRead(
    "uk-fcl",
    "UK FCL Atom feed",
    [apiReader("uk-fcl", "request", "readCappedBytes")],
    "crawl",
    "reconciliation",
    "count",
  ),
  ...allowedRead(
    "cz-ns",
    "CZ Supreme Court count JSON",
    [apiReader("cz-ns", "czNsAdapter/getTotalCount", "readBodyText")],
    "count",
  ),
  ...allowedRead(
    "cz-ns",
    "CZ Supreme Court HTML search",
    [apiReader("cz-ns", "readCzNsSearchListing", "readPublisherText")],
    "reconciliation",
    "docket-search",
  ),
  ...allowedRead(
    "cz-ns",
    "CZ Supreme Court detail and print HTML",
    [
      apiReader("cz-ns", "buildCzNsDecision/readDetail", "readPublisherText"),
      apiReader("cz-ns", "buildCzNsDecision/readPrint", "readPublisherText"),
    ],
    "document",
  ),
  ...allowedRead(
    "cz-regional",
    "CZ Regional count probe",
    [
      apiReader(
        "cz-regional",
        "czRegionalAdapter/getTotalCount",
        "readBodyText",
      ),
    ],
    "count",
  ),
  ...allowedRead(
    "cz-nss",
    "NSS full-date-range count",
    [apiReader("cz-nss", "czNssAdapter/getTotalCount", "readBodyText")],
    "count",
  ),
  ...allowedRead(
    "cz-nss",
    "NSS original rich document",
    [apiReader("cz-nss", "fetchRichDocument", "readPublisherBytes")],
    "document",
  ),
  ...allowedRead(
    "cz-us",
    "NALUS WebForms search",
    [
      apiReader("cz-us", "fetchSearchPage", "readNalusResponseText", 3),
      apiReader(
        "cz-us",
        "czUsAdapter/getTotalCount",
        "readNalusResponseText",
        2,
      ),
      apiReader("cz-us", "readNalusResponseText", "readCappedBytes"),
    ],
    "crawl",
    "reconciliation",
    "count",
    "search-form",
    "search-submit",
  ),
  ...allowedRead(
    "pl-nsa",
    "PL NSA ranged snapshot shards",
    [
      sharedReader(
        "pl-nsa",
        "createPlNsaCrawler/readWindowAt",
        "readPlNsaRows",
      ),
      sharedReader(
        "pl-nsa",
        "createPlNsaCrawler/listSlicePage",
        "source.remote",
      ),
      sharedReader("pl-nsa", "productionCrawler", "huggingFaceShardSource"),
      sharedReader("pl-nsa-dataset", "readRepositoryRange", "readCappedBytes"),
    ],
    "crawl",
    "reconciliation",
  ),
  ...allowedRead(
    "cz-ns-sbirka",
    "CZ Supreme Court collection sitemap and archive listings",
    [apiReader("cz-ns-sbirka", "readListing", "readPublisherText")],
    "crawl",
    "reconciliation",
    "count",
  ),
] satisfies readonly FullPageAllowance[];

// These modules have an unchecked route and an independent enrolled route.
// A new owner call in any allowance module requires revisiting its allowances,
// even if a former raw reader is retained or a count probe projects its error.
const CHECKED_SCOPES_IN_ALLOWANCE_MODULES: Readonly<
  Record<string, readonly string[]>
> = {
  [`${ADAPTER_SOURCE_ROOT}cz-ns.ts`]: [
    "czNsAdapter/fetchPage/try/validatedPage",
  ],
  [`${ADAPTER_SOURCE_ROOT}cz-nss.ts`]: [
    "executeSearch/checked",
    "fetchResultPage/checked",
    "initSession/checked",
  ],
  [`${ADAPTER_SOURCE_ROOT}cz-regional.ts`]: [
    "fetchFinaldoc/validatedPage",
    "readCzRegionalPage/validatedPage",
  ],
  [`${ADAPTER_SOURCE_ROOT}eu-ecj.ts`]: [
    "fetchFormex/checked",
    "fetchFormex/checked",
    "hasFormexArchiveDocument/checked",
  ],
};

const repository = new URL("../../../../../../../", import.meta.url);

test("every full allowance still has its audited unchecked reader", async () => {
  const files = new Set(
    UNCHECKED_PUBLISHER_PAGES.flatMap(({ readers }) =>
      readers.map(({ file }) => file),
    ),
  );
  const modules = new Map(
    await Promise.all(
      [...files].map(
        async (file) =>
          [
            file,
            inspectPublisherModule(
              file,
              await Bun.file(new URL(file, repository)).text(),
            ),
          ] as const,
      ),
    ),
  );
  const issues: string[] = [];
  for (const [file, module] of modules) {
    const expected = CHECKED_SCOPES_IN_ALLOWANCE_MODULES[file] ?? [];
    if (JSON.stringify(module.ownerScopes) !== JSON.stringify(expected)) {
      issues.push(
        `${file}: enrolled owner calls changed (${module.ownerScopes.join(", ")})`,
      );
    }
  }
  for (const { path, readers } of UNCHECKED_PUBLISHER_PAGES) {
    for (const reader of readers) {
      const module =
        modules.get(reader.file) ?? panic(`Missing ${reader.file}`);
      if (!matchesSourceReader(module, reader)) {
        issues.push(
          `${path}: review allowance for ${reader.file} ${reader.scope} → ${reader.callee}`,
        );
      }
    }
  }
  expect(issues).toEqual([]);
});

test("the allowance inspection detects replacing or adding a checked call", () => {
  const read = {
    file: "sample.ts",
    scope: "list",
    callee: "readPublisherText",
  };
  const raw = 'const list = () => readPublisherText("/search");';
  const importOwner =
    'import { readPublisherTextPage as page } from "./publisher-page";';
  const original = inspectPublisherModule(read.file, raw);
  const replaced = inspectPublisherModule(
    read.file,
    `${importOwner}${raw.replace("readPublisherText", "page")}`,
  );
  const beside = inspectPublisherModule(
    read.file,
    `${importOwner}${raw}const count = () => page("/count");`,
  );
  expect(matchesSourceReader(original, read)).toBe(true);
  expect(matchesSourceReader(replaced, read)).toBe(false);
  expect(matchesSourceReader(beside, read)).toBe(true);
  expect(original.ownerScopes).toEqual([]);
  expect(replaced.ownerScopes).toEqual(["list"]);
  expect(beside.ownerScopes).toEqual(["count"]);
});

type PartialPageAllowance = {
  path: PagePath;
  fault: PublisherPageFault;
  reason: string;
};

const UNCHECKED_PAGE_FAULTS: readonly PartialPageAllowance[] = [
  {
    path: "at-findok/crawl",
    fault: "challenge-header",
    reason: "Manifest returns the empty-body read before forwarding headers",
  },
  {
    path: "at-findok/reconciliation",
    fault: "challenge-header",
    reason: "Manifest returns the empty-body read before forwarding headers",
  },
  {
    path: "at-findok/count",
    fault: "challenge-header",
    reason: "Count shares the manifest reader's early empty-body branch",
  },
  {
    path: "at-findok/document",
    fault: "challenge-header",
    reason: "Archive returns the empty-body read before forwarding headers",
  },
  {
    path: "at-findok/crawl",
    fault: "retry-after-empty",
    reason:
      "Manifest returns the empty-body read before forwarding Retry-After",
  },
  {
    path: "at-findok/reconciliation",
    fault: "retry-after-empty",
    reason:
      "Manifest returns the empty-body read before forwarding Retry-After",
  },
  {
    path: "at-findok/count",
    fault: "retry-after-empty",
    reason: "Count shares the manifest reader's early empty-body branch",
  },
  {
    path: "at-findok/document",
    fault: "retry-after-empty",
    reason: "Archive returns the empty-body read before forwarding Retry-After",
  },
];

const REGISTERED_ENTRYPOINTS = [
  "crawl",
  "reconciliation",
] as const satisfies readonly Entrypoint[];

test("registered listing entry points have a fixture or a declared unchecked reader", () => {
  const registered = listAdapters().flatMap(({ key }) =>
    REGISTERED_ENTRYPOINTS.map((mode): PagePath => `${key}/${mode}`),
  );
  const checked = CHECKED_PUBLISHER_PAGES.map(({ path }) => path);
  const unchecked = UNCHECKED_PUBLISHER_PAGES.map(({ path }) => path);
  const partial = UNCHECKED_PAGE_FAULTS.map(
    ({ path, fault }) => `${path}/${fault}`,
  );
  expect(checked).toHaveLength(new Set(checked).size);
  expect(unchecked).toHaveLength(new Set(unchecked).size);
  expect(partial).toHaveLength(new Set(partial).size);
  expect(unchecked.filter((path) => checked.includes(path))).toEqual([]);
  expect(
    UNCHECKED_PAGE_FAULTS.filter(({ path }) => !checked.includes(path)),
  ).toEqual([]);
  expect(
    registered.filter(
      (path) => !checked.includes(path) && !unchecked.includes(path),
    ),
  ).toEqual([]);
  const keys = new Set(listAdapters().map(({ key }) => key));
  expect(
    [...checked, ...unchecked].filter(
      (path) => ![...keys].some((key) => path.startsWith(`${key}/`)),
    ),
  ).toEqual([]);
});

const originalSleep = Bun.sleep;
const fixtureClock = createTestClock({
  start: Date.parse("2026-12-04T12:00:00.000Z"),
});
let scenario = 0;
beforeEach(() => {
  // Each test starts a new session and cannot inherit an earlier gate pause.
  setSystemTime(fixtureClock.now() + scenario++ * 48 * 60 * 60 * 1000);
  Bun.sleep = async () => {};
});
afterEach(() => {
  Bun.sleep = originalSleep;
  setSystemTime();
});

const INVALID_JSON_PATHS = new Set<PagePath>([
  "at-findok/crawl",
  "at-findok/reconciliation",
  "coe-echr/crawl",
  "coe-echr/reconciliation",
  "cz-ns/crawl",
  "cz-regional/crawl",
  "cz-regional/document",
  "cz-regional/reconciliation",
  "sk-courts/crawl",
  "pl-courts/crawl",
  "pl-courts/reconciliation",
  "pl-sn/crawl",
  "pl-sn/reconciliation",
  "pl-sn/detail",
  "pl-sn/document",
  "pl-uokik/crawl",
  "pl-uokik/reconciliation",
]);

for (const fixture of CHECKED_PUBLISHER_PAGES) {
  for (const fault of PUBLISHER_PAGE_FAULTS) {
    const allowance = UNCHECKED_PAGE_FAULTS.find(
      (entry) => entry.path === fixture.path && entry.fault === fault,
    );
    test(`${fixture.path} / ${fault}`, async () => {
      const { value, hits, unexpected } = await runCheckedPageFixture(
        fixture,
        fault,
      );
      expect(unexpected).toEqual([]);
      expect(hits).toHaveLength(fixture.requests?.(fault) ?? 1);
      if (allowance !== undefined) {
        expect(value, allowance.reason).not.toBeInstanceOf(PublisherPageError);
        if (fixture.path.endsWith("/count")) {
          expect(value).toMatchObject({
            type: "probe-failed",
            errorTag: "AdapterFetchError",
          });
        } else {
          expect(value).toBeInstanceOf(AdapterFetchError);
          expect(value).toMatchObject({
            message: expect.stringContaining("200 empty-body"),
            stopKind: "adapter_error",
          });
        }
        return;
      }
      if (fixture.expectOutcome !== undefined) {
        fixture.expectOutcome(value, fault);
      } else {
        expectPageFailure(value, fault, INVALID_JSON_PATHS.has(fixture.path));
      }
    });
  }
}

for (const fixture of CHECKED_PUBLISHER_PAGES) {
  if (fixture.zero === "no-zero") {
    continue;
  }
  const zero = fixture.zero;
  const path =
    zero.prerequisite === undefined
      ? fixture
      : { ...fixture, prerequisite: zero.prerequisite };
  test(`${fixture.path} / valid zero`, async () => {
    const answered = await runCheckedPageFixture(
      path,
      "unavailable",
      zero.response,
    );
    expect(answered.unexpected).toEqual([]);
    expect(answered.hits).toHaveLength(zero.normalRequests);
    expect(answered.value).toMatchObject(zero.accepted);
  });
  test(`${fixture.path} / valid zero with Retry-After`, async () => {
    const held = await runCheckedPageFixture(path, "retry-after-empty", () => {
      const response = zero.response();
      response.headers.set("Retry-After", "60");
      return response;
    });
    expect(held.unexpected).toEqual([]);
    expect(held.hits).toHaveLength(1);
    expect(held.value).toMatchObject(zero.refused);
  });
}

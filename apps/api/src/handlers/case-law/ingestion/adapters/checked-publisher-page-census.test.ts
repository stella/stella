import { panic, type Result } from "better-result";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { PublisherPageError } from "@stll/case-law-adapters/publisher-page";
import {
  ADAPTER_PUBLISHER_GATES,
  readPublisherCooldown,
} from "@stll/case-law-adapters/publisher-policy";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import { isExclusivePublisherGate } from "@stll/case-law-ingestion-core/publisher-gates";
import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { compareCodeUnit } from "@stll/collation";

import {
  getAdapter,
  listAdapters,
} from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { createAtFindokAdapter } from "@/api/handlers/case-law/ingestion/adapters/at-findok";
import { CZ_ISIR_FEED_URL } from "@/api/handlers/case-law/ingestion/adapters/cz-isir-feed";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import {
  CZ_NSS_FIRST_PAGE_ROWS,
  resetCzNssSessionForTests,
} from "@/api/handlers/case-law/ingestion/adapters/cz-nss";
import { probeUkFclRemoval } from "@/api/handlers/case-law/ingestion/adapters/uk-fcl-removal";
import {
  registerSharedPublisherGate,
  resetPublisherGateFixtures,
  withPublisherGateFixture,
} from "@/api/lib/rate-limit/publisher-request-gate";
import { isRecord } from "@/api/lib/type-guards";
import {
  AT_FINDOK_MANIFEST,
  type AT_RIS_SOURCES,
  atRisListingItem,
  brTjdftFixture,
  czNsFixture,
  czNsSbirkaFixture,
  czNssFixture,
  czRegionalFixture,
  czUsFixture,
  ES_TC_BOE_ROBOTS,
  ES_TC_BOE_SUMMARY,
  EU_ECJ_BINDING,
  euEcjFixture,
  huBhgyFixture,
  plKioFixture,
  plKisFixture,
  plNcourtFixture,
  plNsaFixture,
  plSnFixture,
  plTkFixture,
  plUodoFixture,
  plUokikFixture,
  skCourtsFixture,
  skUsFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import {
  type CheckedPageFixture,
  isPublisherRefusalFault,
  type PageRequest,
  PUBLISHER_PAGE_FAULTS,
  type PublisherPageFault,
  runCheckedPageFixture,
} from "@/api/tests/helpers/checked-publisher-page-fixtures";
import { CZ_ISIR_FIXTURE_CURSOR } from "@/api/tests/helpers/cz-isir-fixture";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import {
  inspectPublisherModule,
  isPublisherBodyReadChecked,
  isRawReadChecked,
  matchesSourceReader,
  type SourceReader,
} from "@/api/tests/helpers/unchecked-publisher-page-sources";

registerSharedPublisherGate();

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
  | "sitemap"
  | "print"
  | "search-form"
  | "search-submit"
  | "count-search-form"
  | "count-search-submit"
  | "reconciliation-search-form"
  | "reconciliation-search-submit"
  | "abstract"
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
  key === "at-findok"
    ? createAtFindokAdapter()
    : (getAdapter(key) ?? panic(`No registered adapter for ${key}`));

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
  expectOutcome: (value, fault) =>
    expect(value).toMatchObject({
      type: "probe-failed",
      refusal: isPublisherRefusalFault(fault)
        ? { stopKind: "publisher_refusal" }
        : undefined,
    }),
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

const boeSummary = endpoint(/^\/datosabiertos\/api\/boe\/sumario\/\d{8}$/u);
const noGazette = () => new Response(null, { status: 404 });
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
  refused: {
    type: "probe-failed",
    errorTag: refusalTag,
    refusal: { stopKind: "publisher_refusal" },
  },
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
    {
      headers: { "content-type": "application/gzip" },
    },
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

const isChallenge = (fault: PublisherPageFault) =>
  fault === "challenge-body" || fault === "challenge-header";

const expectFormexOutcome = (
  value: unknown,
  fault: PublisherPageFault,
): void => {
  if (isChallenge(fault)) {
    expectPageFailure(value, fault);
    return;
  }
  expect(value).toMatchObject({
    observationDetail: "secondary-pending",
    sourceRaw: expect.stringContaining("formex:pending"),
    metadata: { readOutcome: { scope: "part", type: "unavailable" } },
  });
};

const formexCase = (type: "xml" | "zip", mime: string): PageCase => ({
  path: `eu-ecj/formex-${type}`,
  zero: "no-zero",
  matches: ({ headers }) => headers.get("accept")?.includes("fmx4") === true,
  enrolled: true,
  mime,
  run: euEcjFixture({ allowPendingPart: true }).buildDecision,
  expectOutcome: expectFormexOutcome,
});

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

const sourceListingCases = (
  key: AdapterKey,
  matches: CheckedPageFixture["matches"],
  empty: () => Response,
  requests: { crawl: number; count: number; reconciliation?: number },
  refusalTag: string,
): PageCase[] => [
  crawl(key, matches, zeroPage(empty, emptyCrawl, requests.crawl)),
  reconciliation(
    key,
    matches,
    zeroPage(empty, emptyListing, requests.reconciliation ?? 1),
  ),
  count(key, matches, zeroCount(empty, refusalTag, requests.count)),
];

const risZero = zeroJson({
  OgdSearchResult: {
    OgdDocumentResults: {
      Hits: { "#text": "0", "@pageNumber": "1", "@pageSize": "100" },
      OgdDocumentReference: [],
    },
  },
});
const ncourtZero = () =>
  new Response('<judgements total="0" results="0"/>', {
    headers: { "content-type": "text/xml" },
  });
const fclZero = () =>
  new Response(
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"><opensearch:totalResults>0</opensearch:totalResults></feed>',
    { headers: { "content-type": "application/atom+xml" } },
  );

const cellarSearch = endpoint(/\/webapi\/rdf\/sparql$/u);
const dmsSearch = endpoint(/\/dms\/search$/u);
const nsSearch = endpoint(/\bSearchView\b/u);
const nsZero = () =>
  publisherHtml("Nebyly nalezeny žádné výsledky vyhledávání");
const dmsZero = zeroJson({ documents: [], numFound: 0 });
const sparqlZero = zeroJson({ results: { bindings: [] } });
const regionalYear = endpoint(/\/opendata\/20\d{2}$/u);
const skDay = ({ url }: PageRequest) => url.searchParams.has("vydaniaOd");
const isirFeed = endpoint(/\/isir_public_ws\/IsirWsPublicService$/u);
const soapZero = () =>
  new Response(
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><ns2:getIsirWsPublicDataResponse xmlns:ns2="http://isirpublicws.cca.cz/types/"><status><stav>OK</stav></status></ns2:getIsirWsPublicDataResponse></soap:Body></soap:Envelope>',
    { headers: { "content-type": "text/xml" } },
  );

const enrolledPage = (
  path: PagePath,
  matches: CheckedPageFixture["matches"],
  run: CheckedPageFixture["run"],
  expectOutcome?: PageCase["expectOutcome"],
): PageCase => ({
  path,
  zero: "no-zero",
  matches,
  enrolled: true,
  run,
  ...(expectOutcome === undefined ? {} : { expectOutcome }),
});

const sbirkaIndex = endpoint(/\/sitemap_index\.xml$/u);
const sbirkaSitemap = endpoint(/\/collection-sitemap\.xml$/u);
const sbirkaPrerequisite = (request: PageRequest) =>
  sbirkaIndex(request)
    ? new Response(
        `<sitemapindex><sitemap><loc>${request.url.origin}/collection-sitemap.xml</loc></sitemap></sitemapindex>`,
      )
    : undefined;
const sbirkaSitemapZero = () => new Response("<urlset/>");
const shardRange = ({ headers }: PageRequest) => headers.has("range");
const shardLocator = ({ method, url }: PageRequest) =>
  method === "HEAD"
    ? new Response(null, { status: 302, headers: { Location: url.href } })
    : undefined;

const expectEuEcjBranchNoticeOutcome = (
  value: unknown,
  fault: PublisherPageFault,
) => {
  if (isChallenge(fault)) {
    expectPageFailure(value, fault);
    return;
  }
  expect(value).toMatchObject({
    observationDetail: "secondary-pending",
    sourceRaw: expect.stringContaining("notice:pending"),
    metadata: { readOutcome: { scope: "part", type: "unavailable" } },
  });
};

const checkedPages: readonly PageCase[] = [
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
      if (fault === "retry-after-empty") {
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
  ...sourceListingCases(
    "pl-kis",
    endpoint(/\/wyszukiwarka\/informacje\//u),
    zeroJson({ totalHits: 0, results: [] }),
    { crawl: 1, count: 1, reconciliation: 2 },
    "http-status",
  ).map((entry) =>
    entry.path === "pl-kis/crawl" && entry.zero !== "no-zero"
      ? {
          ...entry,
          zero: {
            ...entry.zero,
            accepted: {
              stopKind: "adapter_error",
              message: "eureka.mf.gov.pl: the search lists no document",
            },
          },
        }
      : entry,
  ),
  ...sourceListingCases(
    "pl-uodo",
    endpoint(/\/api\/documents\/search\/PublicDocument/u),
    zeroJson([]),
    { crawl: 1, count: 1 },
    "unreadable-payload",
  ),
  ...sourceListingCases(
    "pl-ncourt",
    endpoint(/\/ncourt-api\/judgements\?/u),
    ncourtZero,
    { crawl: 1, count: 1 },
    "http-status",
  ),
  ...APPROVED_RIS_KEYS.flatMap((key) =>
    sourceListingCases(
      key,
      endpoint(/\/ris\/api\/v2\.6\/Judikatur/u),
      risZero,
      { crawl: 1, count: key === "at-courts" ? 2 : 1 },
      "AdapterFetchError",
    ),
  ),
  ...sourceListingCases(
    "hu-bhgy",
    endpoint(/\/AnonimizaltHatarozat\/Search\?/u),
    zeroJson({ Success: true, Count: 0, List: [] }),
    { crawl: 14, count: 39 },
    "http-status",
  ),
  ...sourceListingCases(
    "br-tjdft",
    endpoint(/\/api\/v1\/pesquisa$/u),
    zeroJson({ hits: { value: 0 }, registros: [] }),
    { crawl: 1, count: 3 },
    "unreadable-payload",
  ),
  ...sourceListingCases(
    "br-tst",
    endpoint(/\/rest\/pesquisa-textual\/\d+\/\d+$/u),
    zeroJson({ totalRegistros: 0, registros: [] }),
    { crawl: 31, count: 1 },
    "unreadable-payload",
  ),
  ...sourceListingCases(
    "cz-uohs",
    endpoint(/\/opendata\/rozhodnuti\.jsonld$/u),
    zeroJson({ rozhodnutí: [] }),
    { crawl: 1, count: 1 },
    "unreadable-payload",
  ),
  ...sourceListingCases(
    "uk-fcl",
    endpoint(/\/atom\.xml\?/u),
    fclZero,
    { crawl: 17, count: 1 },
    "unreadable-payload",
  ),
  ...sourceListingCases(
    "eu-ecj",
    cellarSearch,
    sparqlZero,
    { crawl: 1, count: 1 },
    "http-status",
  ),
  enrolledPage(
    "eu-ecj/branch-notice",
    endpoint(/\/resource\/celex\//u),
    euEcjFixture({ allowPendingPart: true }).buildDecision,
    expectEuEcjBranchNoticeOutcome,
  ),
  ...sourceListingCases(
    "sk-us",
    dmsSearch,
    dmsZero,
    { crawl: 1, count: 1 },
    "AdapterFetchError",
  ).map((entry) => ({
    ...entry,
    requests: (fault: PublisherPageFault) =>
      isPublisherRefusalFault(fault) ? 1 : 2,
  })),
  reconciliation("sk-courts", skDay, zeroPage(slovakZero, emptyListing), DAY),
  {
    ...crawl("sk-courts", skDay, zeroPage(slovakZero), `frontier:${DAY}:0`),
    path: "sk-courts/frontier",
  },
  count(
    "sk-courts",
    endpoint(/\/rozhodnutie\?page=0&size=1$/u),
    zeroCount(slovakZero, "unreadable-payload"),
  ),
  reconciliation("cz-ns", nsSearch, zeroPage(nsZero, emptyListing), DAY),
  {
    path: "cz-ns/docket-search",
    matches: nsSearch,
    zero: zeroPage(nsZero, emptyListing),
    run: async () =>
      czNsAdapter.reconciliation.recapture.listLookup({
        slice: "29 Odo 231/2002",
        page: 0,
      }),
  },
  count(
    "cz-ns",
    endpoint(/\bReadViewEntries\b/u),
    zeroCount(dominoZero, "http-status"),
  ),
  {
    ...count("cz-nss", nssSearch, zeroCount(nssZero, "http-status")),
    prerequisite: nssPrerequisite,
  },
  {
    ...count(
      "cz-regional",
      ({ url }) => url.pathname.endsWith("/opendata/2020"),
      zeroCount(zeroJson([]), "http-status"),
    ),
    prerequisite: (request) =>
      regionalYear(request) ? Response.json([]) : undefined,
  },
  crawl("cz-isir", isirFeed, zeroPage(soapZero)),
  reconciliation("cz-isir", isirFeed, zeroPage(soapZero, emptyListing)),
  enrolledPage(
    "cz-ns/document",
    endpoint(/\/WebSearch\/[a-f0-9]+\?/iu),
    czNsFixture().buildDecision,
  ),
  enrolledPage(
    "cz-ns/print",
    endpoint(/\/WebPrint\/[a-f0-9]+\?/iu),
    czNsFixture().buildDecision,
  ),
  enrolledPage(
    "cz-nss/document",
    endpoint(/\/DokumentOriginal\/Html\//u),
    czNssFixture().buildDecision,
  ),
  enrolledPage(
    "cz-ns-sbirka/detail",
    endpoint(/\/sbirka\/18598\/$/u),
    czNsSbirkaFixture().buildDecision,
  ),
  enrolledPage(
    "pl-kis/detail",
    endpoint(/\/informacje\/\d+$/u),
    plKisFixture().buildDecision,
  ),
  enrolledPage(
    "pl-uokik/detail",
    endpoint(/\?OpenDocument&act=Decyzja$/u),
    plUokikFixture().buildDecision,
  ),
  enrolledPage(
    "pl-uokik/attachment",
    endpoint(/\/\$FILE\//u),
    plUokikFixture().buildDecision,
  ),
  enrolledPage(
    "pl-uodo/detail",
    endpoint(/\/api\/documents\/events\//u),
    plUodoFixture().buildDecision,
  ),
  enrolledPage(
    "br-tjdft/detail",
    endpoint(/\/api\/v1\/pesquisa$/u),
    brTjdftFixture().buildDecision,
  ),
  enrolledPage(
    "hu-bhgy/document",
    endpoint(/\/hatarozat-letoltes\//u),
    huBhgyFixture().buildDecision,
  ),
  enrolledPage(
    "sk-courts/detail",
    endpoint(/\/rozhodnutie\/[^/]+$/u),
    skCourtsFixture().buildDecision,
  ),
  enrolledPage(
    "sk-us/document",
    endpoint(/\/dms\/content$/u),
    skUsFixture().buildDecision,
  ),
  enrolledPage(
    "pl-ncourt/detail",
    endpoint(/\/judgement\/details\?/u),
    plNcourtFixture().buildDecision,
  ),
  enrolledPage(
    "pl-ncourt/document",
    endpoint(/\/judgement\/content\?/u),
    plNcourtFixture().buildDecision,
  ),
  // The archive supplies both the listing and the documents. There is no separate document request.
  crawl(
    "it-constitutional",
    endpoint(/CC_OpenPronunce_1956_1980\.zip$/u),
    "no-zero",
  ),
  reconciliation(
    "it-constitutional",
    endpoint(/CC_OpenPronunce_1956_1980\.zip$/u),
    "no-zero",
  ),
  enrolledPage("pl-nsa/crawl", shardRange, plNsaFixture().buildDecision),
  {
    ...reconciliation("pl-nsa", shardRange, "no-zero"),
    prerequisite: shardLocator,
  },
  crawl("cz-ns-sbirka", sbirkaIndex, "no-zero"),
  count(
    "cz-ns-sbirka",
    sbirkaIndex,
    zeroCount(() => new Response("<sitemapindex/>"), "AdapterFetchError"),
  ),
  {
    ...crawl("cz-ns-sbirka", sbirkaSitemap, zeroPage(sbirkaSitemapZero)),
    path: "cz-ns-sbirka/sitemap",
    prerequisite: sbirkaPrerequisite,
  },
  {
    ...count(
      "cz-ns-sbirka",
      sbirkaSitemap,
      zeroCount(sbirkaSitemapZero, "AdapterFetchError"),
    ),
    path: "cz-ns-sbirka/count-listing",
    prerequisite: sbirkaPrerequisite,
  },
  reconciliation("cz-ns-sbirka", endpoint(/\/year-collection\//u), "no-zero"),
  formexCase("xml", "application/xml"),
  formexCase("zip", "application/zip"),
  {
    ...crawl("es-tc-boe", boeSummary, zeroPage(noGazette)),
    prerequisite: (request) =>
      new URL(request.url).pathname === "/robots.txt"
        ? new Response(ES_TC_BOE_ROBOTS, {
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "Content-Length": String(Buffer.byteLength(ES_TC_BOE_ROBOTS)),
            },
          })
        : undefined,
  },
  {
    ...reconciliation(
      "es-tc-boe",
      boeSummary,
      zeroPage(noGazette, emptyListing),
    ),
    prerequisite: (request) =>
      new URL(request.url).pathname === "/robots.txt"
        ? new Response(ES_TC_BOE_ROBOTS, {
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "Content-Length": String(Buffer.byteLength(ES_TC_BOE_ROBOTS)),
            },
          })
        : undefined,
  },
  crawl("coe-echr", hudocListing, zeroPage(hudocZero)),
  reconciliation("coe-echr", hudocListing, zeroPage(hudocZero, emptyListing)),
];

const mayStoreListingOnly = (value: unknown): boolean => {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value["isListingOnly"] === true ||
    mayStoreListingOnly(value["decision"]) ||
    mayStoreListingOnly(value["listing"]) ||
    ["decisions", "unreadItems"].some((key) => {
      const entries = value[key];
      return Array.isArray(entries) && entries.some(mayStoreListingOnly);
    }) ||
    mayStoreListingOnly(value["orderedDocumentHold"])
  );
};

const expectHeldDetailDeclaration = (key: AdapterKey, value: unknown): void => {
  if (mayStoreListingOnly(value)) {
    expect(
      STAND_IN_LISTING_ONLY[key],
      `${key} returned a listing-only row`,
    ).toBe(true);
    expect(
      adapter(key).reconciliation.heldRequiresDetail,
      `${key} can store a listing-only row and must recheck its detail`,
    ).toBe(true);
  }
};

const pageErrorOf = (value: unknown) =>
  value instanceof AdapterFetchError &&
  value.cause instanceof PublisherPageError
    ? value.cause
    : value;

const expectPageFailure = (
  value: unknown,
  fault: PublisherPageFault,
  expectsJson = false,
): void => {
  const error = pageErrorOf(value);
  expect(error).toBeInstanceOf(PublisherPageError);
  const isInvalidJson = fault === "truncated-json" && expectsJson;
  if (isInvalidJson) {
    expect(value).toMatchObject({ stopKind: "adapter_error" });
    expect(error).toMatchObject({
      classification: "unusable",
      reason: "invalid-syntax",
    });
    return;
  }
  if (isChallenge(fault)) {
    expect(error).toMatchObject({ refusalScope: "source" });
  }
  const refused = isPublisherRefusalFault(fault);
  expect(value).toMatchObject({
    stopKind: refused ? "publisher_refusal" : "source_unreachable",
  });
  expect(error).toMatchObject({
    classification: refused ? "refusal" : "unavailable",
  });
};

const ADAPTER_SOURCE_ROOT =
  "apps/api/src/handlers/case-law/ingestion/adapters/";

const repository = new URL("../../../../../../../", import.meta.url);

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

test("publisher body reads must reach the shared owner", async () => {
  const issues: string[] = [];
  const cappedBodyCallers: string[] = [];
  for (const root of [ADAPTER_SOURCE_ROOT, "packages/case-law-adapters/src/"]) {
    const cwd = fileURLToPath(new URL(root, repository));
    for (const name of new Bun.Glob("**/*.ts").scanSync(cwd)) {
      if (name.endsWith(".test.ts") || name.startsWith("__fixtures__/")) {
        continue;
      }
      const file = `${root}${name}`;
      // These modules own bounded transport. Ingestion call sites are checked
      // below, including callers of the shared custom-cap body reader.
      if (
        file === "packages/case-law-adapters/src/publisher-read.ts" ||
        file === "packages/case-law-adapters/src/read-capped-publisher-bytes.ts"
      ) {
        continue;
      }
      const module = inspectPublisherModule(
        file,
        await Bun.file(new URL(file, repository)).text(),
      );
      for (const call of module.calls) {
        if (call.callee === "readCappedPublisherBytes") {
          cappedBodyCallers.push(file);
          if (!isRawReadChecked(module, call.functionScope)) {
            issues.push(`${file}: ${call.scope} → ${call.callee}`);
          }
        }
      }
      for (const read of module.rawReads) {
        if (!isPublisherBodyReadChecked(module, read)) {
          issues.push(`${file}: ${read.scope} → ${read.callee}`);
        }
      }
    }
  }
  expect(cappedBodyCallers.toSorted()).toEqual([
    "packages/case-law-adapters/src/pl-kis.ts",
    "packages/case-law-adapters/src/pl-ncourt.ts",
  ]);
  expect(issues.toSorted()).toEqual([]);
});

test("Cellar part requests only originate in the fenced adapter", async () => {
  const partOwner = `${ADAPTER_SOURCE_ROOT}eu-ecj.ts`;
  const senders: string[] = [];
  for (const root of [
    "apps/api/src/handlers/case-law/ingestion/",
    "apps/api/src/scripts/",
    "apps/api/scripts/",
    "packages/case-law-adapters/src/",
    "packages/case-law-ingestion-core/src/",
  ]) {
    const directory = fileURLToPath(new URL(root, repository));
    for (const name of new Bun.Glob("**/*.ts").scanSync(directory)) {
      if (name.endsWith(".test.ts") || name.includes("__fixtures__/")) {
        continue;
      }
      const path = `${root}${name}`;
      const text = await Bun.file(new URL(path, repository)).text();
      if (
        /notice=branch|type=fmx4|\/DOC_1\b|publications\.europa\.eu\/resource\/celex\//iu.test(
          text,
        )
      ) {
        senders.push(path);
      }
    }
  }
  expect(senders.toSorted()).toEqual([partOwner]);
  // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a census of who calls the two fetchers, so it must see calls no test makes
  const source = await Bun.file(new URL(partOwner, repository)).text();
  const module = inspectPublisherModule(partOwner, source);
  expect(
    module.calls
      .filter(
        ({ callee }) => callee === "fetchNotice" || callee === "fetchFormex",
      )
      .toSorted(
        (left, right) =>
          compareCodeUnit(left.scope, right.scope) ||
          compareCodeUnit(left.callee, right.callee),
      )
      .map(({ scope, callee }) => [scope, callee]),
  ).toEqual([
    ["readFormex", "fetchFormex"],
    ["readNotice", "fetchNotice"],
  ]);
  expect(source).not.toMatch(
    /export +(?:const|function) +fetch(?:Notice|Formex|DecisionsByCelex)\b/u,
  );
});

test("the raw body rule finds an unchecked consumer beside a checked reader", () => {
  const module = inspectPublisherModule(
    "example.ts",
    `import { readBodyText as raw } from "./publisher-read";
     const receive = (response) => raw(response);
     const checked = async (response) => readPublisherTextPage(await receive(response));
     const dropped = async (response) => (await receive(response)).value;
     const direct = (outcome) => outcome.value.arrayBuffer();
     const text = (outcome) => outcome.value.text();
     const json = (outcome) => outcome.value["json"]();
     const blob = (outcome) => outcome.value.blob();
     const bytes = (outcome) => outcome.value.bytes();
     const iterations = async (outcome) => {
       for await (const chunk of outcome.value.body) consume(chunk);
     };
     const archive = (zip) => zip.entries().map(async (entry) => [entry.path, await entry.bytes()] as const);
     const stream = (outcome) => {
       const body = outcome.value.body;
       return body.getReader();
     };`,
  );
  expect(module.rawReads.map(({ functionScope }) => functionScope)).toEqual([
    "receive",
    "direct",
    "text",
    "json",
    "blob",
    "bytes",
    "iterations",
    "stream",
  ]);
  expect(isRawReadChecked(module, "receive")).toBe(false);
  expect(isRawReadChecked(module, "direct")).toBe(false);
  expect(isRawReadChecked(module, "checked")).toBe(true);
});

test("the raw body rule rejects an empty answer that bypasses a later check", () => {
  const module = inspectPublisherModule(
    "example.ts",
    `const read = async (response) => {
       const bytes = await readCappedBytes(response.body, 1024);
       if (bytes.length === 0) return "settled";
       return readPublisherBytesPage({ body: bytes });
     };`,
  );
  const [unsettled] = module.rawReads;
  if (unsettled === undefined) {
    panic("The fixture did not find the raw read");
  }
  expect(isPublisherBodyReadChecked(module, unsettled)).toBe(false);
  const repaired = inspectPublisherModule(
    "example.ts",
    `const read = async (response) => {
       const bytes = await readCappedBytes(response.body, 1024);
       return readPublisherBytesPage({ body: bytes });
     };`,
  );
  const [classified] = repaired.rawReads;
  if (classified === undefined) {
    panic("The repaired fixture did not find the raw read");
  }
  expect(isPublisherBodyReadChecked(repaired, classified)).toBe(true);
});

test.each([
  [
    "null body before capture",
    `if (response.body === null) return "settled";
    const bytes = await readCappedBytes(response.body, 1024);
    return readPublisherBytesPage({ body: bytes });`,
  ],
  [
    "raw returned in a fast branch",
    `if (fast) return readBodyText(response);
    return readPublisherTextPage({ body: "other branch" });`,
  ],
  [
    "body read in the sibling of a checked branch",
    `if (fast) {
      const bytes = await readCappedBytes(response.body, 1024);
      log(bytes);
    } else {
      return readPublisherTextPage({ body: "other branch" });
    }`,
  ],
] as const)("the raw body rule rejects %s", (_name, text) => {
  const module = inspectPublisherModule(
    "example.ts",
    `const read = async (response, fast) => {${text}};`,
  );
  const [unsettled] = module.rawReads;
  if (unsettled === undefined) {
    panic("The fixture did not find the raw read");
  }
  expect(isPublisherBodyReadChecked(module, unsettled)).toBe(false);
});

type FullPageAllowance = {
  path: PagePath;
  reason: string;
  readers: readonly SourceReader[];
};

const UNCHECKED_PUBLISHER_PAGES: readonly FullPageAllowance[] = [];

type PartialPageAllowance = {
  path: PagePath;
  fault: PublisherPageFault;
  reason: string;
};

const UNCHECKED_PAGE_FAULTS: readonly PartialPageAllowance[] = [];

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
  expect(checked).toHaveLength(new Set(checked).size);
  expect(unchecked).toEqual([]);
  expect(checked).toEqual(
    expect.arrayContaining([
      "eu-ecj/manifestation",
      "cz-us/session",
      "cz-us/search-form",
      "cz-us/search-submit",
      "cz-us/count",
      "cz-us/document",
      "cz-us/detail",
      "cz-us/abstract",
    ]),
  );
  expect(unchecked.filter((path) => checked.includes(path))).toEqual([]);
  expect(UNCHECKED_PAGE_FAULTS).toEqual([]);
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

const newCanaryFixtures = [
  ["cz-ns", czNsFixture],
  ["cz-nss", czNssFixture],
  ["sk-us", skUsFixture],
] as const;

for (const [key, fixture] of newCanaryFixtures) {
  test(`${key} canary identifies a fully read decision from its stored listing`, async () => {
    const decision = await fixture().buildDecision();
    const id = decision.sourceDocumentId;
    const raw = decision.sourceRaw;
    expect(id).toBeDefined();
    expect(typeof raw).toBe("string");
    if (raw === undefined || id === undefined) {
      panic("Canary fixture failed to store its identity and envelope");
    }
    const listing = decodeSourceRawEnvelope(raw)?.["listing"];
    if (listing === undefined) {
      panic("Canary fixture has no stored listing");
    }
    const payload: unknown = JSON.parse(listing);
    if (!isRecord(payload)) {
      panic("Canary fixture did not store a listing record");
    }
    const identity = adapter(key).reconciliation.identityOfStoredListing;
    if (identity === undefined) {
      panic("Adapter did not declare a stored listing identity");
    }
    expect(identity(payload)).toBe(id);
    expect(identity({})).toBeUndefined();
  });
}

const originalSleep = Bun.sleep;
const fixtureDay = Date.parse("2026-12-04T12:00:00.000Z");
let fixtureTime = fixtureDay;
beforeEach(() => {
  resetPublisherGateFixtures();
  resetCzNssSessionForTests();
  fixtureTime = fixtureDay;
  setSystemTime(fixtureTime);
  Bun.sleep = async (ms) => {
    if (typeof ms === "number") {
      fixtureTime += ms;
      setSystemTime(fixtureTime);
    }
  };
});
afterEach(() => {
  Bun.sleep = originalSleep;
  setSystemTime();
});

test("the Hungarian count adds exactly one year probe after New Year", async () => {
  const fixture = CHECKED_PUBLISHER_PAGES.find(
    ({ path }) => path === "hu-bhgy/count",
  );
  if (fixture === undefined || fixture.zero === "no-zero") {
    panic("Missing Hungarian count fixture");
  }
  for (const [day, expected] of [
    ["2026-12-31T12:00:00Z", 39],
    ["2027-01-01T12:00:00Z", 40],
  ] as const) {
    resetPublisherGateFixtures();
    fixtureTime = Date.parse(day);
    setSystemTime(fixtureTime);
    const result = await runCheckedPageFixture(
      fixture,
      "unavailable",
      fixture.zero.response,
    );
    expect(result.unexpected).toEqual([]);
    expect(result.hits).toHaveLength(expected);
    expect(result.value).toMatchObject(fixture.zero.accepted);
  }
});

test("a heading on a sign-in form does not establish a collection entry", async () => {
  const fixture = CHECKED_PUBLISHER_PAGES.find(
    ({ path }) => path === "cz-ns-sbirka/detail",
  );
  if (fixture === undefined) {
    panic("Missing collection entry fixture");
  }
  const read = await runCheckedPageFixture(fixture, "challenge-body", () =>
    publisherHtml(
      '<html><body><h1>Sign in</h1><form><input type="password"></form></body></html>',
    ),
  );
  expect(read.hits).toHaveLength(1);
  expect(read.unexpected).toEqual([]);
  expect(read.value).toMatchObject({ stopKind: "publisher_refusal" });
  const error = pageErrorOf(read.value);
  expect(error).toBeInstanceOf(PublisherPageError);
  expect(error).toMatchObject({
    classification: "refusal",
    reason: "interstitial",
  });
});

const rejectedTitle =
  "<html><head><TiTle>  Request\n REJECTED </TiTle></head></html>";

test.each(["pl-uokik/crawl", "pl-uokik/detail"] as const)(
  "%s holds reconciliation until the deadline",
  async (path) => {
    const walk =
      CHECKED_PUBLISHER_PAGES.find((fixture) => fixture.path === path) ??
      panic("Missing view fixture");
    const listing = reconciliation("pl-uokik", uokikView, "no-zero", "2019");
    const refused = await runCheckedPageFixture(
      walk,
      "challenge-body",
      path === "pl-uokik/crawl"
        ? () => publisherHtml(rejectedTitle)
        : undefined,
    );
    expect(refused.hits).toHaveLength(1);
    expectPageFailure(refused.value, "challenge-body");
    const until = await readPublisherCooldown(
      ADAPTER_PUBLISHER_GATES["pl-uokik"],
    );
    if (until === null) {
      panic("Missing view hold");
    }
    fixtureTime = until - 1;
    setSystemTime(fixtureTime);
    const held = await runCheckedPageFixture(
      listing,
      "unavailable",
      dominoZero,
    );
    expect(held.hits).toHaveLength(0);
    expect(held.unexpected).toEqual([]);
    expect(held.value).toMatchObject({ stopKind: "publisher_refusal" });
    fixtureTime = until;
    setSystemTime(fixtureTime);
    const resumed = await runCheckedPageFixture(
      listing,
      "unavailable",
      dominoZero,
    );
    expect(resumed.hits).toHaveLength(1);
    expect(resumed.unexpected).toEqual([]);
    expect(resumed.value).toMatchObject(emptyListing);
  },
);

test("the registered decision XML reader stores its own refusal deadline", async () => {
  const fixture = CHECKED_PUBLISHER_PAGES.find(
    ({ path }) => path === "pl-uodo/detail",
  );
  if (fixture === undefined) {
    panic("Missing decision XML fixture");
  }
  const held = await runCheckedPageFixture(fixture, "retry-after-empty");
  expect(held.hits).toHaveLength(1);
  expect(held.unexpected).toEqual([]);
  expectPageFailure(held.value, "retry-after-empty");
  expect(await readPublisherCooldown("uodo-gov-pl")).toBe(fixtureTime + 60_000);
});

const INVALID_JSON_PATHS = new Set<PagePath>([
  "pl-kis/detail",
  "eu-ecj/crawl",
  "eu-ecj/reconciliation",
  "sk-us/crawl",
  "sk-us/reconciliation",
  "sk-us/document",
  "sk-courts/reconciliation",
  "sk-courts/frontier",
  "sk-courts/detail",
  "br-tjdft/detail",
  "pl-kis/crawl",
  "pl-kis/reconciliation",
  "pl-uodo/crawl",
  "pl-uodo/reconciliation",
  "hu-bhgy/crawl",
  "hu-bhgy/reconciliation",
  "br-tjdft/crawl",
  "br-tjdft/reconciliation",
  "br-tst/crawl",
  "br-tst/reconciliation",
  "cz-uohs/crawl",
  "cz-uohs/reconciliation",
  ...APPROVED_RIS_KEYS.flatMap((key): PagePath[] => [
    `${key}/crawl`,
    `${key}/reconciliation`,
  ]),
  "at-findok/crawl",
  "at-findok/reconciliation",
  "es-tc-boe/crawl",
  "es-tc-boe/reconciliation",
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

const isirListingForHold = await Bun.file(
  new URL("__fixtures__/cz-isir-feed-page.xml", import.meta.url),
).text();

// Whether a stand-in can derive a listing-only row, including a held row
// that the ingestion canary can later release.
const STAND_IN_LISTING_ONLY = {
  "at-asylgh": true,
  "at-bks": true,
  "at-bvwg": true,
  "at-courts": true,
  "at-findok": true,
  "at-lvwg": true,
  "at-ubas": true,
  "at-umse": true,
  "at-uvs": true,
  "at-verg": true,
  "it-constitutional": false,
  "at-vfgh": true,
  "at-vwgh": true,
  "br-tjdft": true,
  "br-tst": false,
  "es-tc-boe": true,
  "coe-echr": false,
  "cz-isir": true,
  "cz-ns": true,
  "cz-ns-sbirka": true,
  "cz-nss": true,
  "cz-regional": true,
  "cz-uohs": true,
  "cz-us": true,
  "eu-ecj": true,
  "hu-bhgy": true,
  "pl-courts": false,
  "pl-kio": true,
  "pl-kis": false,
  "pl-ncourt": false,
  "pl-nsa": false,
  "pl-sn": false,
  "pl-tk": true,
  "pl-uodo": false,
  "pl-uokik": false,
  "sk-courts": true,
  "sk-us": true,
  "uk-fcl": false,
} as const satisfies Record<AdapterKey, boolean>;

const recordedCensusHtml = async (path: string): Promise<string> => {
  const file = Bun.file(new URL(path, import.meta.url));
  return path.endsWith(".gz")
    ? new TextDecoder().decode(Bun.gunzipSync(await file.bytes()))
    : await file.text();
};

const recordedCensusRecord = async (
  path: string,
): Promise<Record<string, unknown>> => {
  const record: unknown = JSON.parse(await recordedCensusHtml(path));
  return isRecord(record) ? record : panic(`Expected an object in ${path}`);
};

const capturedRows = (record: unknown, key: string): readonly unknown[] => {
  const rows = isRecord(record) ? record[key] : undefined;
  return Array.isArray(rows) ? rows : panic(`Recording has no ${key} rows`);
};

const [brListing, regionalListing, uohsListing, huListing, skPage] =
  await Promise.all([
    recordedCensusRecord("__fixtures__/br-tjdft-listing-acordaos.json.gz"),
    recordedCensusRecord("__fixtures__/cz-regional-listing.json.gz"),
    recordedCensusRecord("__fixtures__/cz-uohs-listing-excerpt.json"),
    recordedCensusRecord("__fixtures__/hu-bhgy-listing-2000-gazdasagi.json"),
    recordedCensusRecord("__fixtures__/sk-courts-page.json.gz"),
  ]);
const skStored = capturedRows(skPage["page"], "decisions").at(0);
const skEnvelope: unknown =
  isRecord(skStored) && typeof skStored["sourceRaw"] === "string"
    ? JSON.parse(skStored["sourceRaw"])
    : undefined;
const skListing =
  isRecord(skEnvelope) && isRecord(skEnvelope["listItem"])
    ? skEnvelope["listItem"]
    : panic("The Slovak court recording has no listing");
const brSearch = endpoint(/\/api\/v1\/pesquisa$/u);
const regionalListingPath = endpoint(/\/api\/opendata\//u);
const uohsExport = endpoint(/\/opendata\/rozhodnuti\.jsonld$/u);
const huSearch = endpoint(/\/AnonimizaltHatarozat\/Search\?/u);
const [
  kioListingBeforeDetail,
  tkPrintBeforeCase,
  skUsListingBeforeDetail,
  nssDetailBeforeDocument,
] = await Promise.all([
  recordedCensusHtml("__fixtures__/pl-kio-listing-2025-09-01-p1.html"),
  recordedCensusHtml("__fixtures__/pl-tk-listing-merits-page-0.html.gz"),
  recordedCensusHtml("__fixtures__/sk-us-listing.json.gz"),
  recordedCensusHtml("__fixtures__/cz-nss-publisher-field-excerpt.html"),
]);

const [
  saosCrawlBody,
  kisCrawlBody,
  snCrawlBody,
  ncourtCrawlBody,
  uodoCrawlBody,
  uokikCrawlBody,
  fclCrawlBody,
] = await Promise.all([
  recordedCensusHtml("__fixtures__/pl-courts-dump-day.json.gz"),
  recordedCensusHtml("__fixtures__/pl-kis-listing-01-ind-2008.json"),
  recordedCensusHtml("__fixtures__/pl-sn-listing-2016-06-22.json"),
  recordedCensusHtml("__fixtures__/pl-ncourt-listing-day.xml"),
  recordedCensusHtml("__fixtures__/pl-uodo-listing-2023.json.gz"),
  recordedCensusHtml("__fixtures__/pl-uokik-view-2011.json.gz"),
  recordedCensusHtml("__fixtures__/uk-fcl.atom.xml"),
]);

const oneJsonRow = (body: string, key: string) => {
  const parsed: unknown = JSON.parse(body);
  return isRecord(parsed)
    ? { ...parsed, [key]: capturedRows(parsed, key).slice(0, 1) }
    : panic(`Expected a recorded ${key} envelope`);
};

const uodoRows: unknown = JSON.parse(uodoCrawlBody);
const uodoDecision = Array.isArray(uodoRows)
  ? uodoRows.find(
      (row: unknown) =>
        isRecord(row) &&
        row["refid"] === "urn:ndoc:gov:pl:uodo:2022:dkn_5131_45",
    )
  : undefined;
if (uodoDecision === undefined) {
  panic("Expected the recorded privacy decision listing");
}
const snEnvelope: unknown = JSON.parse(snCrawlBody);
const snAnswer = capturedRows(snEnvelope, "data").at(0);
const plNcourtEntry =
  /<judgement>[\s\S]+?<\/judgement>/u.exec(ncourtCrawlBody)?.[0] ??
  panic("Expected a recorded common-court listing entry");
const plUokikEntry =
  capturedRows(JSON.parse(uokikCrawlBody), "viewentry").find(
    (row) =>
      isRecord(row) && row["@unid"] === "2520D55B0F17A317C1257EC6007B9773",
  ) ?? panic("Expected the recorded competition decision listing");

const nalusCapture = await recordedCensusRecord(
  "__fixtures__/cz-us-page.json.gz",
);
const nalusDecision = capturedRows(nalusCapture["page"], "decisions").at(0);
const nalusRaw: unknown =
  isRecord(nalusDecision) && typeof nalusDecision["sourceRaw"] === "string"
    ? JSON.parse(nalusDecision["sourceRaw"])
    : undefined;
const nalusListingRow =
  isRecord(nalusRaw) && typeof nalusRaw["listingHtml"] === "string"
    ? nalusRaw["listingHtml"]
    : panic("Expected the recorded NALUS listing row");
const [nalusCard, nalusAbstract] = await Promise.all([
  recordedCensusHtml("__fixtures__/cz-us-record-card.html.gz"),
  recordedCensusHtml("__fixtures__/cz-us-abstract-i-us-549-2000.html.gz"),
]);
const nalusSearchForm = `<form><input id="__VIEWSTATE" value="view-state" />
  <input id="__VIEWSTATEGENERATOR" value="generator" />
  <input id="__EVENTVALIDATION" value="validation" />
  <select name="ctl00$MainContent$resultsPageSize" id="ctl00_MainContent_resultsPageSize">
  <option selected value="20">20</option><option value="80">80</option></select></form>`;

const nalusPrerequisite = ({
  url,
  method,
}: PageRequest): Response | undefined => {
  if (url.pathname === "/Search/Search.aspx") {
    return method === "POST"
      ? new Response(null, {
          status: 302,
          headers: { Location: "/Search/Results.aspx" },
        })
      : new Response(nalusSearchForm, {
          headers: { "Set-Cookie": "ASP.NET_SessionId=test-session; Path=/" },
        });
  }
  if (url.pathname === "/Search/Results.aspx") {
    return publisherHtml(
      `<html><body>Výsledky 1 - 1 z celkem 1<table>${nalusListingRow}</table></body></html>`,
    );
  }
  if (url.pathname === "/Search/GetText.aspx") {
    return publisherHtml("<html><body><p>Rozsudek</p></body></html>");
  }
  if (url.pathname === "/Search/ResultDetail.aspx") {
    return publisherHtml(nalusCard);
  }
  if (url.pathname === "/Search/GetAbstract.aspx") {
    return publisherHtml(nalusAbstract);
  }
  return undefined;
};

const risFixtureId = (row: unknown): string => {
  const data = isRecord(row) ? row["Data"] : undefined;
  const metadata = isRecord(data) ? data["Metadaten"] : undefined;
  const technical = isRecord(metadata) ? metadata["Technisch"] : undefined;
  return isRecord(technical) && typeof technical["ID"] === "string"
    ? technical["ID"]
    : panic("Expected the RIS fixture identity");
};

const hudocRecordedPair = await recordedCensusRecord(
  "__fixtures__/coe-echr/pair.json",
);
const hudocEnglishRow =
  capturedRows(hudocRecordedPair, "results").find(
    (row) =>
      isRecord(row) &&
      isRecord(row["columns"]) &&
      row["columns"]["itemid"] === "001-181821",
  ) ?? panic("Expected the recorded HUDOC listing expression");

const expectUnreadAtRisListings =
  (firstId: string, secondId: string) => (value: unknown) => {
    expect(value).toMatchObject({
      unreadItems: [
        { listing: { isListingOnly: true, sourceDocumentId: firstId } },
        { listing: { isListingOnly: true, sourceDocumentId: secondId } },
      ],
    });
  };

const nalusForm = ({ url, method }: PageRequest) =>
  url.pathname === "/Search/Search.aspx" && method === "GET";
const nalusSubmit = ({ url, method }: PageRequest) =>
  url.pathname === "/Search/Search.aspx" && method === "POST";
const nalusResults = endpoint(/\/Search\/Results\.aspx/u);
const nalusSearchFailure = (value: unknown, fault: PublisherPageFault) => {
  if (isPublisherRefusalFault(fault)) {
    expectPageFailure(value, fault);
  } else {
    expect(value).toBeInstanceOf(Error);
    expect(value).toMatchObject({ message: expect.stringContaining("NALUS") });
  }
};
const nalusCrawl = (
  path: PagePath,
  matches: CheckedPageFixture["matches"],
  expectOutcome: NonNullable<PageCase["expectOutcome"]> = nalusSearchFailure,
): PageCase => ({
  ...crawl(
    "cz-us",
    matches,
    "no-zero",
    "search:historical:2026-06-10:1993:collect:0:0:-",
  ),
  path,
  prerequisite: nalusPrerequisite,
  expectOutcome,
});

const expectNalusSession = (value: unknown, fault: PublisherPageFault) => {
  if (isPublisherRefusalFault(fault)) {
    expectPageFailure(value, fault);
  } else {
    expect(value).toMatchObject({
      sourceDocumentId: "nalus-record:900026",
      fulltext: expect.stringContaining("Ústavní soud rozhodl"),
    });
  }
};

const nalusListingOnly = (value: unknown, fault: PublisherPageFault) => {
  if (isPublisherRefusalFault(fault)) {
    expectPageFailure(value, fault);
  } else {
    expect(value).toMatchObject({
      decisions: [
        { isListingOnly: true, sourceDocumentId: "nalus-record:56652" },
      ],
    });
  }
};
const nalusDocument = nalusCrawl(
  "cz-us/document",
  endpoint(/\/Search\/GetText\.aspx/u),
  nalusListingOnly,
);

const CHECKED_PUBLISHER_PAGES: readonly PageCase[] = [
  ...checkedPages,
  {
    path: "eu-ecj/manifestation",
    zero: "no-zero",
    matches: endpoint(/\/resource\/cellar\//u),
    prerequisite: (request) =>
      cellarSearch(request)
        ? Response.json({ results: { bindings: [EU_ECJ_BINDING] } })
        : undefined,
    run: async () =>
      await adapter("eu-ecj").reconciliation.buildDecision({
        celex: EU_ECJ_BINDING.celex.value,
        language: "EN",
      }),
    requests: (fault) => (isPublisherRefusalFault(fault) ? 1 : 4),
    expectOutcome: (value, fault) => {
      if (isPublisherRefusalFault(fault)) {
        expectPageFailure(value, fault);
      } else {
        expect(value).toMatchObject({ type: "detail-unavailable" });
      }
    },
  },
  enrolledPage(
    "cz-us/session",
    nalusForm,
    czUsFixture().buildDecision,
    expectNalusSession,
  ),
  nalusDocument,
  nalusCrawl(
    "cz-us/detail",
    endpoint(/\/Search\/ResultDetail\.aspx/u),
    nalusListingOnly,
  ),
  nalusCrawl(
    "cz-us/abstract",
    endpoint(/\/Search\/GetAbstract\.aspx/u),
    nalusListingOnly,
  ),
  nalusCrawl("cz-us/crawl", nalusResults),
  nalusCrawl("cz-us/search-form", nalusForm),
  nalusCrawl("cz-us/search-submit", nalusSubmit),
  ...(
    [
      ["reconciliation", nalusResults],
      ["reconciliation-search-form", nalusForm],
      ["reconciliation-search-submit", nalusSubmit],
    ] as const
  ).map(([stage, matches]): PageCase => ({
    ...reconciliation("cz-us", matches, "no-zero"),
    expectOutcome: nalusSearchFailure,
    path: `cz-us/${stage}`,
    prerequisite: nalusPrerequisite,
  })),
  ...(
    [
      ["count", nalusResults],
      ["count-search-form", nalusForm],
      ["count-search-submit", nalusSubmit],
    ] as const
  ).map(([stage, matches]): PageCase => ({
    ...count("cz-us", matches, "no-zero"),
    path: `cz-us/${stage}`,
    prerequisite: nalusPrerequisite,
  })),
];

const listingOnlyCrawlFixtures: readonly PageCase[] = [
  {
    ...crawl(
      "es-tc-boe",
      endpoint(/^\/diario_boe\/txt\.php\?/u),
      "no-zero",
      "2025-07-14",
    ),
    path: "es-tc-boe/document",
    prerequisite: (request) => {
      if (new URL(request.url).pathname === "/robots.txt") {
        return new Response(ES_TC_BOE_ROBOTS, {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": String(Buffer.byteLength(ES_TC_BOE_ROBOTS)),
          },
        });
      }
      return boeSummary(request) ? Response.json(ES_TC_BOE_SUMMARY) : undefined;
    },
  },
  {
    path: "coe-echr/document",
    zero: "no-zero",
    matches: endpoint(/^\/app\/conversion\/docx\?/u),
    run: async () =>
      await adapter("coe-echr").reconciliation.buildDecision(hudocEnglishRow),
    expectOutcome: (value) =>
      expect(value).toMatchObject({ stopKind: "source_unreachable" }),
  },
  {
    // TST supplies the record and document in one response. A stand-in
    // cannot reach its record-level quarantine builder.
    ...crawl(
      "br-tst",
      endpoint(/\/rest\/pesquisa-textual\/\d+\/\d+$/u),
      "no-zero",
    ),
    path: "br-tst/document",
    expectOutcome: expectPageFailure,
  },
  {
    ...crawl("pl-courts", endpoint(/\/api\/judgments\/\d+$/u), "no-zero"),
    path: "pl-courts/document",
    prerequisite: (request) =>
      saosDump(request)
        ? Response.json(oneJsonRow(saosCrawlBody, "items"))
        : undefined,
  },
  {
    ...crawl(
      "pl-kis",
      endpoint(/\/informacje\/\d+$/u),
      "no-zero",
      "sweep|999999|2008-03|0",
    ),
    path: "pl-kis/detail",
    prerequisite: (request) =>
      endpoint(/\/wyszukiwarka\/informacje\//u)(request)
        ? Response.json({
            ...oneJsonRow(kisCrawlBody, "results"),
            totalHits: 1,
          })
        : undefined,
  },
  {
    ...crawl("pl-ncourt", endpoint(/\/judgement\/details\?/u), "no-zero"),
    path: "pl-ncourt/detail",
    prerequisite: (request) =>
      endpoint(/\/ncourt-api\/judgements\?/u)(request)
        ? new Response(
            `<judgements total="1" results="1" offset="0" limit="10">${plNcourtEntry}</judgements>`,
            { headers: { "content-type": "text/xml" } },
          )
        : undefined,
  },
  // The archive supplies both the listing and the documents. There is no separate document request.
  crawl(
    "it-constitutional",
    endpoint(/CC_OpenPronunce_1956_1980\.zip$/u),
    "no-zero",
  ),
  {
    // The requested shard range contains the text and listing together.
    ...crawl("pl-nsa", shardRange, "no-zero"),
    path: "pl-nsa/crawl",
    prerequisite: shardLocator,
  },
  {
    ...crawl(
      "pl-sn",
      ({ url }) => url.searchParams.get("task") === "detailsOrzeczenie",
      "no-zero",
      "2016-06:0",
    ),
    path: "pl-sn/detail",
    prerequisite: (request) =>
      snSearch(request)
        ? Response.json({
            success: true,
            data: [
              {
                success: true,
                data: capturedRows(snAnswer, "data").slice(0, 1),
              },
            ],
          })
        : undefined,
  },
  {
    ...crawl("pl-uodo", endpoint(/\/api\/documents\/events\//u), "no-zero"),
    path: "pl-uodo/detail",
    prerequisite: (request) =>
      endpoint(/\/api\/documents\/search\/PublicDocument/u)(request)
        ? Response.json([uodoDecision])
        : undefined,
  },
  {
    ...crawl("pl-uokik", endpoint(/\?OpenDocument&act=Decyzja$/u), "no-zero"),
    path: "pl-uokik/detail",
    expectOutcome: expectPageFailure,
    prerequisite: (request) =>
      uokikView(request)
        ? Response.json({
            "@toplevelentries": "1",
            viewentry: [
              { ...plUokikEntry, "@position": "1", "@siblings": "1" },
            ],
          })
        : undefined,
  },
  {
    // The local Atom envelope is synthetic. It establishes the crawl's
    // response to this document fault without certifying a publisher answer.
    ...crawl("uk-fcl", endpoint(/\/data\.xml$/u), "no-zero"),
    path: "uk-fcl/document",
    prerequisite: (request) =>
      endpoint(/\/atom\.xml\?/u)(request)
        ? new Response(fclCrawlBody, {
            headers: { "content-type": "application/atom+xml" },
          })
        : undefined,
  },

  {
    ...crawl(
      "br-tjdft",
      (request) =>
        brSearch(request) && request.body?.includes('"campo":"uuid"') === true,
      "no-zero",
    ),
    path: "br-tjdft/detail",
    prerequisite: (request) =>
      brSearch(request)
        ? Response.json({
            hits: { value: 1 },
            registros: capturedRows(brListing, "registros").slice(0, 1),
          })
        : undefined,
  },
  {
    ...crawl(
      "cz-regional",
      endpoint(/\/api\/finaldoc\//u),
      "no-zero",
      "2025-06-11:0",
    ),
    path: "cz-regional/document",
    prerequisite: (request) =>
      regionalListingPath(request)
        ? Response.json({
            ...regionalListing,
            items: capturedRows(regionalListing, "items").slice(0, 1),
            totalPages: 1,
          })
        : undefined,
  },
  {
    ...crawl(
      "cz-uohs",
      endpoint(/\/download\/sbirky_rozhodnuti\/dokumenty\//u),
      "no-zero",
    ),
    path: "cz-uohs/document",
    prerequisite: (request) =>
      uohsExport(request)
        ? Response.json({
            ...uohsListing,
            rozhodnutí: capturedRows(uohsListing, "rozhodnutí").slice(0, 1),
          })
        : undefined,
  },
  {
    ...crawl(
      "hu-bhgy",
      endpoint(/\/hatarozat-letoltes\//u),
      "no-zero",
      "tip|head|2020-09-29T14:37:32+02:00",
    ),
    path: "hu-bhgy/document",
    prerequisite: (request) =>
      huSearch(request)
        ? Response.json({
            ...huListing,
            Count: 1,
            List: capturedRows(huListing, "List").slice(0, 1),
          })
        : undefined,
  },
  {
    ...crawl(
      "sk-courts",
      endpoint(/\/rozhodnutie\/[^/]+$/u),
      "no-zero",
      `frontier:${DAY}:0`,
    ),
    path: "sk-courts/detail",
    prerequisite: (request) => {
      if (skDay(request)) {
        return Response.json({ rozhodnutieList: [skListing], numFound: 1 });
      }
      return /\/sud\/sud_\d+$/u.test(request.url.pathname)
        ? new Response(null, { status: 404 })
        : undefined;
    },
  },
  {
    ...crawl("cz-ns", endpoint(/\/WebSearch\/[a-f0-9]+\?/iu), "no-zero", "1"),
    path: "cz-ns/document",
    prerequisite: ({ url }) =>
      url.searchParams.has("ReadViewEntries")
        ? Response.json({
            "@toplevelentries": "1",
            viewentry: [
              {
                "@unid": "137FECBC92321C61C1258E27004D2ECB",
                entrydata: [
                  { "@name": "znacka", text: { "0": "29 Odo 231/2002" } },
                ],
              },
            ],
          })
        : undefined,
  },
  {
    ...crawl(
      "cz-nss",
      endpoint(/\/DokumentOriginal\/Html\//u),
      "no-zero",
      `${DAY}:0`,
    ),
    path: "cz-nss/document",
    prerequisite: (request) =>
      nssPrerequisite(request) ??
      (request.url.pathname.startsWith("/DokumentDetail/Index/")
        ? publisherHtml(nssDetailBeforeDocument)
        : undefined),
  },
  {
    ...crawl("pl-kio", kioDetail, "no-zero", "2025-09:0+0"),
    path: "pl-kio/detail",
    prerequisite: (request) =>
      kioList(request) ? publisherHtml(kioListingBeforeDetail) : undefined,
  },
  {
    ...crawl("pl-tk", endpoint(/\/ipo\/Sprawa\?/u), "no-zero", "merits:0,0,0"),
    path: "pl-tk/case",
    prerequisite: (request) =>
      tkPrerequisite(request) ??
      (tkListing(request) ? publisherHtml(tkPrintBeforeCase) : undefined),
  },
  {
    ...crawl("sk-us", endpoint(/\/dms\/content$/u), "no-zero", "2022:0"),
    path: "sk-us/document",
    prerequisite: (request) => {
      if (dmsSearch(request)) {
        return new Response(skUsListingBeforeDetail, {
          headers: { "content-type": "application/json" },
        });
      }
      return request.url.pathname.includes("/codelist")
        ? Response.json({ codelist: {} })
        : undefined;
    },
  },
  {
    ...crawl(
      "eu-ecj",
      endpoint(/\/resource\/celex\//u),
      "no-zero",
      EU_ECJ_BINDING.date.value,
    ),
    path: "eu-ecj/branch-notice",
    prerequisite: (request) => {
      if (cellarSearch(request)) {
        return Response.json({ results: { bindings: [EU_ECJ_BINDING] } });
      }
      return request.url.pathname.includes("/resource/cellar/")
        ? new Response(`<html><body><!--${" ".repeat(150)}--></body></html>`, {
            headers: { "content-type": "application/xhtml+xml" },
          })
        : undefined;
    },
  },
  {
    ...crawl(
      "cz-isir",
      endpoint(/\/doc\/Document\?idDokument=/u),
      "no-zero",
      CZ_ISIR_FIXTURE_CURSOR,
    ),
    path: "cz-isir/document",
    prerequisite: ({ url }) =>
      url.href === CZ_ISIR_FEED_URL
        ? new Response(isirListingForHold, {
            headers: { "content-type": "text/xml" },
          })
        : undefined,
    requests: () => 2,
    expectOutcome: (value) =>
      expect(value).toMatchObject({
        unreadItems: [
          { listing: { isListingOnly: true, sourceDocumentId: "65350048" } },
          { listing: { isListingOnly: true, sourceDocumentId: "81161847" } },
        ],
      }),
  },
  ...APPROVED_RIS_KEYS.map((key): PageCase => {
    const first = atRisListingItem(key);
    const firstId = risFixtureId(first);
    const secondId = `${firstId.slice(0, -1)}1`;
    return {
      ...crawl(key, endpoint(/\/Dokumente\/.*\.xml$/u), "no-zero"),
      path: `${key}/document`,
      prerequisite: ({ url }) =>
        url.pathname === "/ris/api/v2.6/Judikatur"
          ? Response.json({
              OgdSearchResult: {
                OgdDocumentResults: {
                  Hits: {
                    "@pageNumber": "1",
                    "@pageSize": "100",
                    "#text": "2",
                  },
                  OgdDocumentReference: [
                    first,
                    atRisListingItem(key, secondId),
                  ],
                },
              },
            })
          : undefined,
      requests: () => 2,
      expectOutcome: expectUnreadAtRisListings(firstId, secondId),
    };
  }),
  {
    ...crawl("cz-ns-sbirka", endpoint(/\/sbirka\/18598\/$/u), "no-zero"),
    path: "cz-ns-sbirka/document",
    prerequisite: (request) =>
      sbirkaPrerequisite(request) ??
      (sbirkaSitemap(request)
        ? new Response(
            `<urlset><url><loc>${request.url.origin}/sbirka/18598/</loc><lastmod>2026-06-10T00:00:00Z</lastmod></url></urlset>`,
          )
        : undefined),
  },
  nalusDocument,
  {
    ...crawl("at-findok", endpoint(/\.zip$/u), "no-zero"),
    path: "at-findok/document",
    prerequisite: (request) =>
      findokManifest(request)
        ? new Response(Bun.gzipSync(AT_FINDOK_MANIFEST))
        : undefined,
  },
];

const standInCasesBySource = new Map(
  listAdapters().map(({ key }) => [
    key,
    listingOnlyCrawlFixtures.filter(({ path }) => path.startsWith(`${key}/`)),
  ]),
);
test("the listing-only census declares and drives every registered adapter", () => {
  expect(Object.keys(STAND_IN_LISTING_ONLY).toSorted()).toEqual(
    [...standInCasesBySource.keys()].toSorted(),
  );
  expect(
    [...standInCasesBySource.values()].filter(
      (fixtures) => fixtures.length > 0,
    ),
  ).toHaveLength(listAdapters().length);
});

for (const [key, fixtures] of standInCasesBySource) {
  test(`${key} / listing-only stand-in contract`, async () => {
    expect(fixtures.length).toBeGreaterThan(0);
    const listingOnly: string[] = [];
    for (const fixture of fixtures) {
      resetPublisherGateFixtures();
      resetCzNssSessionForTests();
      const { hits, unexpected, value } = await runCheckedPageFixture(
        fixture,
        "unavailable",
      );
      expect(
        unexpected.map(({ url }) => url.pathname),
        fixture.path,
      ).toEqual([]);
      expect(hits, fixture.path).toHaveLength(
        fixture.requests?.("unavailable") ?? 1,
      );
      fixture.expectOutcome?.(value, "unavailable");
      if (mayStoreListingOnly(value)) {
        listingOnly.push(fixture.path);
      }
    }
    expect(
      listingOnly.length > 0,
      `observed listing-only after: ${listingOnly.join(", ") || "no reader"}`,
    ).toBe(STAND_IN_LISTING_ONLY[key]);
    if (STAND_IN_LISTING_ONLY[key]) {
      expect(adapter(key).reconciliation.heldRequiresDetail).toBe(true);
    }
  });
}

for (const fixture of CHECKED_PUBLISHER_PAGES) {
  const registered = listAdapters().find(({ key }) =>
    fixture.path.startsWith(`${key}/`),
  );
  if (registered === undefined) {
    panic("Census fixture has no registered source");
  }
  for (const fault of PUBLISHER_PAGE_FAULTS) {
    test(`${fixture.path} / ${fault}`, async () => {
      const { value, hits, unexpected, following } =
        await runCheckedPageFixture(fixture, fault);
      expect(unexpected).toEqual([]);
      expect(hits).toHaveLength(fixture.requests?.(fault) ?? 1);
      expectHeldDetailDeclaration(registered.key, value);
      const gate = ADAPTER_PUBLISHER_GATES[registered.key];
      if (isChallenge(fault)) {
        expect(following, fixture.path).toEqual([]);
      }
      if (isPublisherRefusalFault(fault) && !isExclusivePublisherGate(gate)) {
        expect(await readPublisherCooldown(gate), fixture.path).not.toBeNull();
      }
      if (fixture.expectOutcome !== undefined) {
        fixture.expectOutcome(value, fault);
      } else {
        expectPageFailure(value, fault, INVALID_JSON_PATHS.has(fixture.path));
      }
    });
  }
}

test.each(
  CHECKED_PUBLISHER_PAGES.filter(({ path }) => path.endsWith("/count")),
)("$path / forbidden refuses the source", async (fixture) => {
  const { hits, value } = await runCheckedPageFixture(
    fixture,
    "unavailable",
    () => new Response(null, { status: 403 }),
  );
  expect(hits.length).toBeGreaterThan(0);
  expect(value).toMatchObject({
    type: "probe-failed",
    refusal: { stopKind: "publisher_refusal" },
  });
});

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

const refusalCases = [...CHECKED_PUBLISHER_PAGES, ...listingOnlyCrawlFixtures];
test("every registered adapter exercises listing and document refusals", () => {
  const keys = listAdapters()
    .map(({ key }) => key)
    .toSorted();
  for (const mode of ["crawl", "reconciliation"] as const) {
    expect(
      [
        ...new Set(
          refusalCases
            .filter(({ path }) => path.endsWith(`/${mode}`))
            .map(({ path }) => path.slice(0, path.indexOf("/"))),
        ),
      ].toSorted(compareCodeUnit),
    ).toEqual(keys);
  }
  expect(
    [...standInCasesBySource]
      .filter(([, cases]) => cases.length > 0)
      .map(([key]) => key)
      .toSorted(),
  ).toEqual(keys);
  const checked = CHECKED_PUBLISHER_PAGES.map(({ path }) => path);
  expect(new Set(checked).size).toBe(checked.length);
});
const runExclusiveFixture = async (run: () => Promise<void>) => {
  fixtureTime = Date.parse("2026-01-01T11:00:00Z");
  setSystemTime(fixtureTime);
  const store = publisherGateRedisFixture(() => fixtureTime);
  await withPublisherGateFixture(
    {
      redis: () => store.redis,
      now: () => fixtureTime,
      sleep: async (ms) => {
        fixtureTime += ms;
        setSystemTime(fixtureTime);
      },
    },
    run,
  );
};
for (const [index, fixture] of refusalCases.entries()) {
  test(`title refusal ${index} ${fixture.path}`, async () => {
    const key =
      listAdapters().find((source) => fixture.path.startsWith(`${source.key}/`))
        ?.key ?? panic("Unknown fixture");
    const gate = ADAPTER_PUBLISHER_GATES[key];
    const run = async () => {
      const { hits, unexpected, following, value } =
        await runCheckedPageFixture(fixture, "challenge-body", () =>
          publisherHtml(
            "<head><title>Request Rejected</title></head><body><p>Request Rejected</p></body>",
          ),
        );
      expect(hits.length).toBe(1);
      expect(unexpected.length).toBe(0);
      expect(following.length).toBe(0);
      expect(await readPublisherCooldown(gate)).not.toBeNull();
      if (fixture.path.includes("/count")) {
        expect(value).toMatchObject({
          type: "probe-failed",
          refusal: { stopKind: "publisher_refusal" },
        });
      } else {
        // Only an error may cross the adapter boundary. Even a listing-only
        // decision could replace the stored text during a refresh.
        expect(value).toBeInstanceOf(AdapterFetchError);
        expect(value).toMatchObject({ stopKind: "publisher_refusal" });
      }
    };
    if (isExclusivePublisherGate(gate)) {
      await runExclusiveFixture(run);
    } else {
      await run();
    }
  });
}

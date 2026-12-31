import { panic, type Result } from "better-result";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { PublisherPageError } from "@stll/case-law-adapters/publisher-page";
import {
  ADAPTER_PUBLISHER_GATES,
  readPublisherCooldown,
} from "@stll/case-law-adapters/publisher-policy";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import { DETAIL_IDENTITY } from "@stll/case-law-ingestion-core/item-build-failure";
import { isExclusivePublisherGate } from "@stll/case-law-ingestion-core/publisher-gates";
import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { parsePlCommonCourtDecision } from "@stll/case-law-parsers/pl-courts";
import { isRtf } from "@stll/case-law-parsers/rtf-reader";
import { compareCodeUnit } from "@stll/collation";
import { escapeRegExp } from "@stll/text-normalize";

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
import { resetItalianArchiveForTests } from "@/api/handlers/case-law/ingestion/adapters/it-constitutional";
import { probeUkFclRemoval } from "@/api/handlers/case-law/ingestion/adapters/uk-fcl-removal";
import {
  registerSharedPublisherGate,
  resetPublisherGateFixtures,
  withPublisherGateFixture,
} from "@/api/lib/rate-limit/publisher-request-gate";
import { isRecord } from "@/api/lib/type-guards";
import {
  parseProvenance,
  provenancePathOf,
} from "@/api/tests/fixture-provenance";
import {
  AT_FINDOK_MANIFEST,
  AT_RIS_SOURCES,
  atRisListingItem,
  brTjdftFixture,
  brTstCrawlFixture,
  CASE_LAW_CONFORMANCE_FIXTURES,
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
  italianCrawlFixture,
  PL_UOKIK_RULING_PDF,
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
  pageRequestOf,
  PUBLISHER_PAGE_FAULTS,
  type PublisherPageFault,
  runCheckedPageFixture,
} from "@/api/tests/helpers/checked-publisher-page-fixtures";
import { CZ_ISIR_FIXTURE_CURSOR } from "@/api/tests/helpers/cz-isir-fixture";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import {
  withTestFetch,
  withTestFetchInterceptor,
} from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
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
  listingCapture?: { path: string };
  /** Override when the stand-in targets a different stage or needs a constructed listing. */
  forbidden?: CheckedPageFixture;
  /** Pair the enrolled document with its own listing when the recorded refusal capture differs. */
  paired?: CheckedPageFixture;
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
);
const nssSearchPage = (
  rows: string[],
  total: number,
) => `<h6>Počet nalezených záznamů: ${total}</h6>
<table>${rows.join("")}</table>
<script>var currParams = '[{"Id":19}]'; var currViewId = '1';
var currSort = ' order by zvhdt1.Hodnota DESC ';</script>`;
const nssPrerequisite = (request: PageRequest): Response | undefined => {
  if (nssSession(request)) {
    return publisherHtml(nssLanding);
  }
  if (nssSearch(request)) {
    return publisherHtml(
      nssSearchPage(nssSearchRows, CZ_NSS_FIRST_PAGE_ROWS + 1),
    );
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
      ? publisherHtml(nssSearchPage(nssSearchRows, CZ_NSS_FIRST_PAGE_ROWS))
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

function* decisionRows(value: unknown): Generator<Record<string, unknown>> {
  if (!isRecord(value)) {
    return;
  }
  yield value;
  for (const key of [
    "decision",
    "listing",
    "orderedDocumentHold",
    "document",
  ]) {
    yield* decisionRows(value[key]);
  }
  for (const key of ["decisions", "unreadItems", "supplements"]) {
    const entries = value[key];
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        yield* decisionRows(entry);
      }
    }
  }
}

const mayStoreListingOnly = (value: unknown) =>
  [...decisionRows(value)].some((row) => row["isListingOnly"] === true);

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
  resetItalianArchiveForTests();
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
  resetItalianArchiveForTests();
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

const LISTING_ORIGIN = {
  "at-asylgh": "recorded",
  "at-bks": "recorded",
  "at-bvwg": "recorded",
  "at-courts": "recorded",
  "at-findok": "constructed",
  "at-lvwg": "recorded",
  "at-ubas": "recorded",
  "at-umse": "recorded",
  "at-uvs": "recorded",
  "at-verg": "recorded",
  "at-vfgh": "recorded",
  "at-vwgh": "recorded",
  "br-tjdft": "recorded",
  "br-tst": "recorded",
  "coe-echr": "recorded",
  "cz-isir": "constructed",
  "cz-ns": "constructed",
  "cz-ns-sbirka": "constructed",
  "cz-nss": "constructed",
  "cz-regional": "recorded",
  "cz-uohs": "recorded",
  "cz-us": "recorded",
  "es-tc-boe": "constructed",
  "eu-ecj": "recorded",
  "hu-bhgy": "recorded",
  "it-constitutional": "constructed",
  "pl-courts": "recorded",
  "pl-kio": "recorded",
  "pl-kis": "recorded",
  "pl-ncourt": "recorded",
  "pl-nsa": "recorded",
  "pl-sn": "recorded",
  "pl-tk": "recorded",
  "pl-uodo": "recorded",
  "pl-uokik": "recorded",
  "sk-courts": "recorded",
  "sk-us": "recorded",
  "uk-fcl": "constructed",
} as const satisfies Record<AdapterKey, "recorded" | "constructed">;

const censusText = async (path: string): Promise<string> => {
  const file = Bun.file(new URL(path, import.meta.url));
  return path.endsWith(".gz")
    ? new TextDecoder().decode(Bun.gunzipSync(await file.bytes()))
    : await file.text();
};

const listingCapture = async (path: string) => ({
  path,
  body: await censusText(path),
});

const recordedCensusRecord = async (path: string) => {
  const record: unknown = JSON.parse(await censusText(path));
  return isRecord(record)
    ? { path, body: record }
    : panic(`Expected an object in ${path}`);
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
const skStored = capturedRows(skPage.body["page"], "decisions").at(0);
const skEnvelope: unknown =
  isRecord(skStored) && typeof skStored["sourceRaw"] === "string"
    ? JSON.parse(skStored["sourceRaw"])
    : undefined;
const skListing =
  isRecord(skEnvelope) && isRecord(skEnvelope["listItem"])
    ? skEnvelope["listItem"]
    : panic("The Slovak court recording has no listing");
const brSearch = endpoint(/\/api\/v1\/pesquisa$/u);
// UUID searches read one decision on the same endpoint as the listing.
const brDetail = (request: PageRequest) =>
  brSearch(request) && request.body?.includes('"campo":"uuid"') === true;
const regionalListingPath = endpoint(/\/api\/opendata\//u);
const uohsExport = endpoint(/\/opendata\/rozhodnuti\.jsonld$/u);
const huSearch = endpoint(/\/AnonimizaltHatarozat\/Search\?/u);
const [
  kioListingBeforeDetail,
  tkPrintBeforeCase,
  skUsListingBeforeDetail,
  nssDetailBeforeDocument,
] = await Promise.all([
  listingCapture("__fixtures__/pl-kio-listing-2025-09-01-p1.html"),
  listingCapture("__fixtures__/pl-tk-listing-merits-page-0.html.gz"),
  listingCapture("__fixtures__/sk-us-listing.json.gz"),
  censusText("__fixtures__/cz-nss-publisher-field-excerpt.html"),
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
  recordedCensusRecord("__fixtures__/pl-courts-dump-day.json.gz"),
  listingCapture("__fixtures__/pl-kis-listing-01-ind-2008.json"),
  listingCapture("__fixtures__/pl-sn-listing-2016-06-22.json"),
  listingCapture("__fixtures__/pl-ncourt-listing-day.xml"),
  listingCapture("__fixtures__/pl-uodo-listing-2023.json.gz"),
  listingCapture("__fixtures__/pl-uokik-view-2011.json.gz"),
  censusText("__fixtures__/uk-fcl.atom.xml"),
]);

const oneJsonRow = (body: string, key: string) => {
  const parsed: unknown = JSON.parse(body);
  return isRecord(parsed)
    ? { ...parsed, [key]: capturedRows(parsed, key).slice(0, 1) }
    : panic(`Expected a recorded ${key} envelope`);
};

const saosDocument = crawl(
  "pl-courts",
  endpoint(/\/api\/judgments\/\d+$/u),
  "no-zero",
);
const saosRows = capturedRows(saosCrawlBody.body, "items");
const saosDecision =
  saosRows.find((row) => isRecord(row) && row["judgmentType"] === "DECISION") ??
  panic("Expected a pl-courts decision in the dump");

if (
  !isRecord(saosDecision) ||
  typeof saosDecision["textContent"] !== "string"
) {
  panic("Expected the SAOS decision to carry its document");
}
const saosText = saosDecision["textContent"];
const saosListing = (row: Record<string, unknown>): CheckedPageFixture => ({
  ...saosDocument,
  prerequisite: (request) =>
    saosDump(request)
      ? Response.json({ ...saosCrawlBody.body, items: [row] })
      : undefined,
});

const uodoRows: unknown = JSON.parse(uodoCrawlBody.body);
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
const snEnvelope: unknown = JSON.parse(snCrawlBody.body);
const snAnswer = capturedRows(snEnvelope, "data").at(0);
const plNcourtEntry =
  /<judgement>[\s\S]+?<\/judgement>/u.exec(ncourtCrawlBody.body)?.[0] ??
  panic("Expected a recorded common-court listing entry");
const plUokikEntry =
  capturedRows(JSON.parse(uokikCrawlBody.body), "viewentry").find(
    (row) =>
      isRecord(row) && row["@unid"] === "2520D55B0F17A317C1257EC6007B9773",
  ) ?? panic("Expected the recorded competition decision listing");

const nalusCapture = await recordedCensusRecord(
  "__fixtures__/cz-us-page.json.gz",
);
const nalusDecision = capturedRows(nalusCapture.body["page"], "decisions").at(
  0,
);
const nalusRaw: unknown =
  isRecord(nalusDecision) && typeof nalusDecision["sourceRaw"] === "string"
    ? JSON.parse(nalusDecision["sourceRaw"])
    : undefined;
const nalusListingRow =
  isRecord(nalusRaw) && typeof nalusRaw["listingHtml"] === "string"
    ? nalusRaw["listingHtml"]
    : panic("Expected the recorded NALUS listing row");
const [nalusCard, nalusAbstract] = await Promise.all([
  censusText("__fixtures__/cz-us-record-card.html.gz"),
  censusText("__fixtures__/cz-us-abstract-i-us-549-2000.html.gz"),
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
  capturedRows(hudocRecordedPair.body, "results").find(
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

const cellarCapture = await listingCapture(
  "../../../../scripts/eu-ecj-maintenance/__fixtures__/cellar-listing.json",
);
const isirListingForHold = await censusText(
  "__fixtures__/cz-isir-feed-page.xml",
);
const hudocDocument = endpoint(/^\/app\/conversion\/docx\?/u);
// None of the recorded sitemap's entries has a captured detail page.
const sbirkaPath = "/sbirka/18598/";
const sbirkaEntry = `<url><loc>https://sbirka.nsoud.cz${sbirkaPath}</loc><lastmod>2025-09-09T13:50:34+00:00</lastmod></url>`;

const risCaptures = new Map(
  await Promise.all(
    APPROVED_RIS_KEYS.map(async (key) => {
      const name = AT_RIS_SOURCES[key].application.toLowerCase();
      const capture = await listingCapture(
        `__fixtures__/at-ris-listing-${name}.json`,
      );
      return [key, capture] as const;
    }),
  ),
);

const cellarDocument = crawl(
  "eu-ecj",
  endpoint(/\/resource\/celex\//u),
  "no-zero",
  EU_ECJ_BINDING.date.value,
);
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
    matches: hudocDocument,
    run: async () =>
      await adapter("coe-echr").reconciliation.buildDecision(hudocEnglishRow),
    expectOutcome: (value) =>
      expect(value).toMatchObject({ stopKind: "source_unreachable" }),
    listingCapture: hudocRecordedPair,
    forbidden: {
      ...crawl(
        "coe-echr",
        hudocDocument,
        "no-zero",
        JSON.stringify({ date: "2018-04-05", language: "ENG", page: 0 }),
      ),
      prerequisite: (request) =>
        hudocListing(request)
          ? Response.json({ resultcount: 1, results: [hudocEnglishRow] })
          : undefined,
    },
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
    listingCapture: { path: "__fixtures__/br-tst-acordao-2024.json" },
    expectOutcome: expectPageFailure,
  },
  {
    ...saosDocument,
    listingCapture: saosCrawlBody,
    path: "pl-courts/document",
    prerequisite: (request) =>
      saosDump(request)
        ? Response.json({ ...saosCrawlBody.body, items: saosRows.slice(0, 1) })
        : undefined,
    // The first dump item is a reasons supplement. Exercise a decision too.
    forbidden: saosListing(saosDecision),
  },
  {
    ...crawl(
      "pl-kis",
      endpoint(/\/informacje\/\d+$/u),
      "no-zero",
      "sweep|999999|2008-03|0",
    ),
    listingCapture: kisCrawlBody,
    path: "pl-kis/detail",
    prerequisite: (request) =>
      endpoint(/\/wyszukiwarka\/informacje\//u)(request)
        ? Response.json({
            ...oneJsonRow(kisCrawlBody.body, "results"),
            totalHits: 1,
          })
        : undefined,
  },
  {
    ...crawl("pl-ncourt", endpoint(/\/judgement\/details\?/u), "no-zero"),
    listingCapture: ncourtCrawlBody,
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
    listingCapture: { path: "__fixtures__/pl-nsa-rows.parquet" },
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
    listingCapture: snCrawlBody,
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
    listingCapture: uodoCrawlBody,
    path: "pl-uodo/detail",
    prerequisite: (request) =>
      endpoint(/\/api\/documents\/search\/PublicDocument/u)(request)
        ? Response.json([uodoDecision])
        : undefined,
  },
  {
    ...crawl("pl-uokik", endpoint(/\?OpenDocument&act=Decyzja$/u), "no-zero"),
    listingCapture: uokikCrawlBody,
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
    ...crawl("br-tjdft", brDetail, "no-zero"),
    listingCapture: brListing,
    path: "br-tjdft/detail",
    prerequisite: (request) =>
      brSearch(request) && !brDetail(request)
        ? Response.json({
            hits: { value: 1 },
            registros: capturedRows(brListing.body, "registros").slice(0, 1),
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
    listingCapture: regionalListing,
    path: "cz-regional/document",
    prerequisite: (request) =>
      regionalListingPath(request)
        ? Response.json({
            ...regionalListing.body,
            items: capturedRows(regionalListing.body, "items").slice(0, 1),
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
    listingCapture: uohsListing,
    path: "cz-uohs/document",
    prerequisite: (request) =>
      uohsExport(request)
        ? Response.json({
            ...uohsListing.body,
            rozhodnutí: capturedRows(uohsListing.body, "rozhodnutí").slice(
              0,
              1,
            ),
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
    listingCapture: huListing,
    path: "hu-bhgy/document",
    prerequisite: (request) =>
      huSearch(request)
        ? Response.json({
            ...huListing.body,
            Count: 1,
            List: capturedRows(huListing.body, "List").slice(0, 1),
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
    listingCapture: skPage,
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
    forbidden: {
      ...crawl(
        "cz-nss",
        endpoint(/\/DokumentOriginal\/Html\//u),
        "no-zero",
        `${DAY}:0`,
      ),
      prerequisite: (request) =>
        nssSearch(request)
          ? publisherHtml(nssSearchPage(nssSearchRows.slice(0, 1), 1))
          : nssPrerequisite(request),
    },
    prerequisite: (request) =>
      nssPrerequisite(request) ??
      (request.url.pathname.startsWith("/DokumentDetail/Index/")
        ? publisherHtml(nssDetailBeforeDocument)
        : undefined),
  },
  {
    // The second row is 30308, the decision served by the document fixture.
    ...crawl("pl-kio", kioDetail, "no-zero", "2025-09:1+0"),
    listingCapture: kioListingBeforeDetail,
    path: "pl-kio/detail",
    prerequisite: (request) =>
      kioList(request) ? publisherHtml(kioListingBeforeDetail.body) : undefined,
  },
  {
    ...crawl("pl-tk", endpoint(/\/ipo\/Sprawa\?/u), "no-zero", "merits:0,0,0"),
    listingCapture: tkPrintBeforeCase,
    path: "pl-tk/case",
    prerequisite: (request) =>
      tkPrerequisite(request) ??
      (tkListing(request) ? publisherHtml(tkPrintBeforeCase.body) : undefined),
  },
  {
    ...crawl("sk-us", endpoint(/\/dms\/content$/u), "no-zero", "2022:0"),
    listingCapture: skUsListingBeforeDetail,
    path: "sk-us/document",
    prerequisite: (request) => {
      if (dmsSearch(request)) {
        return new Response(skUsListingBeforeDetail.body, {
          headers: { "content-type": "application/json" },
        });
      }
      return request.url.pathname.includes("/codelist")
        ? Response.json({ codelist: {} })
        : undefined;
    },
  },
  {
    ...cellarDocument,
    paired: {
      ...cellarDocument,
      prerequisite: (request) =>
        cellarSearch(request)
          ? Response.json({ results: { bindings: [EU_ECJ_BINDING] } })
          : undefined,
    },
    path: "eu-ecj/branch-notice",
    listingCapture: cellarCapture,
    forbidden: {
      ...crawl(
        "eu-ecj",
        endpoint(/\/resource\/(?:cellar|celex)\//u),
        "no-zero",
        "2024-01-18",
      ),
      prerequisite: (request) =>
        cellarSearch(request)
          ? new Response(cellarCapture.body, {
              headers: { "content-type": "application/sparql-results+json" },
            })
          : undefined,
    },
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
    const capture =
      risCaptures.get(key) ?? panic(`Missing RIS listing for ${key}`);
    const document = crawl(key, endpoint(/\/Dokumente\/.*\.xml$/u), "no-zero");
    const first = atRisListingItem(key);
    const firstId = risFixtureId(first);
    const secondId = `${firstId.slice(0, -1)}1`;
    const paired = {
      ...document,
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
    } satisfies CheckedPageFixture;
    return {
      ...paired,
      paired,
      path: `${key}/document`,
      listingCapture: capture,
      forbidden: {
        ...document,
        prerequisite: ({ url }) =>
          url.pathname === "/ris/api/v2.6/Judikatur"
            ? new Response(capture.body, {
                headers: { "content-type": "application/json" },
              })
            : undefined,
      },
      requests: () => 2,
      expectOutcome: expectUnreadAtRisListings(firstId, secondId),
    };
  }),
  {
    ...crawl(
      "cz-ns-sbirka",
      ({ url }) => url.pathname === sbirkaPath,
      "no-zero",
    ),
    path: "cz-ns-sbirka/document",
    prerequisite: (request) =>
      sbirkaPrerequisite(request) ??
      (sbirkaSitemap(request)
        ? new Response(`<urlset>${sbirkaEntry}</urlset>`)
        : undefined),
  },
  {
    ...nalusDocument,
    listingCapture: nalusCapture,
    forbidden: {
      ...nalusDocument,
      // Only the search form and results establish the session and listing.
      prerequisite: (request) =>
        nalusForm(request) || nalusSubmit(request) || nalusResults(request)
          ? nalusPrerequisite(request)
          : undefined,
    },
  },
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

// Use the enrolled document transport with the census listing. The enrolled
// builder's own decision cannot prove that the listing produced a decision.
const documentTransport = async (key: AdapterKey) => {
  if (key === "pl-kis") {
    const detail = await censusText(
      "__fixtures__/pl-kis-detail-01-ind-2008.json.gz",
    );
    return asFetchMock(
      async () =>
        new Response(detail, {
          headers: { "content-type": "application/json" },
        }),
    );
  }
  // Every replay reads the file again, so the long decision gives way to a one-page ruling.
  const { buildDecision } =
    key === "pl-uokik"
      ? plUokikFixture({ file: PL_UOKIK_RULING_PDF })
      : CASE_LAW_CONFORMANCE_FIXTURES[key]();
  let transport: typeof fetch | undefined;
  await withTestFetch(
    asFetchMock(async () => panic("Missing document mock")),
    async () =>
      await withTestFetchInterceptor(async (input, init, delegate) => {
        transport = delegate;
        return await delegate(input, init);
      }, buildDecision),
  );
  const enrolled = transport ?? panic(`Missing document transport for ${key}`);
  if (key === "cz-nss") {
    // An absent rich original makes the portal's plain-text rendering the document.
    return asFetchMock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const { url } = pageRequestOf(input, init);
        if (url.pathname.includes("/DokumentOriginal/Html/")) {
          return new Response(null, { status: 404 });
        }
        if (url.pathname.includes("/DokumentOriginal/Text/")) {
          return new Response(
            Buffer.from(
              "Rozsudek Nejvyššího správního soudu. ".repeat(5),
              "utf16le",
            ),
          );
        }
        return await enrolled(input, init);
      },
    );
  }
  return enrolled;
};

const requestIdentity = ({ method, url, body }: PageRequest) => [
  method,
  url.href,
  body,
];

async function* refusedDocuments(
  key: AdapterKey,
  fixture: CheckedPageFixture,
  paired?: CheckedPageFixture,
) {
  const transport = await documentTransport(key);
  const { requests, result } = await withTestFetch(transport, async () => {
    if (paired) {
      const matching = await checkIdentities(key, paired);
      expect(documentsById(matching.result).size, key).toBeGreaterThan(0);
      return await captureCrawl(fixture);
    }
    return await checkIdentities(key, fixture);
  });
  expect(result, key).toMatchObject({ decisions: expect.any(Array) });
  expect(capturedRows(result, "decisions").length, key).toBeGreaterThan(0);
  expect(requests.length, key).toBeGreaterThan(0);
  const refused = new Set<number>();
  for (const [position, request] of requests.entries()) {
    resetPublisherGateFixtures();
    resetCzNssSessionForTests();
    const attempted: PageRequest[] = [];
    const reads: boolean[] = [];
    const value = await withTestFetch(
      transport,
      async () =>
        await withTestFetchInterceptor(async (input, init, delegate) => {
          const page = pageRequestOf(input, init);
          const served = fixture.prerequisite?.(page);
          if (served) {
            return served;
          }
          attempted.push(page);
          // Keep the successful prefix. Refuse retries and newly reached fallbacks too.
          if (attempted.length > position) {
            refused.add(position);
            return new Response(null, { status: 403 });
          }
          const response = await delegate(input, init);
          reads.push(response.ok);
          return response;
        }, fixture.run),
    );
    const message = `${key} / refusal ${position + 1} of ${requests.length} / ${request.url.pathname}`;
    expect(
      attempted.slice(0, position + 1).map(requestIdentity),
      message,
    ).toEqual(requests.slice(0, position + 1).map(requestIdentity));
    yield {
      value,
      message,
      successful: reads.some(Boolean) ? result : undefined,
    };
  }
  expect(refused.size, `${key} / ${refused.size} refused positions`).toBe(
    requests.length,
  );
}

const documentsById = (successful: unknown) =>
  new Map(
    [...decisionRows(successful)].flatMap((row) => {
      const id = row["sourceDocumentId"];
      return typeof id === "string" && row["isListingOnly"] !== true
        ? [[id, row] as const]
        : [];
    }),
  );

const untypedListings = (successful: unknown, changed: unknown) => {
  const documents = documentsById(successful);
  const retained = documentsById(changed);
  const violations: string[] = [];
  for (const row of decisionRows(changed)) {
    const id = row["sourceDocumentId"];
    if (
      row["isListingOnly"] !== true ||
      typeof id !== "string" ||
      retained.has(id) ||
      !documents.has(id)
    ) {
      continue;
    }
    const failure = row["identityFailure"];
    if (
      !isRecord(failure) ||
      !Object.values(DETAIL_IDENTITY).some(
        (reason) => failure["reason"] === reason,
      )
    ) {
      violations.push(id);
    }
  }
  return violations;
};

test("a metadata note alone cannot explain a document becoming a listing", () => {
  const document = { sourceDocumentId: "one", fulltext: "Decision" };
  const listing = {
    sourceDocumentId: "one",
    isListingOnly: true,
    metadata: { unprovenIdentity: DETAIL_IDENTITY.MISMATCH },
  };
  expect(untypedListings(document, listing)).toEqual(["one"]);
  expect(untypedListings(listing, listing)).toEqual([]);
  expect(untypedListings(document, { decisions: [document, listing] })).toEqual(
    [],
  );
});

type IdentityFixture = Pick<CheckedPageFixture, "run" | "prerequisite">;
type TextAnswer = {
  position: number;
  document: boolean;
  text: string;
  encoding: "utf16le" | "utf-8";
};

// A retry gets the same answer. Content negotiation and byte ranges can share a URL.
const answerKey = (page: PageRequest) =>
  JSON.stringify([
    ...requestIdentity(page),
    page.headers.get("accept"),
    page.headers.get("range"),
  ]);

const captureCrawl = async (fixture: IdentityFixture) => {
  resetPublisherGateFixtures();
  resetCzNssSessionForTests();
  const requests: PageRequest[] = [];
  const answers = new Map<string, TextAnswer>();
  let position = 0;
  const result = await withTestFetchInterceptor(
    async (input, init, delegate) => {
      const page = pageRequestOf(input, init);
      const served = fixture.prerequisite?.(page);
      if (!served) {
        requests.push(page);
      }
      const index = ++position;
      const response = served ?? (await delegate(input, init));
      const id = answerKey(page);
      if (answers.has(id) || !response.ok || !response.body) {
        return response;
      }
      const bytes = Buffer.from(await response.bytes());
      // DOCX is a ZIP. Content types on the wire need not describe the payload.
      const signature = bytes.toString("latin1", 0, 5);
      if (
        signature !== "%PDF-" &&
        !signature.startsWith("PK\x03\x04") &&
        !signature.startsWith("\x1f\x8b") &&
        !signature.startsWith("PAR1") &&
        !isRtf(bytes)
      ) {
        const encoding =
          bytes[1] === 0 || (bytes[0] === 0xff && bytes[1] === 0xfe)
            ? "utf16le"
            : "utf-8";
        answers.set(id, {
          position: index,
          document: !served,
          text: bytes.toString(encoding),
          encoding,
        });
      }
      return new Response(bytes, response);
    },
    fixture.run,
  );
  return { requests, result, answers };
};

// Match printed, URL-encoded and compact forms without changing the separators on the wire.
const identityPattern = (ids: ReadonlySet<string>) => {
  const patterns = [...ids].flatMap((id) => {
    const parts = id.split(/[\s/_.:-]+/u).map(escapeRegExp);
    return [
      parts.join(String.raw`(?:[\s/_.:+-]|%2[0FBE]|%3A|%5F|%2D)+`),
      parts.join(""),
    ];
  });
  return new RegExp(patterns.join("|"), "giu");
};

const otherIdentity = (id: string) =>
  id.replace(/\d(?=\D*$)/u, (digit) => (digit === "8" ? "7" : "8"));

test("identity substitution preserves the spelling of each docket", () => {
  const pattern = identityPattern(new Set(["1 Ob 1/26a"]));
  expect(
    "1 Ob 1/26a 1_Ob_1_26a 1%20Ob%201%2F26a 1Ob126a".replace(
      pattern,
      otherIdentity,
    ),
  ).toBe("1 Ob 1/28a 1_Ob_1_28a 1%20Ob%201%2F28a 1Ob128a");
});

const changeIdentity = async (
  key: AdapterKey,
  fixture: IdentityFixture,
  {
    result,
    answers,
  }: Pick<Awaited<ReturnType<typeof captureCrawl>>, "result" | "answers">,
) => {
  const documents = documentsById(result);
  if (!documents.size) {
    return;
  }
  const identities = new Set<string>();
  const sources = new Set<string>();
  for (const [source, row] of documents) {
    // A language suffix belongs to the stored expression, not the CELEX number.
    sources.add(/^6\d{4}[A-Z]{2}\d{4}(?=:)/u.exec(source)?.at(0) ?? source);
    for (const id of [row["caseNumber"], row["ecli"]]) {
      if (typeof id === "string" && /\d/u.test(id)) {
        identities.add(id);
      }
    }
  }
  const primary = identityPattern(identities);
  const secondary = identityPattern(sources);
  let changedDocument = false;
  for (const [target, { position, document, text, encoding }] of answers) {
    // Keep the listing key stable whenever a docket or ECLI is available.
    const body = identities.size ? text.replace(primary, otherIdentity) : text;
    const changed =
      body === text ? text.replace(secondary, otherIdentity) : body;
    if (changed === text) {
      continue;
    }
    resetPublisherGateFixtures();
    resetCzNssSessionForTests();
    let reached: number | undefined;
    let index = 0;
    const value = await withTestFetchInterceptor(
      async (input, init, delegate) => {
        const page = pageRequestOf(input, init);
        const current = ++index;
        const response =
          fixture.prerequisite?.(page) ?? (await delegate(input, init));
        if (answerKey(page) !== target) {
          return response;
        }
        reached ??= current;
        return new Response(Buffer.from(changed, encoding), response);
      },
      fixture.run,
    ).catch((error: unknown) => {
      if (
        error instanceof AdapterFetchError ||
        error instanceof PublisherPageError
      ) {
        return error;
      }
      throw error;
    });
    const message = `${key} / identity answer ${position}`;
    expect(reached, message).toBe(position);
    expect(untypedListings(result, value), message).toEqual([]);
    changedDocument ||= document;
  }
  if ([...answers.values()].some((answer) => answer.document)) {
    expect(changedDocument, `${key} / no document identity changed`).toBe(true);
  }
};

const checkIdentities = async (key: AdapterKey, fixture: IdentityFixture) => {
  const good = await captureCrawl(fixture);
  await changeIdentity(key, fixture, good);
  return good;
};

const textFields = (row: Record<string, unknown>) => {
  const ast = row["documentAst"];
  return [
    ["fulltext", row["fulltext"]],
    ["sections", row["sections"]],
    ["documentAst.blocks", isRecord(ast) ? ast["blocks"] : undefined],
  ] as const;
};

const unmarkedText = (value: unknown, successful: unknown) => {
  // A later refusal may preserve a document already read, but only its exact text for the same decision.
  const documents = documentsById(successful);
  const violations: string[] = [];
  for (const row of decisionRows(value)) {
    if (row["isListingOnly"] === true) {
      continue;
    }
    const id = row["sourceDocumentId"];
    const previous = typeof id === "string" ? documents.get(id) : undefined;
    const document = previous && new Map(textFields(previous));
    for (const [field, content] of textFields(row)) {
      if (
        (typeof content === "string" || Array.isArray(content)) &&
        content.length > 0 &&
        !Bun.deepEquals(content, document?.get(field))
      ) {
        violations.push(
          `${String(row["sourceDocumentId"])} / ${field} without isListingOnly`,
        );
      }
    }
  }
  return violations;
};

const expectMarkedText = (
  value: unknown,
  message: string,
  successful?: unknown,
) => {
  if (value instanceof AdapterFetchError) {
    return;
  }
  expect(value, message).toMatchObject({ decisions: expect.any(Array) });
  if (isRecord(value) && Array.isArray(value["unreadItems"])) {
    for (const item of value["unreadItems"]) {
      expect(item, message).toMatchObject({ listing: { isListingOnly: true } });
    }
  }
  expect(unmarkedText(value, successful), message).toEqual([]);
};

test("only previously read document content may survive an unmarked refusal", () => {
  const document = { sourceDocumentId: "one", fulltext: "Decision" };
  expect(unmarkedText(document, document)).toEqual([]);
  expect(unmarkedText(document, undefined)).toHaveLength(1);
  expect(
    unmarkedText({ ...document, fulltext: "Listing" }, document),
  ).toHaveLength(1);
  expect(
    unmarkedText({ ...document, sourceDocumentId: "two" }, document),
  ).toHaveLength(1);
});

test("pl-courts / refused detail without textContent leaves no unmarked text", async () => {
  const { textContent, ...withoutDocument } = saosDecision;
  expect(textContent).toBeTruthy();
  const fixture = saosListing(withoutDocument);
  for await (const { value, message, successful } of refusedDocuments(
    "pl-courts",
    fixture,
  )) {
    expect(value).toMatchObject({
      decisions: [{ sourceDocumentId: String(saosDecision["id"]) }],
    });
    expectMarkedText(value, message, successful);
  }
});

for (const [key, fixtures] of standInCasesBySource) {
  const manifest = ADAPTER_MANIFESTS[key];
  const contract =
    "documentSource" in manifest
      ? {
          listing: "listing supplies a decision",
          "listing-with-detail":
            "refused detail preserves the listing document from textContent",
        }[manifest.documentSource]
      : "refused document keeps listing text marked";
  test(`${key} / ${contract}`, async () => {
    expect(
      fixtures.length,
      `Missing listing fixture for ${key}`,
    ).toBeGreaterThan(0);
    for (const fixture of fixtures) {
      if (LISTING_ORIGIN[key] === "recorded") {
        const path =
          fixture.listingCapture?.path ??
          panic(`Missing recorded listing for ${key}`);
        const sidecar = Bun.file(
          new URL(provenancePathOf(path), import.meta.url),
        );
        expect(
          await Bun.file(new URL(path, import.meta.url)).exists(),
          path,
        ).toBe(true);
        expect(parseProvenance(await sidecar.text())?.capture, path).toBe(
          "recorded",
        );
      }
      if (
        "documentSource" in manifest &&
        manifest.documentSource === "listing"
      ) {
        const listing = {
          "br-tst": brTstCrawlFixture,
          "it-constitutional": italianCrawlFixture,
          "pl-nsa": plNsaFixture,
        }[manifest.key];
        const { result } = await checkIdentities(key, {
          run: listing().buildDecision,
        });
        expect(
          isRecord(result) && result["sourceDocumentId"],
          `${key} / 0 refused positions (document in listing)`,
        ).toBeTruthy();
        continue;
      }
      for await (const { value, message, successful } of refusedDocuments(
        key,
        fixture.forbidden ?? fixture,
        fixture.paired,
      )) {
        if ("documentSource" in manifest) {
          const expected = parsePlCommonCourtDecision(
            {
              content: saosText,
              caseNumber: "II Ca 236/18",
              court: "Sąd powszechny",
              documentId: String(saosDecision["id"]),
              ecli: undefined,
              decisionDate: undefined,
              decisionType: undefined,
              sourceUrl: undefined,
              documentUrl: undefined,
              keywords: [],
              statutes: [],
              scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
            },
            manifest.key,
          );
          expect(expected.fulltext.length).toBeGreaterThan(0);
          const stored = capturedRows(value, "decisions").at(0);
          expect(isRecord(stored) && stored["sections"]).toBeUndefined();
          expect(value).toMatchObject({
            decisions: [
              {
                sourceDocumentId: String(saosDecision["id"]),
                fulltext: expected.fulltext,
                documentAst: { blocks: expected.documentAst.blocks },
              },
            ],
          });
          expectMarkedText(value, message, {
            ...expected,
            sourceDocumentId: String(saosDecision["id"]),
          });
          continue;
        }
        expectMarkedText(value, message, successful);
      }
    }
  });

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

import { panic, Result } from "better-result";
/**
 * The cz-nss listing reconciliation capability, and the parser it keys on.
 *
 * Everything here drives the adapter's own exports against a stubbed portal.
 * A test that re-implemented the parser would certify its own copy of the
 * regexes rather than the ones the crawl runs, which is how this suite's
 * predecessor came to assert a citation pattern the adapter no longer had.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import {
  DECISION_TEXT_ABSENCE_METADATA_KEY,
  DECISION_TEXT_FIELD_KEYS,
  TEXT_ABSENCE_REASONS,
} from "@stll/api-contract/case-law-text-field";
import {
  isNssDocumentPlaceholder,
  readNssRegistryMetadata,
} from "@stll/case-law-adapters/cz-nss-documents";
import type { StoredRawReparseInput } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  decodeSourceRawEnvelope,
  listingIdentityKey,
  PUBLISHER_REQUEST,
  SOURCE_DOCUMENT_ID_MAX_LENGTH,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { ORDERED_DOCUMENT_HOLD_KEY } from "@stll/case-law-ingestion-core/ordered-document-hold";
import {
  inspectPublisherFieldCoverage,
  PUBLISHER_FIELD_COVERAGE_EVENT,
} from "@stll/case-law-ingestion-core/publisher-field-coverage";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import { encodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { parseNssDecisionHtml as uncheckedParseNssDecisionHtml } from "@stll/case-law-parsers/cz-nss";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { Temporal } from "@stll/time";

import {
  buildCzNssDecision as uncheckedBuildCzNssDecision,
  CZ_NSS_CONTINUATION_PAGE_ROWS,
  CZ_NSS_FIRST_PAGE_ROWS,
  CZ_NSS_FIRST_SLICE,
  czNssAdapter,
  czNssExpectedRows,
  czNssListingIdentity,
  czNssTotalPages,
  parseCzNssDetailMetadata,
  parseResultRows,
} from "@/api/handlers/case-law/ingestion/adapters/cz-nss";
import type { ParsedRow } from "@/api/handlers/case-law/ingestion/adapters/cz-nss";
import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { tipWindowSlices } from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import { shouldSkipRefresh } from "@/api/handlers/case-law/ingestion/refresh-policy";
import {
  absentDecisionTextFields,
  readDecisionTextMetadata,
  splitStoredDecisionTextMetadata,
  storeDecisionTextFields,
  TEXT_ABSENCE_REASON,
  TEXT_FIELD_TYPE,
} from "@/api/lib/case-law/decision-text";
import { toPlainText } from "@/api/lib/case-law/plain-text";
import {
  isReadRefusal,
  isStoredReadUnavailable,
  READ_OUTCOME_METADATA_KEY,
} from "@/api/lib/errors/read-outcome";
import { isRecord } from "@/api/lib/type-guards";
import { requireReconciliation } from "@/api/tests/helpers/case-law-adapter-test-utils";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

registerSharedPublisherGate();

const buildCzNssDecision = guardParser(uncheckedBuildCzNssDecision);

const parseNssDecisionHtml = guardParser(uncheckedParseNssDecisionHtml);
const testFetchState = createTestFetch();

const reconciliation = requireReconciliation(czNssAdapter);

const BASE_URL = "https://vyhledavac.nssoud.cz";

/** One backslash, for fixtures that must carry a literal escape. */
const BACKSLASH = String.fromCodePoint(92);

test("NSS publisher labels remain observable when their mapping is removed", async () => {
  const detail = await Bun.file(
    new URL(
      "__fixtures__/cz-nss-publisher-field-excerpt.html",
      import.meta.url,
    ),
  ).text();
  const observed = await czNssAdapter.sourceFields.listSourceFields({ detail });
  expect(observed).toContain("krajskysoud");
  expect(observed).toContain("vztahkpredpisům");
  expect(observed).toContain("spzncjnapadenarozhodnutinss");

  const result = Object.freeze({
    sourceRaw: encodeSourceRawEnvelope({ detail }),
  });
  const reports: unknown[] = [];
  const report = (...args: unknown[]) => {
    reports.push(args);
  };
  const fullyAccounted = {
    ...czNssAdapter.sourceFields,
    fields: Object.fromEntries(
      observed.map((field) => [
        field,
        { disposition: "stored", target: { type: "identity" } } as const,
      ]),
    ),
  };
  await inspectPublisherFieldCoverage({
    adapterKey: czNssAdapter.key,
    inventory: fullyAccounted,
    result,
    report,
  });
  expect(reports).toEqual([]);

  for (const removed of observed) {
    reports.length = 0;
    await inspectPublisherFieldCoverage({
      adapterKey: czNssAdapter.key,
      inventory: {
        ...fullyAccounted,
        fields: Object.fromEntries(
          Object.entries(fullyAccounted.fields).filter(
            ([field]) => field !== removed,
          ),
        ),
      },
      result,
      report,
    });
    expect(reports).toEqual([
      [
        PUBLISHER_FIELD_COVERAGE_EVENT.UNMAPPED,
        {
          adapterKey: czNssAdapter.key,
          recordCount: 1,
          unmappedFieldCount: 1,
          unmappedFields: [removed],
          retainedRaw: true,
        },
      ],
    ]);
    expect(decodeSourceRawEnvelope(result.sourceRaw)?.["detail"]).toBe(detail);
  }
});

// ── Portal-shaped fixtures ───────────────────────────────

/**
 * A results row exactly as the portal renders one: entity-escaped Czech, the
 * visible docket carrying its sheet number, and an optional citation action.
 * Shortened stand-ins would let a cell or id rule pass here and fail on live
 * traffic.
 */
type RowFixture = {
  index: number;
  documentId: string;
  /** The docket as the citation states it, sheet number included. */
  citedCaseNumber: string;
  displayedCaseNumber: string;
  court: string;
  date: string;
};

const CITATION_ACTION = {
  ABSENT: "absent",
  PRESENT: "present",
} as const;

type RowBlockOptions = {
  citationAction?: (typeof CITATION_ACTION)[keyof typeof CITATION_ACTION];
};

const rowBlock = (
  {
    citedCaseNumber,
    court,
    date,
    displayedCaseNumber,
    documentId,
    index,
  }: RowFixture,
  options: RowBlockOptions = {},
): string => {
  const citationAction = options.citationAction ?? CITATION_ACTION.PRESENT;
  return `<tbody>
  <tr>
    <td scope="row" rowspan="1" class="font-weight-bold"> ${index + 1} </td>
    <td rowspan="1">
      <input name="ZobrazeneVysledky[${index}].ID" id="ZobrazeneVysledky_${index}__ID" type="hidden" value="${documentId}">
    </td>
    <td> ${date} </td>
    <td> ${displayedCaseNumber} </td>
    <td> ${court} </td>
    <td> Rozsudek </td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td rowspan="1" class="text-nowrap">
      <a target="_blank" href="/DokumentOriginal/Html/${documentId}"><span title="Html soubor"></span></a>
      <a target="_blank" href="/DokumentDetail/Index/${documentId}"><span title="Detail dokumentu"></span></a>
      ${citationAction === CITATION_ACTION.ABSENT ? "" : `<a onclick="javascript: return CopyToCB(this);" title="Citace: rozsudek ${court} ze dne ${date}, &#x10D;j. ${citedCaseNumber}"><span></span></a>`}
    </td>
  </tr>
</tbody>`;
};

const MUNICIPAL_ROW = {
  index: 0,
  documentId: "784237",
  citedCaseNumber: "1 Az 4/2026-79",
  displayedCaseNumber: "1&#xA0;Az&#xA0;4/2026&#xA0;-&#xA0;79",
  court: "M&#x11B;stsk&#xFD; soud v Praze",
  date: "10.06.2026",
} as const satisfies RowFixture;

const REGIONAL_ROW = {
  index: 1,
  documentId: "783863",
  citedCaseNumber: "52 Af 4/2026-66",
  displayedCaseNumber: "52&#xA0;Af&#xA0;4/2026&#xA0;-&#xA0;66",
  court: "Krajsk&#xE9;ho soudu v Hradci Kr&#xE1;lov&#xE9;",
  date: "10.06.2026",
} as const satisfies RowFixture;

const OPTIONAL_CITATION_ROW = {
  index: 2,
  documentId: "700001",
  citedCaseNumber: "Xa 123/2003-45",
  displayedCaseNumber: "Xa&#xA0;123/2003&#xA0;-&#xA0;45",
  court: "Syntetick&#xFD; soud",
  date: "27.05.2003",
} as const satisfies RowFixture;

/**
 * A page's worth of distinct rows. Sized from the adapter's own page constant
 * so the fixture cannot drift from the cardinality the walk enforces.
 */
const fullPageRows = (count: number): RowFixture[] =>
  Array.from({ length: count }, (_, index) => ({
    index,
    documentId: String(780_000 + index),
    citedCaseNumber: `${index + 1} As ${index + 1}/2026-10`,
    displayedCaseNumber: `${index + 1}&#xA0;As&#xA0;${index + 1}/2026&#xA0;-&#xA0;10`,
    court: "Nejvy&#x161;&#x161;&#xED; spr&#xE1;vn&#xED; soud",
    date: "10.06.2026",
  }));

/** The pagination state the portal hands to its own infinite scroll. */
const CURR_PARAMS_JSON =
  "[{\\u0022Id\\u0022:19,\\u0022TechnickyNazev\\u0022:\\u0022datumvydanirozhodnuti\\u0022,\\u0022vyhledavaciPodminkaHodnota\\u0022:[{\\u0022HodnotaDatumACasOd\\u0022:\\u00222026-06-10T00:00:00\\u0022,\\u0022HodnotaDatumACasDo\\u0022:\\u00222026-06-10T00:00:00\\u0022}]}]";
const CURR_PARAMS_DECODED =
  '[{"Id":19,"TechnickyNazev":"datumvydanirozhodnuti","vyhledavaciPodminkaHodnota":[{"HodnotaDatumACasOd":"2026-06-10T00:00:00","HodnotaDatumACasDo":"2026-06-10T00:00:00"}]}]';
const CURR_SORT = " order by  zvht38.Hodnota NOOR , zvhdt1.Hodnota DESC ";

/**
 * The same state for a search whose condition comes from a codelist, captured
 * verbatim from the portal. Its `ciselnikTreeData` states the condition's own
 * options as JSON inside the JSON, so each title is wrapped in an escaped
 * backslash followed by the escape for a double quote. Resolving the second
 * without consuming the first leaves text that no longer parses as JSON, and
 * the endpoint answers a body carrying it with 200 and nothing in it.
 */
const CURR_PARAMS_CODELIST_JSON =
  "[{\\u0022Id\\u0022:308,\\u0022ZobrazovanyNazevSekce\\u0022:null,\\u0022TechnickyNazev\\u0022:\\u0022pravnivetaanv\\u0022,\\u0022ZobrazovanyNazev\\u0022:\\u0022Pr\\u00E1vn\\u00ED v\\u011Bta\\u0022,\\u0022DatovyTyp\\u0022:\\u0022FIELD_DIAL\\u0022,\\u0022VazbaKDotazu\\u0022:0,\\u0022vyhledavaciPodminkaHodnota\\u0022:[{\\u0022DatovyTyp\\u0022:\\u0022FIELD_DIAL\\u0022,\\u0022TechnickyNazev\\u0022:\\u0022pravnivetaanv\\u0022,\\u0022ZobrazovanyNazev\\u0022:\\u0022Pr\\u00E1vn\\u00ED v\\u011Bta\\u0022,\\u0022HodnotaText\\u0022:null,\\u0022HodnotaCislo\\u0022:null,\\u0022HodnotaDatumACasOd\\u0022:null,\\u0022HodnotaDatumACasDo\\u0022:null,\\u0022HodnotaCiselnikPolozky\\u0022:null,\\u0022HodnotaCiselnikPolozkySelected\\u0022:\\u00228240\\u0022,\\u0022ciselnikTreeData\\u0022:\\u0022[{id:8240,title:\\\\\\u0022ano\\\\\\u0022},{id:8241,title:\\\\\\u0022ne\\\\\\u0022}]\\u0022,\\u0022ciselnikPolozky\\u0022:[],\\u0022cisPolEnum\\u0022:[],\\u0022JeNastavena\\u0022:true,\\u0022NapovedaNazev\\u0022:null,\\u0022NapovedaHtml\\u0022:null}],\\u0022Visible\\u0022:true}]";
const CURR_PARAMS_CODELIST_DECODED =
  '[{"Id":308,"ZobrazovanyNazevSekce":null,"TechnickyNazev":"pravnivetaanv","ZobrazovanyNazev":"Pr\u00e1vn\u00ed v\u011bta","DatovyTyp":"FIELD_DIAL","VazbaKDotazu":0,"vyhledavaciPodminkaHodnota":[{"DatovyTyp":"FIELD_DIAL","TechnickyNazev":"pravnivetaanv","ZobrazovanyNazev":"Pr\u00e1vn\u00ed v\u011bta","HodnotaText":null,"HodnotaCislo":null,"HodnotaDatumACasOd":null,"HodnotaDatumACasDo":null,"HodnotaCiselnikPolozky":null,"HodnotaCiselnikPolozkySelected":"8240","ciselnikTreeData":"[{id:8240,title:\\"ano\\"},{id:8241,title:\\"ne\\"}]","ciselnikPolozky":[],"cisPolEnum":[],"JeNastavena":true,"NapovedaNazev":null,"NapovedaHtml":null}],"Visible":true}]';

const scriptBlock = (params: string): string => `<script type="text/javascript">
    var moreRowsUrl = '/Home/MyResTRowsCont';
    var currParams = '${params}';
    var currViewId = '1';
    var currSort = '${CURR_SORT}';
</script>`;

type SearchPageOptions = {
  statedCount: number;
  rows: readonly RowFixture[];
  withScript?: boolean;
  /** The literal the page's own script hands its pagination state over in. */
  scriptParams?: string;
};

const searchPage = ({
  rows,
  statedCount,
  withScript = true,
  scriptParams = CURR_PARAMS_JSON,
}: SearchPageOptions): string => `<html><body>
  <div id="contenttable"><div class="col-12"><div class="row justify-content-left">
    <h6>Počet nalezených záznamů: ${statedCount}</h6>
  </div></div></div>
  <table class="infinite-scroll">${rows.map((row) => rowBlock(row)).join("\n")}</table>
  ${withScript ? scriptBlock(scriptParams) : ""}
</body></html>`;

// The count and pagination script of a recorded NSS search response.
const RECORDED_COUNTED_SEARCH_PAGE = `<html><body>
<h6>Počet nalezených záznamů: 14939
<script>
  var currParams = '${CURR_PARAMS_CODELIST_JSON}';
  var currSort = ' order by  zvht38.Hodnota NOOR , zvhdt1.Hodnota DESC , zvht2.Hodnota ASC , zvcp7.Nazev NOOR , zvcp8.Nazev NOOR , zvcp9.Nazev NOOR , zvht13.Hodnota NOOR , zvht34.Hodnota NOOR , zvht35.Hodnota NOOR ';
  var currViewId = '1';
</script>
</body></html>`;

const UNCOUNTED_SEARCH_PAGE = RECORDED_COUNTED_SEARCH_PAGE.replace(
  "Počet nalezených záznamů: 14939",
  "",
);

const MAINTENANCE_PAGE = "<html><body><h1>Probíhá údržba</h1></body></html>";

/** The landing page, which only hands out an antiforgery token. */
const SESSION_PAGE = `<html><body><form>
  <input type="hidden" name="__RequestVerificationToken" value="token-for-tests" />
  <input type="text" name="vyhledavaciSekce[1].vyhledavaciPodminka[0].vyhledavaciPodminkaHodnota[0].HodnotaDatumACasOd" />
</form></body></html>`;

const DOCUMENT_HTML = `<html><head><meta name="generator" content="Aspose.Words for .NET 18.9"></head><body>
  <p>Nejvyšší správní soud rozhodl v senátě složeném z předsedy JUDr. Karla Šimky
  a soudců JUDr. Jaroslava Vlašína a Mgr. Evy Šonkové v právní věci žalobce:
  A. B., proti žalovanému: Ministerstvo vnitra, o kasační stížnosti.</p>
  <p>Kasační stížnost se zamítá. Žádný z účastníků nemá právo na náhradu nákladů
  řízení o kasační stížnosti.</p>
</body></html>`;

/** What the plain-text endpoint serves where the rich one is unavailable. */
const DOCUMENT_TEXT =
  "Nejvyšší správní soud rozhodl v senátě složeném z předsedy JUDr. Karla " +
  "Šimky ve věci žalobce proti žalovanému Ministerstvu vnitra, o kasační " +
  "stížnosti žalobce proti rozsudku městského soudu, takto: Kasační stížnost " +
  "se zamítá.";

/**
 * One field of the detail page, in the portal's own markup: a `data-field-id`
 * div whose label and value are two spans told apart by their class, and
 * whose value the portal repeats in a `title` attribute.
 */
const detailField = (fieldId: string, value: string): string =>
  `<div class="col-md-12 col-lg-12 col-xl-12 detcard mt-1 d-flex justify-content-between" data-nss="nssview" data-field-id="${fieldId}">` +
  `<span class="det-textitle" data-toggle="tooltip" title="${fieldId}">${fieldId} :</span>` +
  `<span class="det-textval" data-toggle="tooltip" title="${value}"> ${value}</span></div>`;

type DetailPageOptions = {
  citation?: string | undefined;
  ecli: string;
  /**
   * The court's headnote, which the portal prints only for the decisions it
   * selects for its collection. `pravnivetaanv` states ano/ne for every
   * decision either way, so the fixture always carries both.
   */
  legalSentence?: string | undefined;
};

const detailPage = ({
  citation,
  ecli,
  legalSentence,
}: DetailPageOptions): string => {
  const fields = [
    detailField("ecli", ecli),
    ...(citation === undefined ? [] : [detailField("citace", citation)]),
    detailField("druhdokumentuavyrokrozhodnuti", "Rozsudek"),
    detailField("datumvydanirozhodnuti", "10.06.2026"),
    ...(legalSentence === undefined
      ? []
      : [detailField("pravnivetaupravena", legalSentence)]),
    detailField("pravnivetaanv", legalSentence === undefined ? "ne" : "ano"),
  ].join("");
  return `<html><body>${fields}</body></html>`;
};

// ── Fetch stub ───────────────────────────────────────────

type RecordedRequest = { method: string; url: string; body: string };

type StubOptions = {
  /** Landing response before the search is submitted. */
  landing?: () => Response;
  /** Search responses, one per POST /Home/Index, last one repeats. */
  search?: readonly Response[];
  /** Continuation responses, one per POST /Home/MyResTRowsCont. */
  continuation?: readonly Response[];
  /** Status for both document endpoints; 200 serves the fixture. */
  documentStatus?: number;
  /** Status for the rich HTML document alone; defaults to `documentStatus`. */
  htmlDocumentStatus?: number;
  htmlDocument?: (url: URL) => Response | undefined;
  /** Status for the detail page alone; defaults to `documentStatus`. */
  detailStatus?: number;
  /** The headnote the detail page states, if the court wrote one. */
  legalSentence?: string | undefined;
  /** The portal's composite docket and collection label. */
  citation?: string | undefined;
};

const htmlResponse = (
  body: string,
  status = 200,
  headers?: Record<string, string>,
): Response =>
  new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", ...headers },
  });

/** The plain-text endpoint serves UTF-16, which is what the adapter decodes. */
const utf16Response = (body: string): Response =>
  new Response(Buffer.from(body, "utf16le"));

const installStub = ({
  citation,
  continuation = [],
  documentStatus = 200,
  detailStatus = documentStatus,
  htmlDocumentStatus = documentStatus,
  htmlDocument,
  landing = () => htmlResponse(SESSION_PAGE),
  legalSentence,
  search = [],
}: StubOptions): { requests: RecordedRequest[]; timeouts: number[] } => {
  const requests: RecordedRequest[] = [];
  const timeouts: number[] = [];
  let searchCalls = 0;
  let continuationCalls = 0;

  testFetchState.set(
    asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? "GET";
      if (init && "timeoutMs" in init && typeof init.timeoutMs === "number") {
        timeouts.push(init.timeoutMs);
      }
      requests.push({
        method,
        url: url.toString(),
        body: typeof init?.body === "string" ? init.body : "",
      });

      const answer = (): Response => {
        if (url.pathname === "/Home/Index" && method === "POST") {
          const next = search.at(Math.min(searchCalls, search.length - 1));
          searchCalls += 1;
          return next ?? htmlResponse("no search response stubbed", 500);
        }
        if (url.pathname === "/Home/MyResTRowsCont") {
          const next = continuation.at(
            Math.min(continuationCalls, continuation.length - 1),
          );
          continuationCalls += 1;
          return next ?? htmlResponse("", 200);
        }
        if (url.pathname.startsWith("/DokumentDetail/Index/")) {
          return detailStatus === 200
            ? htmlResponse(
                detailPage({
                  citation,
                  ecli: "ECLI:CZ:MSPH:2026:1.Az.4.2026.79",
                  legalSentence,
                }),
              )
            : htmlResponse("", detailStatus);
        }
        if (url.pathname.startsWith("/DokumentOriginal/Html/")) {
          return (
            htmlDocument?.(url) ??
            (htmlDocumentStatus === 200
              ? htmlResponse(DOCUMENT_HTML)
              : htmlResponse("", htmlDocumentStatus))
          );
        }
        if (url.pathname.startsWith("/DokumentOriginal/Text/")) {
          return documentStatus === 200
            ? utf16Response(DOCUMENT_TEXT)
            : new Response(null, { status: documentStatus });
        }
        if (
          url.hostname === "www.nssoud.cz" &&
          url.pathname === "/rozhodovaci-cinnost/rozsireny-senat"
        ) {
          return htmlResponse(
            "<table><tbody><tr><td>Nebyl nalezen žádný záznam.</td></tr></tbody></table>",
          );
        }
        if (url.pathname === "/") {
          return landing();
        }
        return htmlResponse(`unexpected request: ${url.toString()}`, 500);
      };

      return await Promise.resolve(answer());
    }),
  );

  return { requests, timeouts };
};

/**
 * bun-types declares `.rejects.toThrow` as void, so awaiting it trips
 * type-aware lint; capture the rejection explicitly instead.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  await Promise.allSettled([promise]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );

/**
 * A payload as the loop hands it back: parked as JSONB, so keys whose value
 * was `undefined` are simply gone. `structuredClone` would keep them, which is
 * why the round trip has to be JSON.
 */
const throughJsonb = (value: unknown): unknown =>
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the JSON round trip is the property under test, not an incidental deep clone
  JSON.parse(JSON.stringify(value));

const SLICE = "2026-06-10";

test("allows the NSS listing endpoints to use their source-specific budget", async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = AbortSignal.timeout;
  const pageDeadlines: number[] = [];
  const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation(
    (milliseconds) => {
      pageDeadlines.push(milliseconds);
      return originalTimeout(milliseconds);
    },
  );
  try {
    installStub({ search: [htmlResponse("", 503)] });
    const invalidation = await czNssAdapter.fetchPage("2026-08-20:0", {});
    expect(invalidation.isErr()).toBe(true);
    pageDeadlines.length = 0;

    const failedStub = installStub({ search: [htmlResponse("", 503)] });
    const failed = await czNssAdapter.fetchPage("2026-08-20:0", {});
    expect(failed.isErr()).toBe(true);
    // The page's own budget first, then one deadline per listing request.
    expect(failedStub.timeouts).toEqual([60_000, 60_000]);
    expect(pageDeadlines).toEqual([90_000, ...failedStub.timeouts]);
    pageDeadlines.length = 0;

    const pageStub = installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: CZ_NSS_FIRST_PAGE_ROWS + 1,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ],
      continuation: [htmlResponse(rowBlock(REGIONAL_ROW))],
    });
    const page = await czNssAdapter.fetchPage(`${SLICE}:1`, {});

    expect(page.isOk()).toBe(true);
    expect(pageStub.timeouts.slice(0, 3)).toEqual([60_000, 60_000, 60_000]);
    expect(pageDeadlines).toEqual([90_000, ...pageStub.timeouts]);
  } finally {
    timeoutSpy.mockRestore();
    globalThis.fetch = originalFetch;
  }
});

// ── Slice arithmetic ─────────────────────────────────────

describe("cz-nss reconciliation slices", () => {
  beforeEach(() => {
    setSystemTime(new Date("2026-08-11T09:30:00.000Z"));
  });

  afterAll(() => {
    setSystemTime();
  });

  test("starts at the first day the portal publishes a decision for", () => {
    expect(reconciliation.firstSlice).toBe(CZ_NSS_FIRST_SLICE);
    expect(CZ_NSS_FIRST_SLICE).toBe("2003-02-04");
  });

  test("slices a UTC instant to its calendar day", () => {
    expect(reconciliation.sliceOf(new Date("2026-06-10T23:59:59.999Z"))).toBe(
      "2026-06-10",
    );
    // A local-time day would answer 2026-06-10 here in any negative offset.
    expect(reconciliation.sliceOf(new Date("2026-06-11T00:00:00.000Z"))).toBe(
      "2026-06-11",
    );
  });

  test("steps across month and year boundaries in both directions", () => {
    expect(reconciliation.nextSlice("2024-02-28")).toBe("2024-02-29");
    expect(reconciliation.previousSlice("2024-03-01")).toBe("2024-02-29");
    expect(reconciliation.nextSlice("2025-12-31")).toBe("2026-01-01");
    expect(reconciliation.previousSlice("2026-01-01")).toBe("2025-12-31");
  });

  test("stops at the ends of the walk", () => {
    expect(reconciliation.previousSlice(CZ_NSS_FIRST_SLICE)).toBeNull();
    expect(reconciliation.previousSlice("2003-02-05")).toBe(CZ_NSS_FIRST_SLICE);
    // The tip is today; there is no slice past it to walk into.
    expect(reconciliation.nextSlice("2026-08-11")).toBeNull();
    expect(reconciliation.nextSlice("2026-08-10")).toBe("2026-08-11");
  });

  test("refuses a slice that is not a UTC calendar day", () => {
    expect(() => reconciliation.nextSlice("2026-06")).toThrow(
      "cz-nss slice is not a UTC calendar day",
    );
    expect(() => reconciliation.previousSlice("2026-06-10T00:00:00Z")).toThrow(
      "cz-nss slice is not a UTC calendar day",
    );
    expect(() => reconciliation.nextSlice("2026-02-30")).toThrow(
      "cz-nss slice is not a UTC calendar day",
    );
  });

  test("walk order is the ledger's lexicographic order", () => {
    // The ledger orders slices as plain strings, so every step forward must
    // also be a step up in byte order, and stepping back must undo it.
    let slice = "2025-12-27";
    for (let walked = 0; walked < 40; walked += 1) {
      const next = reconciliation.nextSlice(slice);
      expect(next).not.toBeNull();
      if (next === null) {
        return;
      }
      expect(next > slice).toBe(true);
      expect(reconciliation.previousSlice(next)).toBe(slice);
      slice = next;
    }
  });

  test("tip window is a fortnight, newest first", () => {
    const window = tipWindowSlices(reconciliation, new Date());
    expect(window).toHaveLength(14);
    expect(window.at(0)).toBe("2026-08-11");
    expect(window.at(-1)).toBe("2026-07-29");
  });

  test("tip window truncates at the first slice for a young source", () => {
    expect(
      tipWindowSlices(reconciliation, new Date("2003-02-06T00:00:00.000Z")),
    ).toEqual(["2003-02-06", "2003-02-05", "2003-02-04"]);
  });
});

// ── Parser and identity ──────────────────────────────────

describe("cz-nss listing rows", () => {
  test("reads the visible reference with or without a citation action", () => {
    const withCitation = parseResultRows(rowBlock(OPTIONAL_CITATION_ROW));
    const withoutCitationHtml = rowBlock(OPTIONAL_CITATION_ROW, {
      citationAction: CITATION_ACTION.ABSENT,
    });
    expect(withoutCitationHtml).not.toContain("Citace");
    expect(withoutCitationHtml).toContain(
      `/DokumentDetail/Index/${OPTIONAL_CITATION_ROW.documentId}`,
    );

    const withoutCitation = parseResultRows(withoutCitationHtml);
    expect(withoutCitation).toEqual(withCitation);
    expect(withoutCitation.at(0)).toMatchObject({
      caseNumber: "Xa 123/2003",
      documentId: OPTIONAL_CITATION_ROW.documentId,
      publishedCaseNumber: "Xa 123/2003 - 45",
    });
  });

  test("reads the reference, identity, date and type from their columns", () => {
    const rows = parseResultRows(rowBlock(MUNICIPAL_ROW));
    expect(rows).toHaveLength(1);
    // The sheet number comes off the docket and is kept beside it rather than
    // dropped.
    expect(rows.at(0)?.caseNumber).toBe("1 Az 4/2026");
    expect(rows.at(0)?.publishedCaseNumber).toBe("1 Az 4/2026 - 79");
    expect(rows.at(0)?.documentId).toBe("784237");
    expect(rows.at(0)?.documentUrl).toBe(
      `${BASE_URL}/DokumentDetail/Index/784237`,
    );
    expect(rows.at(0)?.decisionDate).toBe("10.06.2026");
    expect(rows.at(0)?.decisionType).toBe("Rozsudek");
  });

  test("normalizes non-breaking spaces in the visible reference", () => {
    const rows = parseResultRows(rowBlock(MUNICIPAL_ROW));

    expect(rows.at(0)?.caseNumber).toBe("1 Az 4/2026");
    expect(rows.at(0)?.publishedCaseNumber).toBe("1 Az 4/2026 - 79");
  });

  test("applies the reference length guard to the visible field", () => {
    const rows = parseResultRows(
      rowBlock({
        ...OPTIONAL_CITATION_ROW,
        displayedCaseNumber: "X".repeat(101),
      }),
    );

    expect(rows).toEqual([]);
  });

  test("keeps a visible docket with no sheet number", () => {
    const rows = parseResultRows(
      rowBlock({
        ...MUNICIPAL_ROW,
        citedCaseNumber: "1 Az 4/2026",
        displayedCaseNumber: "1&#xA0;Az&#xA0;4/2026",
      }),
    );

    expect(rows.at(0)?.caseNumber).toBe("1 Az 4/2026");
    expect(rows.at(0)?.publishedCaseNumber).toBe("1 Az 4/2026");
  });

  test("skips table blocks that are not decision rows", () => {
    const rows = parseResultRows(
      `<tbody><tr>
        <td>1</td><td></td><td>27.05.2003</td><td>Xa 123/2003 - 45</td>
      </tr></tbody>${rowBlock(REGIONAL_ROW)}`,
    );
    expect(rows.map((row) => row.caseNumber)).toEqual(["52 Af 4/2026"]);
  });

  test("parses every block of a page", () => {
    const rows = parseResultRows(
      searchPage({ statedCount: 2, rows: [MUNICIPAL_ROW, REGIONAL_ROW] }),
    );
    expect(rows.map((row) => row.caseNumber)).toEqual([
      "1 Az 4/2026",
      "52 Af 4/2026",
    ]);
  });

  // Production stored references such as `63 az 17/2026 - 28` as decision
  // types: a docket in the type field is a column out of place, not a type.
  test("a docket number where the type belongs is not stored as the type", () => {
    const docketTypedRow = rowBlock(MUNICIPAL_ROW).replace(
      "<td> Rozsudek </td>",
      "<td> 63&#xA0;Az&#xA0;17/2026&#xA0;-&#xA0;28 </td>",
    );
    expect(docketTypedRow).not.toContain("Rozsudek");
    const [row] = parseResultRows(docketTypedRow);
    expect(row?.caseNumber).toBe("1 Az 4/2026");
    expect(row?.decisionType).toBeUndefined();

    const detail = (value: string) =>
      parseCzNssDetailMetadata(
        `<div id="druhdokumentuavyrokrozhodnuti"><span class="det-textitle">Druh:</span><span class="det-textval" title="${value}">${value}</span></div>`,
      ).decisionType;
    expect(detail("Rozsudek")).toBe("Rozsudek");
    expect(detail("8 Afs 24/2025 - 50")).toBeUndefined();
  });

  test("finds nothing in a page that lists nothing", () => {
    expect(parseResultRows("")).toHaveLength(0);
    expect(parseResultRows(searchPage({ statedCount: 0, rows: [] }))).toEqual(
      [],
    );
  });

  test("keys a row on the portal's own document id", () => {
    const row = parseResultRows(rowBlock(MUNICIPAL_ROW)).at(0);
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }
    expect(czNssListingIdentity(row)).toEqual({
      type: "document",
      sourceDocumentId: "784237",
    });
    expect(listingIdentityKey(czNssListingIdentity(row))).toBe(
      "document:784237",
    );
  });

  test("two courts' decisions under one docket are two keys", () => {
    // The portal carries the regional and city administrative courts
    // alongside the NSS, and their dockets are numbered per court; keyed on
    // the docket, two unrelated decisions were one row.
    const municipal = parseResultRows(rowBlock(MUNICIPAL_ROW)).at(0);
    const regional = parseResultRows(
      rowBlock({
        ...REGIONAL_ROW,
        citedCaseNumber: MUNICIPAL_ROW.citedCaseNumber,
        displayedCaseNumber: MUNICIPAL_ROW.displayedCaseNumber,
      }),
    ).at(0);
    expect(municipal).toBeDefined();
    expect(regional).toBeDefined();
    if (municipal === undefined || regional === undefined) {
      return;
    }
    expect(regional.caseNumber).toBe(municipal.caseNumber);
    expect(listingIdentityKey(czNssListingIdentity(regional))).not.toBe(
      listingIdentityKey(czNssListingIdentity(municipal)),
    );
  });

  test("a legacy payload without a document link has nothing to key on", () => {
    const row: ParsedRow = {
      caseNumber: "1 Az 4/2026",
      publishedCaseNumber: undefined,
      decisionDate: undefined,
      decisionType: undefined,
      outcome: undefined,
      documentUrl: undefined,
      documentId: undefined,
    };
    // Nothing can be read for it, now or later, so counting it as missing
    // would keep its slice short forever.
    expect(czNssListingIdentity(row)).toEqual({ type: "unidentifiable" });
    expect(listingIdentityKey(czNssListingIdentity(row))).toBeNull();
    expect(
      czNssListingIdentity({
        ...row,
        documentId: "9".repeat(SOURCE_DOCUMENT_ID_MAX_LENGTH + 1),
      }),
    ).toEqual({ type: "unidentifiable" });
  });
});

// ── Page arithmetic ──────────────────────────────────────

describe("cz-nss page arithmetic", () => {
  test("the two page sizes the portal serves are not the same size", () => {
    // Every case below is vacuous under one size for both.
    expect(CZ_NSS_CONTINUATION_PAGE_ROWS).not.toBe(CZ_NSS_FIRST_PAGE_ROWS);
  });

  const cases = [
    { statedCount: 0, pages: 0, rows: [] },
    { statedCount: 1, pages: 1, rows: [1] },
    { statedCount: 40, pages: 1, rows: [40] },
    { statedCount: 41, pages: 2, rows: [40, 1] },
    { statedCount: 60, pages: 2, rows: [40, 20] },
    { statedCount: 61, pages: 3, rows: [40, 20, 1] },
    { statedCount: 68, pages: 3, rows: [40, 20, 8] },
  ] as const;

  for (const { pages, rows, statedCount } of cases) {
    test(`a day of ${statedCount} records spans ${pages} pages`, () => {
      expect(czNssTotalPages(statedCount)).toBe(pages);
      expect(
        rows.map((_, page) => czNssExpectedRows({ page, statedCount })),
      ).toEqual([...rows]);
      // Every stated record lands on exactly one page, and no page expects a
      // row past the day's end.
      expect(rows.reduce((sum, count) => sum + count, 0)).toBe(statedCount);
      expect(czNssExpectedRows({ page: pages, statedCount })).toBe(0);
    });
  }
});

// ── Listing walk ─────────────────────────────────────────

describe("cz-nss listSlicePage", () => {
  afterEach(() => {
    testFetchState.restore();
  });

  test("searches the day the slice names", async () => {
    const { requests } = installStub({
      search: [
        htmlResponse(
          searchPage({ statedCount: 2, rows: [MUNICIPAL_ROW, REGIONAL_ROW] }),
        ),
      ],
    });

    const listed = await reconciliation.listSlicePage({
      slice: SLICE,
      page: 0,
    });

    const search = requests.at(-1);
    expect({ method: search?.method, url: search?.url }).toEqual({
      method: "POST",
      url: `${BASE_URL}/Home/Index`,
    });
    // The court's own date field, in its own format.
    expect(search?.body).toContain("HodnotaDatumACasOd=10.06.2026");
    expect(listed.totalPages).toBe(1);
    expect(listed.items.map(({ identity }) => identity)).toEqual([
      { type: "document", sourceDocumentId: MUNICIPAL_ROW.documentId },
      { type: "document", sourceDocumentId: REGIONAL_ROW.documentId },
    ]);
  });

  test("establishes its own session when it holds none", async () => {
    // The adapter's session cache is module-level, so it is shared with every
    // other suite in this process and its state cannot be assumed. A failed
    // search drops it, which is the adapter's own way of reaching the one
    // state this asserts about.
    const { requests } = installStub({
      search: [
        htmlResponse("upstream failure", 503),
        htmlResponse(searchPage({ statedCount: 1, rows: [MUNICIPAL_ROW] })),
      ],
    });
    await rejectionOf(reconciliation.listSlicePage({ slice: SLICE, page: 0 }));
    requests.length = 0;

    await reconciliation.listSlicePage({ slice: SLICE, page: 0 });

    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `GET ${BASE_URL}/`,
      `POST ${BASE_URL}/Home/Index`,
    ]);
  });

  test("lists without fetching any document", async () => {
    const { requests } = installStub({
      search: [
        htmlResponse(
          searchPage({ statedCount: 2, rows: [MUNICIPAL_ROW, REGIONAL_ROW] }),
        ),
      ],
    });

    await reconciliation.listSlicePage({ slice: SLICE, page: 0 });

    expect(
      requests.filter(({ url }) => url.includes("/Dokument")),
    ).toHaveLength(0);
  });

  test("payloads replay through buildDecision", async () => {
    installStub({
      search: [
        htmlResponse(searchPage({ statedCount: 1, rows: [MUNICIPAL_ROW] })),
      ],
    });

    const listed = await reconciliation.listSlicePage({
      slice: SLICE,
      page: 0,
    });
    const payload = listed.items.at(0)?.payload;
    // The loop parks the payload as JSONB, so the round trip is the contract.
    expect(throughJsonb(payload)).toEqual({
      caseNumber: "1 Az 4/2026",
      // Parked with the row, because the sheet is only recoverable from the
      // reference as published and the build runs days after the listing.
      publishedCaseNumber: "1 Az 4/2026 - 79",
      decisionDate: "10.06.2026",
      decisionType: "Rozsudek",
      documentUrl: `${BASE_URL}/DokumentDetail/Index/784237`,
      documentId: "784237",
    });
  });

  test("derives the page count from the court's own record count", async () => {
    const statedCount = CZ_NSS_FIRST_PAGE_ROWS + 10;
    installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ],
    });

    // A day whose count runs past one page is two pages.
    expect(
      (await reconciliation.listSlicePage({ slice: SLICE, page: 0 }))
        .totalPages,
    ).toBe(2);
  });

  test("pages a day of 68 records as 40 inline then 20 and 8", async () => {
    // The day that exposed this: 68 decisions, of which the inline page
    // carries 40 and the continuation endpoint serves 20 at a time.
    const statedCount = 68;
    const { requests } = installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
        htmlResponse(
          searchPage({
            statedCount,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ],
      continuation: [
        htmlResponse(
          fullPageRows(CZ_NSS_CONTINUATION_PAGE_ROWS)
            .map((row) => rowBlock(row))
            .join("\n"),
        ),
        htmlResponse(
          fullPageRows(8)
            .map((row) => rowBlock(row))
            .join("\n"),
        ),
      ],
    });

    const second = await reconciliation.listSlicePage({
      slice: SLICE,
      page: 1,
    });
    const third = await reconciliation.listSlicePage({ slice: SLICE, page: 2 });

    expect(second.totalPages).toBe(3);
    expect(second.items).toHaveLength(CZ_NSS_CONTINUATION_PAGE_ROWS);
    expect(third.totalPages).toBe(3);
    expect(third.items).toHaveLength(8);

    // The engine's page index is the portal's own `pageNum`.
    const paginated = requests.filter(({ url }) =>
      url.endsWith("/Home/MyResTRowsCont"),
    );
    expect(
      paginated.map(({ body }) => new URLSearchParams(body).get("pageNum")),
    ).toEqual(["1", "2"]);
  });

  test("refuses a first page shorter than the stated count requires", async () => {
    // The exact shape a changed results table would produce: the count still
    // says 50, the parser recovers two rows. Returning them would record the
    // day as holding two decisions and settle it.
    installStub({
      search: [
        htmlResponse(
          searchPage({ statedCount: 50, rows: [MUNICIPAL_ROW, REGIONAL_ROW] }),
        ),
      ],
    });

    const error = await rejectionOf(
      reconciliation.listSlicePage({ slice: SLICE, page: 0 }),
    );
    expect(error).toMatchObject({
      name: "PublisherPageError",
      stopKind: "adapter_error",
      message: expect.stringContaining("carried 2 of the 40 rows"),
    });
  });

  test("classifies a short continuation as unusable before settling the slice", async () => {
    installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: CZ_NSS_FIRST_PAGE_ROWS + 2,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ],
      continuation: [htmlResponse(rowBlock(REGIONAL_ROW))],
    });

    expect(
      await rejectionOf(
        reconciliation.listSlicePage({ slice: SLICE, page: 1 }),
      ),
    ).toMatchObject({
      name: "PublisherPageError",
      stopKind: "adapter_error",
      message: expect.stringContaining("carried 1 of the 2 rows"),
    });
  });

  test("refuses a continuation page the endpoint answered empty", async () => {
    // A 200 with no body is how the endpoint answers a query it does not
    // recognise; read as the end of the day it would lose every row past the
    // first page, permanently.
    installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: CZ_NSS_FIRST_PAGE_ROWS + 10,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ],
      continuation: [htmlResponse("")],
    });

    const error = await rejectionOf(
      reconciliation.listSlicePage({ slice: SLICE, page: 1 }),
    );

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("answered no rows for page 1");
  });

  test("asks the portal's own continuation endpoint for a later page", async () => {
    const { requests } = installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: CZ_NSS_FIRST_PAGE_ROWS + 1,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ],
      continuation: [htmlResponse(rowBlock(REGIONAL_ROW))],
    });

    const listed = await reconciliation.listSlicePage({
      slice: SLICE,
      page: 1,
    });

    const paginated = requests.at(-1);
    expect(paginated?.url).toBe(`${BASE_URL}/Home/MyResTRowsCont`);
    const body = new URLSearchParams(paginated?.body ?? "");
    // The field names infiniteScroll.js posts, and the query decoded out of
    // the page's JavaScript string literal.
    expect(body.get("vyhledavaciPodminky")).toBe(CURR_PARAMS_DECODED);
    // The date-range condition carries no nested quoting, so this is the byte
    // string the endpoint has always been posted, unchanged.
    expect(body.get("zobrazeniVysledkuId")).toBe("1");
    expect(body.get("pageNum")).toBe("1");
    expect(body.get("resultOrder")).toBe(CURR_SORT);
    expect(listed.items.map(({ identity }) => identity)).toEqual([
      { type: "document", sourceDocumentId: REGIONAL_ROW.documentId },
    ]);
  });

  test("a codelist condition reaches the endpoint as the JSON the portal wrote", async () => {
    const { requests } = installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: CZ_NSS_FIRST_PAGE_ROWS + 1,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
            scriptParams: CURR_PARAMS_CODELIST_JSON,
          }),
        ),
      ],
      continuation: [htmlResponse(rowBlock(REGIONAL_ROW))],
    });

    await reconciliation.listSlicePage({ slice: SLICE, page: 1 });

    const posted = new URLSearchParams(requests.at(-1)?.body ?? "").get(
      "vyhledavaciPodminky",
    );
    expect(posted).toBe(CURR_PARAMS_CODELIST_DECODED);
    // The endpoint reconstructs the search by parsing this, so the assertion
    // that matters is not the byte string but that it is still JSON: the
    // escaped backslashes around each codelist title are exactly what a
    // reader resolving `\\uXXXX` on its own destroys.
    expect(() => {
      JSON.parse(posted ?? "");
    }).not.toThrow();
  });

  test("a literal ending at an escaped apostrophe is not truncated", async () => {
    // The portal quotes these literals with apostrophes, so a value holding
    // one escapes it. Ending the literal at any apostrophe posts a prefix of
    // the query, which the endpoint does not recognise.
    const { requests } = installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: CZ_NSS_FIRST_PAGE_ROWS + 1,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
            scriptParams: `[{${BACKSLASH}u0022Nazev${BACKSLASH}u0022:${BACKSLASH}u0022d${BACKSLASH}'Artagnan${BACKSLASH}u0022}]`,
          }),
        ),
      ],
      continuation: [htmlResponse(rowBlock(REGIONAL_ROW))],
    });

    await reconciliation.listSlicePage({ slice: SLICE, page: 1 });

    expect(
      new URLSearchParams(requests.at(-1)?.body ?? "").get(
        "vyhledavaciPodminky",
      ),
    ).toBe('[{"Nazev":"d\'Artagnan"}]');
  });

  test("a day the court states no records for is empty, not short", async () => {
    installStub({
      search: [htmlResponse(searchPage({ statedCount: 0, rows: [] }))],
    });

    expect(
      await reconciliation.listSlicePage({ slice: "2026-08-09", page: 0 }),
    ).toEqual({ items: [], totalPages: 0, publisherCount: 0 });
  });

  test("a failed search throws rather than reporting an empty day", async () => {
    installStub({ search: [htmlResponse("upstream failure", 503)] });

    expect(
      await rejectionOf(
        reconciliation.listSlicePage({ slice: SLICE, page: 0 }),
      ),
    ).toMatchObject({
      message: "NSS search failed: 503",
      stopKind: "source_unreachable",
    });
  });

  test("a recorded results page with its count removed holds the day", async () => {
    installStub({ search: [htmlResponse(UNCOUNTED_SEARCH_PAGE)] });

    const error = await rejectionOf(
      reconciliation.listSlicePage({ slice: SLICE, page: 0 }),
    );
    expect(error).toMatchObject({
      name: "PublisherPageError",
      diagnostic: "missing-result-count",
      message: expect.stringContaining("stated no result count"),
      stopKind: "adapter_error",
    });
  });

  test.each([
    [
      "challenge body",
      '<script src="/_Incapsula_Resource"></script>',
      {},
      "publisher_refusal",
    ],
    [
      "challenge header",
      "",
      { "cf-mitigated": "challenge" },
      "publisher_refusal",
    ],
    ["maintenance", MAINTENANCE_PAGE, {}, "source_unreachable"],
    [
      "search form without its token",
      SESSION_PAGE.replace(' value="token-for-tests"', ""),
      {},
      "adapter_error",
    ],
  ] as const)(
    "classifies a landing %s before submitting any search",
    async (_label, body, headers, stopKind) => {
      setSystemTime(new Date("2100-01-01T00:00:00Z"));
      try {
        const { requests } = installStub({
          landing: () => htmlResponse(body, 200, headers),
        });
        expect(
          await rejectionOf(
            reconciliation.listSlicePage({ slice: SLICE, page: 0 }),
          ),
        ).toMatchObject({ name: "PublisherPageError", stopKind });
        expect(requests.map(({ method, url }) => ({ method, url }))).toEqual([
          { method: "GET", url: `${BASE_URL}/` },
        ]);
      } finally {
        setSystemTime();
      }
    },
  );

  test("a page contradicting its own count throws", async () => {
    installStub({
      search: [
        htmlResponse(searchPage({ statedCount: 0, rows: [MUNICIPAL_ROW] })),
      ],
    });

    expect(
      await rejectionOf(
        reconciliation.listSlicePage({ slice: SLICE, page: 0 }),
      ),
    ).toMatchObject({
      message: `NSS stated no records for ${SLICE} while rendering result rows`,
      stopKind: "adapter_error",
    });
  });

  test("a results page with no pagination state throws", async () => {
    installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: 50,
            rows: [MUNICIPAL_ROW],
            withScript: false,
          }),
        ),
      ],
    });

    expect(
      await rejectionOf(
        reconciliation.listSlicePage({ slice: SLICE, page: 1 }),
      ),
    ).toMatchObject({
      message: `NSS results for ${SLICE} carried no pagination state`,
      stopKind: "adapter_error",
    });
  });

  test("a failed continuation request throws", async () => {
    installStub({
      search: [
        htmlResponse(searchPage({ statedCount: 50, rows: [MUNICIPAL_ROW] })),
      ],
      continuation: [htmlResponse("upstream failure", 500)],
    });

    expect(
      await rejectionOf(
        reconciliation.listSlicePage({ slice: SLICE, page: 1 }),
      ),
    ).toMatchObject({
      message: "NSS pagination failed: 500",
      stopKind: "source_unreachable",
    });
  });
});

// ── Crawl cursor ─────────────────────────────────────────

describe("cz-nss fetchPage", () => {
  beforeEach(() => {
    setSystemTime(new Date("2026-08-11T09:30:00.000Z"));
  });

  afterEach(() => {
    testFetchState.restore();
  });

  afterAll(() => {
    setSystemTime();
  });

  test.each(["stored", "failed write"])(
    "a refused rich document keeps the settled prefix and honors its cooldown (%s)",
    async (gateWrite) => {
      installStub({
        search: [
          htmlResponse(
            searchPage({
              statedCount: 3,
              rows: [MUNICIPAL_ROW, REGIONAL_ROW, OPTIONAL_CITATION_ROW],
            }),
          ),
        ],
      });
      const served = globalThis.fetch;
      const documents: string[] = [];
      testFetchState.set(
        asFetchMock(
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(
              input instanceof Request ? input.url : String(input),
            );
            if (url.pathname.startsWith("/DokumentOriginal/Html/")) {
              documents.push(url.pathname);
            }
            if (
              url.pathname ===
              `/DokumentOriginal/Html/${REGIONAL_ROW.documentId}`
            ) {
              return new Response(null, { headers: { "Retry-After": "60" } });
            }
            return await served(input, init);
          },
        ),
      );

      let now = Temporal.Now.instant().epochMilliseconds;
      const gate = publisherGateRedisFixture(() => now);
      const dependencies = {
        redis: () => ({
          send: async (command: string, args: string[]) => {
            if (
              gateWrite === "failed write" &&
              args[2]?.endsWith(":cooldown") &&
              args[3] !== undefined
            ) {
              return await Promise.reject(
                new Error("Fixture cooldown write failed"),
              );
            }
            return await gate.redis.send(command, args);
          },
        }),
        sleep: async (ms: number) => {
          now += ms;
        },
      };
      const page = (
        await withPublisherGateFixture(
          dependencies,
          async () => await czNssAdapter.fetchPage(`${SLICE}:0`, {}),
        )
      ).unwrap();
      expect(
        page.decisions.map((decision) => decision.sourceDocumentId),
      ).toEqual([MUNICIPAL_ROW.documentId]);
      expect(page.nextCursor).toBe(
        JSON.stringify({
          date: SLICE,
          page: 0,
          heldDocumentId: REGIONAL_ROW.documentId,
        }),
      );
      expect(page.orderedDocumentHold).toMatchObject({
        state: {
          documentId: REGIONAL_ROW.documentId,
          marker: {
            stopKind: "publisher_refusal",
            retryAfter: "60",
            consecutiveCycles: 1,
          },
        },
        resumeCursor: JSON.stringify({
          date: SLICE,
          page: 0,
          heldDocumentId: REGIONAL_ROW.documentId,
          resumeAfterHeld: true,
        }),
      });
      expect(documents).toEqual([
        `/DokumentOriginal/Html/${MUNICIPAL_ROW.documentId}`,
        `/DokumentOriginal/Html/${REGIONAL_ROW.documentId}`,
      ]);
      const hold = page.orderedDocumentHold?.state;
      expect(gate.cooldownUntil() > now).toBe(gateWrite === "stored");
      const cooling = await withPublisherGateFixture(
        dependencies,
        async () =>
          await czNssAdapter.fetchPage(page.nextCursor, {
            [ORDERED_DOCUMENT_HOLD_KEY]: hold,
          }),
      );
      expect(cooling.isErr() && cooling.error.stopKind).toBe(
        "publisher_refusal",
      );
      expect(documents).toEqual([
        `/DokumentOriginal/Html/${MUNICIPAL_ROW.documentId}`,
        `/DokumentOriginal/Html/${REGIONAL_ROW.documentId}`,
      ]);
    },
  );

  test.each(["header", "body"] as const)(
    "a challenge by %s on a rich document stops the source before the next row",
    async (evidence) => {
      const { requests } = installStub({
        search: [
          htmlResponse(
            searchPage({
              statedCount: 3,
              rows: [MUNICIPAL_ROW, REGIONAL_ROW, OPTIONAL_CITATION_ROW],
            }),
          ),
        ],
        htmlDocument: ({ pathname }) => {
          if (!pathname.endsWith(`/${REGIONAL_ROW.documentId}`)) {
            return undefined;
          }
          return evidence === "header"
            ? htmlResponse("", 200, { "cf-mitigated": "challenge" })
            : htmlResponse(
                '<html><script src="/_Incapsula_Resource"></script></html>',
              );
        },
      });
      const attempt = await czNssAdapter.fetchPage(`${SLICE}:0`, {});
      expect(attempt.isErr() && attempt.error).toMatchObject({
        stopKind: "publisher_refusal",
        refusalScope: "source",
      });
      expect(
        requests
          .map(({ url }) => new URL(url).pathname)
          .filter((path) => path.startsWith("/DokumentOriginal/")),
      ).toEqual([
        `/DokumentOriginal/Html/${MUNICIPAL_ROW.documentId}`,
        `/DokumentOriginal/Html/${REGIONAL_ROW.documentId}`,
      ]);
      expect(
        requests.some(({ url }) =>
          url.includes(OPTIONAL_CITATION_ROW.documentId),
        ),
      ).toBe(false);
    },
  );

  test.each(["still exists", "no longer exists"] as const)(
    "reopens the first page when a held row moves back and its old page %s",
    async (oldPage) => {
      const inline = fullPageRows(CZ_NSS_FIRST_PAGE_ROWS);
      const hadFollowingRow = oldPage === "still exists";
      const following = hadFollowingRow ? [OPTIONAL_CITATION_ROW] : [];
      const continuation = [REGIONAL_ROW, ...following];
      const count = inline.length + continuation.length;
      const { requests } = installStub({
        search: [
          htmlResponse(searchPage({ statedCount: count, rows: inline })),
          htmlResponse(
            searchPage({
              statedCount: count - 1,
              rows: [...inline.slice(1), REGIONAL_ROW],
            }),
          ),
        ],
        continuation: [
          htmlResponse(continuation.map((row) => rowBlock(row)).join("\n")),
        ],
      });
      const served = globalThis.fetch;
      let heldReads = 0;
      testFetchState.set(
        asFetchMock(async (input, init) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : String(input),
          );
          if (
            pathname === `/DokumentOriginal/Html/${REGIONAL_ROW.documentId}`
          ) {
            heldReads += 1;
            if (heldReads === 1) {
              return new Response(null, {
                headers: { "Retry-After": "60" },
              });
            }
          }
          return await served(input, init);
        }),
      );

      const held = (await czNssAdapter.fetchPage(`${SLICE}:1`, {})).unwrap();
      const state = held.orderedDocumentHold?.state;
      expect(state?.documentId).toBe(REGIONAL_ROW.documentId);
      expect(held.nextCursor).toBe(
        JSON.stringify({
          date: SLICE,
          page: 1,
          heldDocumentId: REGIONAL_ROW.documentId,
        }),
      );
      const deadline =
        state?.marker.cooldownUntil ??
        panic("Expected the publisher's cooldown");
      setSystemTime(new Date(deadline));
      const resumed = (
        await czNssAdapter.fetchPage(held.nextCursor, {
          [ORDERED_DOCUMENT_HOLD_KEY]: state,
        })
      ).unwrap();

      expect(resumed.decisions.map((row) => row.sourceDocumentId)).toEqual([
        REGIONAL_ROW.documentId,
      ]);
      expect(resumed.nextCursor).toBe(
        hadFollowingRow ? `${SLICE}:1` : "2026-06-11:0",
      );
      expect(heldReads).toBe(2);
      expect(
        requests.filter(({ url }) => url.includes("/Home/MyResTRowsCont")),
      ).toHaveLength(1);
    },
  );

  test("restarts the day when an anchored continuation no longer contains the held row", async () => {
    const inline = fullPageRows(CZ_NSS_FIRST_PAGE_ROWS);
    const { requests } = installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount:
              CZ_NSS_FIRST_PAGE_ROWS + CZ_NSS_CONTINUATION_PAGE_ROWS + 1,
            rows: inline,
          }),
        ),
      ],
      continuation: [htmlResponse(rowBlock(OPTIONAL_CITATION_ROW))],
    });
    const cursor = JSON.stringify({
      date: SLICE,
      page: 2,
      heldDocumentId: REGIONAL_ROW.documentId,
    });

    const rewound = (await czNssAdapter.fetchPage(cursor, {})).unwrap();
    expect(rewound.nextCursor).toBe(`${SLICE}:1`);
    expect(rewound.decisions.map((row) => row.sourceDocumentId)).toEqual(
      inline.map((row) => row.documentId),
    );
    expect(
      requests.filter(({ url }) => url.includes("/Home/MyResTRowsCont")),
    ).toHaveLength(1);
  }, 30_000);

  test.each(["form only", "document with a form"] as const)(
    "classifies a rich HTML response containing a %s",
    async (format) => {
      const form = '<form><input type="password"><div>Sign in</div></form>';
      const html =
        format === "form only"
          ? `<html><body>${form}</body></html>`
          : DOCUMENT_HTML.replace("</body>", () => `${form}</body>`);
      const { requests } = installStub({
        search: [
          htmlResponse(searchPage({ statedCount: 1, rows: [MUNICIPAL_ROW] })),
        ],
        htmlDocument: () => htmlResponse(html),
      });

      const page = (await czNssAdapter.fetchPage(`${SLICE}:0`, {})).unwrap();
      if (format === "form only") {
        expect(page.decisions).toEqual([]);
        expect(page.orderedDocumentHold?.state).toMatchObject({
          documentId: MUNICIPAL_ROW.documentId,
          marker: { stopKind: "publisher_refusal" },
        });
      } else {
        expect(page.orderedDocumentHold).toBeUndefined();
        expect(page.decisions.at(0)?.fulltext).toContain(
          "Kasační stížnost se zamítá",
        );
      }
      expect(
        requests.some(({ url }) => url.includes("/DokumentOriginal/Text/")),
      ).toBe(false);
    },
  );

  test("an uncounted search checkpoints a retry at the saved page and refreshes the session", async () => {
    const { requests } = installStub({
      search: [
        htmlResponse(UNCOUNTED_SEARCH_PAGE),
        htmlResponse(
          searchPage({ statedCount: 0, rows: [], withScript: false }),
        ),
      ],
    });
    const cursor = `${SLICE}:0`;
    const recording = installRecordingLogger();
    const retry = (
      await czNssAdapter.fetchPage(cursor, {}).finally(recording.restore)
    ).unwrap();
    expect(recording.at("WARN")).toContainEqual(
      expect.objectContaining({
        message: "case_law.ingestion.nss_count_retry",
        attributes: expect.objectContaining({
          date: SLICE,
          page: 0,
          attempts: 1,
        }),
      }),
    );
    expect(retry).toEqual({
      decisions: [],
      holdCheckpoint: { stopKind: "adapter_error" },
      publisherRequest: PUBLISHER_REQUEST.FAILED,
      nextCursor: JSON.stringify({
        date: SLICE,
        page: 0,
        missingCountAttempts: 1,
      }),
    });
    const sessionReads = requests.filter(
      ({ method }) => method === "GET",
    ).length;
    const retried = await czNssAdapter.fetchPage(retry.nextCursor, {});
    expect(Result.isError(retried)).toBe(false);
    expect(Result.isError(retried) ? null : retried.value.nextCursor).toBe(
      "2026-06-11:0",
    );
    expect(requests.filter(({ method }) => method === "GET").length).toBe(
      sessionReads + 1,
    );
  });

  test("after the count budget an uncounted day fails visibly and stays at the same page", async () => {
    const { requests } = installStub({
      search: [
        htmlResponse(UNCOUNTED_SEARCH_PAGE),
        htmlResponse(UNCOUNTED_SEARCH_PAGE),
        htmlResponse(UNCOUNTED_SEARCH_PAGE),
        htmlResponse(UNCOUNTED_SEARCH_PAGE),
        htmlResponse(
          searchPage({ statedCount: 0, rows: [], withScript: false }),
        ),
      ],
    });
    const start = `${SLICE}:1`;
    const first = (await czNssAdapter.fetchPage(start, {})).unwrap();
    expect(first.holdCheckpoint).toEqual({ stopKind: "adapter_error" });
    expect(first.nextCursor).toBe(
      JSON.stringify({ date: SLICE, page: 1, missingCountAttempts: 1 }),
    );
    const second = (
      await czNssAdapter.fetchPage(first.nextCursor, {})
    ).unwrap();
    expect(second.holdCheckpoint).toEqual({ stopKind: "adapter_error" });
    expect(second.nextCursor).toBe(
      JSON.stringify({ date: SLICE, page: 1, missingCountAttempts: 2 }),
    );
    for (const searchCount of [3, 4]) {
      const held = await czNssAdapter.fetchPage(second.nextCursor, {});
      expect(held.isErr() && held.error).toMatchObject({
        name: "PublisherPageError",
        diagnostic: "missing-result-count",
        message: expect.stringContaining(
          `${SLICE} (page 1) still stated no result count after 3 attempts`,
        ),
        cursor: start,
        stopKind: "adapter_error",
      });
      expect(requests.filter(({ method }) => method === "POST")).toHaveLength(
        searchCount,
      );
    }

    const recovered = (
      await czNssAdapter.fetchPage(second.nextCursor, {})
    ).unwrap();
    expect(recovered.nextCursor).toBe("2026-06-11:0");
  });

  test.each([
    ["uncounted listing", UNCOUNTED_SEARCH_PAGE, "adapter_error", 2],
    ["search form without listing", SESSION_PAGE, "source_unreachable", 0],
    ["maintenance page", MAINTENANCE_PAGE, "source_unreachable", 0],
    [
      "contradictory listing",
      searchPage({ statedCount: 0, rows: [MUNICIPAL_ROW] }),
      "adapter_error",
      0,
    ],
    [
      "contradictory listing with an unparseable row",
      searchPage({
        statedCount: 0,
        rows: [{ ...MUNICIPAL_ROW, displayedCaseNumber: "X".repeat(101) }],
      }),
      "adapter_error",
      0,
    ],
    [
      "publisher challenge",
      '<script src="/_Incapsula_Resource"></script>',
      "publisher_refusal",
      0,
    ],
  ])(
    "holds a saved day after %s",
    async (_label, html, stopKind, missingCountAttempts) => {
      installStub({
        search: [
          htmlResponse(html),
          htmlResponse(
            searchPage({ statedCount: 0, rows: [], withScript: false }),
          ),
        ],
      });
      const cursor = JSON.stringify({
        date: SLICE,
        page: 0,
        missingCountAttempts,
      });
      const result = await czNssAdapter.fetchPage(cursor, {});
      expect(
        Result.isError(result)
          ? result.error.stopKind
          : result.value.nextCursor,
      ).toBe(stopKind);
      const recovered = (await czNssAdapter.fetchPage(cursor, {})).unwrap();
      expect(recovered.nextCursor).toBe("2026-06-11:0");
    },
  );

  test.each([
    ["Retry-After on a counted zero", { "Retry-After": "60" }, 0, []],
    [
      "challenge header on a counted listing",
      { "cf-mitigated": "challenge" },
      1,
      [MUNICIPAL_ROW],
    ],
  ] as const)(
    "refuses %s without settling the day",
    async (_label, headers, statedCount, rows) => {
      const { requests } = installStub({
        search: [htmlResponse(searchPage({ statedCount, rows }), 200, headers)],
      });
      const result = await czNssAdapter.fetchPage(`${SLICE}:0`, {});
      expect(result.isErr() && result.error.stopKind).toBe("publisher_refusal");
      expect(requests.filter(({ method }) => method === "POST")).toHaveLength(
        1,
      );
    },
  );

  test("a challenge header on an uncounted listing does not consume the count budget", async () => {
    installStub({
      search: [
        htmlResponse(UNCOUNTED_SEARCH_PAGE, 200, {
          "cf-mitigated": "challenge",
        }),
      ],
    });
    const result = await czNssAdapter.fetchPage(`${SLICE}:0`, {});
    expect(result.isErr() && result.error).toMatchObject({
      stopKind: "publisher_refusal",
      diagnostic: undefined,
    });
  });

  test("a caught-up day still returns its decisions at the current cursor", async () => {
    installStub({
      search: [
        htmlResponse(searchPage({ statedCount: 1, rows: [MUNICIPAL_ROW] })),
      ],
    });
    const cursor = "2026-08-11:0";
    const page = (await czNssAdapter.fetchPage(cursor, {})).unwrap();
    expect(page.nextCursor).toBe(cursor);
    expect(
      page.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
    ).toEqual([MUNICIPAL_ROW.documentId]);
    expect(page.orderedDocumentHold).toBeUndefined();
  });

  test("accepts a counted non-empty listing carrying Retry-After", async () => {
    installStub({
      search: [
        htmlResponse(
          searchPage({ statedCount: 1, rows: [MUNICIPAL_ROW] }),
          200,
          {
            "Retry-After": "60",
          },
        ),
      ],
    });
    const page = (await czNssAdapter.fetchPage(`${SLICE}:0`, {})).unwrap();
    expect(
      page.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
    ).toEqual([MUNICIPAL_ROW.documentId]);
    expect(page.nextCursor).toBe("2026-06-11:0");
  });

  test("holds the cursor when a counted listing supplies no readable rows", async () => {
    installStub({
      search: [htmlResponse(searchPage({ statedCount: 1, rows: [] }))],
    });

    const result = await czNssAdapter.fetchPage(`${SLICE}:0`, {});
    expect(result.isErr() && result.error.stopKind).toBe("adapter_error");
  });

  test.each([
    ["a maintenance page", MAINTENANCE_PAGE, "source_unreachable"],
    [
      "an unparseable result fragment",
      rowBlock({ ...MUNICIPAL_ROW, displayedCaseNumber: "X".repeat(101) }),
      "adapter_error",
    ],
  ] as const)(
    "holds a continuation when it receives %s",
    async (_label, html, stopKind) => {
      installStub({
        search: [
          htmlResponse(
            searchPage({
              statedCount: CZ_NSS_FIRST_PAGE_ROWS + 1,
              rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
            }),
          ),
        ],
        continuation: [htmlResponse(html)],
      });

      const result = await czNssAdapter.fetchPage(`${SLICE}:1`, {});
      expect(result.isErr() && result.error.stopKind).toBe(stopKind);
    },
  );

  test("short parsed pages account for their gaps and advance across the whole stated day", async () => {
    const recording = installRecordingLogger();
    try {
      const malformed = rowBlock({
        ...MUNICIPAL_ROW,
        displayedCaseNumber: "X".repeat(101),
      });
      expect(parseResultRows(malformed)).toHaveLength(0);
      installStub({
        search: [
          htmlResponse(
            searchPage({ statedCount: 2, rows: [MUNICIPAL_ROW] }) + malformed,
          ),
        ],
      });
      const short = (await czNssAdapter.fetchPage(`${SLICE}:0`, {})).unwrap();
      expect(
        short.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
      ).toEqual([MUNICIPAL_ROW.documentId]);
      expect(short.itemBuildFailures).toEqual([
        { kind: "listing_invalid", reference: null },
      ]);
      expect(short.nextCursor).toBe("2026-06-11:0");

      installStub({
        search: Array.from({ length: 3 }, () =>
          htmlResponse(searchPage({ statedCount: 61, rows: [MUNICIPAL_ROW] })),
        ),
        continuation: [
          htmlResponse(rowBlock(MUNICIPAL_ROW) + malformed),
          htmlResponse(rowBlock(MUNICIPAL_ROW)),
        ],
      });
      const first = (await czNssAdapter.fetchPage(`${SLICE}:0`, {})).unwrap();
      expect(first.itemBuildFailures?.length).toBe(39);
      expect(first.itemBuildFailures?.at(0)?.kind).toBe("listing_invalid");
      expect(first.nextCursor).toBe(`${SLICE}:1`);
      const second = (
        await czNssAdapter.fetchPage(first.nextCursor, {})
      ).unwrap();
      expect(second.itemBuildFailures?.length).toBe(19);
      expect(second.nextCursor).toBe(`${SLICE}:2`);
      const third = (
        await czNssAdapter.fetchPage(second.nextCursor, {})
      ).unwrap();
      expect(third.itemBuildFailures?.length).toBe(0);
      expect(third.nextCursor).toBe("2026-06-11:0");
      expect(
        recording.records.filter(
          ({ message }) => message === "case_law.ingestion.nss_listing_gap",
        ),
      ).toHaveLength(3);
    } finally {
      recording.restore();
    }
  }, 30_000);

  test("a counted day without pagination state fails", async () => {
    installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: 1,
            rows: [MUNICIPAL_ROW],
            withScript: false,
          }),
        ),
      ],
    });
    const result = await czNssAdapter.fetchPage(`${SLICE}:0`, {});
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.message).toContain("carried no pagination state");
    }
  });

  test("a persisted plain cursor resumes its date and continuation page", async () => {
    // A continuation page is full at half the inline page's size, so a crawl
    // measuring it against the inline size ends the day here and never asks
    // for the records past it.
    installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: 68,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ],
      continuation: [
        htmlResponse(
          fullPageRows(CZ_NSS_CONTINUATION_PAGE_ROWS)
            .map((row) => rowBlock(row))
            .join("\n"),
        ),
      ],
    });

    const page = await czNssAdapter.fetchPage(`${SLICE}:1`, {});

    const resumed = page.unwrap();
    expect(
      resumed.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
    ).toEqual(
      fullPageRows(CZ_NSS_CONTINUATION_PAGE_ROWS).map(
        ({ documentId }) => documentId,
      ),
    );
    expect(resumed.nextCursor).toBe(`${SLICE}:2`);
  }, 30_000);

  test("an empty continuation body fails the page instead of ending the day", async () => {
    // Case-law rule 14. The crawl read a 200 with no body as "no more rows",
    // moved its cursor to the next day and never came back, so a query the
    // endpoint refused cost the whole day past its first page. Failing holds
    // the cursor and retries the page.
    installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: 68,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ],
      continuation: [htmlResponse("")],
    });

    const page = await czNssAdapter.fetchPage(`${SLICE}:1`, {});

    expect(Result.isError(page)).toBe(true);
  }, 30_000);

  test("a page past the day's last record is allowed to come back empty", async () => {
    // The same empty body, and this time it is the answer: the day states
    // sixty records, the first two pages carry all of them, and page two is
    // past the end. Refusing this would wedge every day whose record count
    // lands on a page boundary.
    installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: CZ_NSS_FIRST_PAGE_ROWS + CZ_NSS_CONTINUATION_PAGE_ROWS,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ],
      continuation: [htmlResponse("")],
    });

    const page = await czNssAdapter.fetchPage(`${SLICE}:2`, {});

    expect(Result.isError(page)).toBe(false);
  }, 30_000);

  test.each([
    ["maintenance page", MAINTENANCE_PAGE, {}, "source_unreachable"],
    [
      "empty with Retry-After",
      "",
      { "Retry-After": "60" },
      "publisher_refusal",
    ],
  ] as const)(
    "holds a page past the last counted record when it gets %s",
    async (_label, body, headers, stopKind) => {
      installStub({
        search: [
          htmlResponse(searchPage({ statedCount: 1, rows: [MUNICIPAL_ROW] })),
        ],
        continuation: [htmlResponse(body, 200, headers)],
      });
      const page = await czNssAdapter.fetchPage(`${SLICE}:1`, {});
      expect(page.isErr() && page.error.stopKind).toBe(stopKind);
    },
  );
});

// ── Per-item build ───────────────────────────────────────

describe("cz-nss buildDecision", () => {
  afterEach(() => {
    testFetchState.restore();
  });

  const listedRow = async (): Promise<unknown> => {
    installStub({
      search: [
        htmlResponse(searchPage({ statedCount: 1, rows: [MUNICIPAL_ROW] })),
      ],
    });
    const listed = await reconciliation.listSlicePage({
      slice: SLICE,
      page: 0,
    });
    const payload = listed.items.at(0)?.payload;
    // Through JSON, because that is how the loop hands a payload back.
    return throughJsonb(payload);
  };

  /** Crawl one decision whose visible result cell states the reference. */
  const crawledWithReference = async (reference: string) => {
    installStub({
      search: [
        htmlResponse(
          searchPage({
            statedCount: 1,
            rows: [
              {
                ...MUNICIPAL_ROW,
                citedCaseNumber: reference,
                displayedCaseNumber: reference,
              },
            ],
          }),
        ),
      ],
    });
    const listed = await reconciliation.listSlicePage({
      slice: SLICE,
      page: 0,
    });
    installStub({ search: [] });
    const built = await reconciliation.buildDecision(
      throughJsonb(listed.items.at(0)?.payload),
    );
    if (built.type !== "built") {
      throw new TypeError("Expected the fixture decision to build");
    }
    return built.decision;
  };

  test("builds a decision from a listed payload", async () => {
    const payload = await listedRow();
    installStub({ search: [] });

    const built = await reconciliation.buildDecision(payload);

    expect(built.type).toBe("built");
    if (built.type !== "built") {
      return;
    }
    expect(built.decision.caseNumber === "1 Az 4/2026").toBe(true);
    // The sheet is stored beside the docket, with the reference as published,
    // so nothing has to guess how the court set the two together.
    expect(built.decision.sheetNumber === "79").toBe(true);
    expect(
      built.decision.metadata["publishedCaseNumber"] === "1 Az 4/2026 - 79",
    ).toBe(true);
    expect(built.decision.language).toBe("cs");
    // The portal lists the city court's decision; the ECLI names the court,
    // so the row is stored under it rather than under the portal's own.
    expect(built.decision.court === "Městský soud v Praze").toBe(true);
    expect(built.decision.ecli === "ECLI:CZ:MSPH:2026:1.Az.4.2026.79").toBe(
      true,
    );
    expect(built.decision.fulltext ?? "").not.toBe("");
    // Silent drift here is the whole failure mode: a walk that keys a row one
    // way and a build that stores it another leaves the slice permanently
    // short and re-fetches the same document forever.
    expect(built.decision.sourceDocumentId).toBe(MUNICIPAL_ROW.documentId);
    expect(
      listingIdentityKey({
        type: "document",
        sourceDocumentId: built.decision.sourceDocumentId ?? "",
      }),
    ).toBe(`document:${MUNICIPAL_ROW.documentId}`);
    // The hint the pipeline re-keys an existing null-id row by: it must be the
    // URL that row carries, which is the one this build stores as `sourceUrl`.
    expect(built.decision.legacySourceUrls).toEqual([
      built.decision.sourceUrl ?? "",
    ]);
    expect(built.decision.sourceUrl).toBe(
      `${BASE_URL}/DokumentDetail/Index/${MUNICIPAL_ROW.documentId}`,
    );
  });

  test("projects the collection reference from the portal's composite citation", async () => {
    const payload = await listedRow();
    installStub({
      citation: "1 Az 4/2026-79, č. 4600/2026 Sb. NSS",
      search: [],
    });

    const built = await reconciliation.buildDecision(payload);

    expect(built.type).toBe("built");
    if (built.type !== "built") {
      return;
    }
    expect(
      Bun.deepEquals(built.decision.identifiers, [
        {
          type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
          value: "č. 4600/2026 Sb. NSS",
        },
      ]),
    ).toBe(true);
  });

  test("a payload parked before the sheet was kept still builds", async () => {
    // Rows the loop parked under an older parser carry no published
    // reference. They build with the sheet they were listed with, which is
    // none, rather than being refused for a field they could not have stated.
    const legacy: ParsedRow = {
      caseNumber: "1 Az 4/2026",
      publishedCaseNumber: undefined,
      decisionDate: "10.06.2026",
      decisionType: undefined,
      outcome: undefined,
      documentUrl: `${BASE_URL}/DokumentDetail/Index/${MUNICIPAL_ROW.documentId}`,
      documentId: MUNICIPAL_ROW.documentId,
    };
    installStub({ search: [] });

    const built = await reconciliation.buildDecision(throughJsonb(legacy));

    expect(built.type).toBe("built");
    if (built.type !== "built") {
      return;
    }
    expect(built.decision.caseNumber === "1 Az 4/2026").toBe(true);
    expect(built.decision.sheetNumber).toBeUndefined();
    expect(
      built.decision.metadata["publishedCaseNumber"] === "1 Az 4/2026",
    ).toBe(true);
  });

  /**
   * The refresh check skips a row whose source hash stands still, so a row
   * stored before the sheet was read has to hash differently once its listing
   * states one. Without this the recovered sheet never reaches the row.
   */
  test("a visible reference that states a sheet number moves the source hash", async () => {
    const withSheet = await crawledWithReference("1 Az 4/2026-79");
    const withoutSheet = await crawledWithReference("1 Az 4/2026");

    expect(withSheet.sheetNumber === "79").toBe(true);
    expect(withoutSheet.sheetNumber).toBeUndefined();
    expect(withSheet.rawHash).not.toBe(withoutSheet.rawHash);
  });

  test("the court's spacing moves the source hash with the stored reference", async () => {
    const tight = await crawledWithReference("1 Az 4/2026-79");
    const spaced = await crawledWithReference("1 Az 4/2026 - 79");

    // The row stores the reference as the court prints it, so a re-spaced
    // reference is a stored value changing, and the row has to be rewritten.
    expect(spaced.rawHash).not.toBe(tight.rawHash);
    expect(spaced.metadata["publishedCaseNumber"] === "1 Az 4/2026 - 79").toBe(
      true,
    );
  });

  test("a listing row stores the same bytes after a round trip through JSONB", async () => {
    const payload = await listedRow();
    if (!isRecord(payload)) {
      throw new TypeError("Expected the listing to park a row object");
    }
    installStub({ search: [] });
    const direct = await reconciliation.buildDecision(payload);
    installStub({ search: [] });
    const reordered = await reconciliation.buildDecision(
      Object.fromEntries(Object.entries(payload).toReversed()),
    );

    expect(direct.type).toBe("built");
    expect(reordered.type).toBe("built");
    if (direct.type !== "built" || reordered.type !== "built") {
      return;
    }
    expect(reordered.decision.rawHash).toBe(direct.decision.rawHash);
  });

  test("replays stored HTML to the same result without contacting the court", async () => {
    const payload = await listedRow();
    installStub({ search: [] });
    const built = await reconciliation.buildDecision(payload);
    if (built.type !== "built") {
      throw new TypeError("Expected the fixture decision to build");
    }
    const decision = built.decision;
    const reparse = czNssAdapter.reparseStoredRaw;
    if (reparse === undefined) {
      throw new TypeError("Expected cz-nss to implement stored-raw replay");
    }

    testFetchState.set(
      asFetchMock(() => {
        throw new TypeError("Stored-raw replay must not contact the publisher");
      }),
    );

    const stored = {
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: decision.sourceRawContentType ?? null,
      caseNumber: decision.caseNumber,
      sourceDocumentId: decision.sourceDocumentId ?? null,
      language: decision.language,
      court: decision.court,
      ecli: decision.ecli ?? null,
      decisionDate: decision.decisionDate ?? null,
      decisionType: decision.decisionType ?? null,
      sourceUrl: decision.sourceUrl ?? null,
      documentUrl: decision.documentUrl ?? null,
      metadata: decision.metadata,
    } satisfies StoredRawReparseInput;
    const outcome = await reparse(stored);

    expect(outcome.type).toBe("parsed");
    if (outcome.type !== "parsed") {
      return;
    }
    expect(outcome.result).toEqual(decision);
    // Named as well as covered by the equality above: the replay reads the
    // sheet back off the stored reference, and a replay that dropped it would
    // clear the column on every row it touched.
    expect(outcome.result.sheetNumber === "79").toBe(true);
  });

  /** Replay one stored row, stated as the database holds it. */
  const replayStored = async ({
    caseNumber,
    metadata,
  }: {
    caseNumber: string;
    metadata: Record<string, unknown>;
  }) => {
    const decision = await crawledWithReference("1 Az 4/2026-79");
    const reparse = czNssAdapter.reparseStoredRaw;
    if (reparse === undefined) {
      throw new TypeError("Expected cz-nss to implement stored-raw replay");
    }
    testFetchState.set(
      asFetchMock(() => {
        throw new TypeError("Stored-raw replay must not contact the publisher");
      }),
    );

    const outcome = await reparse({
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: decision.sourceRawContentType ?? null,
      caseNumber,
      sourceDocumentId: decision.sourceDocumentId ?? null,
      language: decision.language,
      court: decision.court,
      ecli: decision.ecli ?? null,
      decisionDate: decision.decisionDate ?? null,
      decisionType: decision.decisionType ?? null,
      sourceUrl: decision.sourceUrl ?? null,
      documentUrl: decision.documentUrl ?? null,
      metadata,
    } satisfies StoredRawReparseInput);

    return { crawled: decision, outcome };
  };

  /**
   * The shape the backfill leaves a legacy row in: the docket in its own
   * column, the sheet in its own, and the reference as the court published it
   * surviving nowhere but the metadata the older ingest wrote.
   */
  test("a replay recovers the published reference a legacy row keeps in metadata", async () => {
    const { crawled, outcome } = await replayStored({
      caseNumber: "1 Az 4/2026",
      metadata: { caseNumber: "1 Az 4/2026 - 79" },
    });

    expect(outcome.type).toBe("parsed");
    if (outcome.type !== "parsed") {
      return;
    }
    expect(outcome.result.sheetNumber === "79").toBe(true);
    expect(
      outcome.result.metadata["publishedCaseNumber"] === "1 Az 4/2026 - 79",
    ).toBe(true);
    // The reference is stored as the court set it, spacing and all, and the
    // row still hashes as the crawl that re-reads it would hash it.
    expect(outcome.result.rawHash).toBe(crawled.rawHash);
  });

  test("a replay reads the sheet off a legacy row the backfill has not reached", async () => {
    const { outcome } = await replayStored({
      caseNumber: "1 Az 4/2026 - 79",
      metadata: { caseNumber: "1 Az 4/2026 - 79" },
    });

    expect(outcome.type).toBe("parsed");
    if (outcome.type !== "parsed") {
      return;
    }
    // The case number is left exactly as stored: the replay's identity check
    // compares it against the row, and the backfill owns that rewrite.
    expect(outcome.result.caseNumber === "1 Az 4/2026 - 79").toBe(true);
    expect(outcome.result.sheetNumber === "79").toBe(true);
  });

  test("a replay leaves a metadata reference naming another case alone", async () => {
    const { outcome } = await replayStored({
      caseNumber: "1 Az 4/2026",
      metadata: { caseNumber: "9 As 9/2026-12" },
    });

    expect(outcome.type).toBe("parsed");
    if (outcome.type !== "parsed") {
      return;
    }
    // Metadata is the publisher's, not ours: a field naming another docket
    // buys this row no sheet.
    expect(outcome.result.sheetNumber).toBeUndefined();
    expect(
      outcome.result.metadata["publishedCaseNumber"] === "1 Az 4/2026",
    ).toBe(true);
  });

  /** The court's own words, as it writes them under `Právní věta (text)`. */
  const HEADNOTE =
    "Rozhodnutí v místním referendu, která jsou ze zákona neplatná " +
    "(§ 48 odst. 1 zákona č. 22/2004 Sb., o místním referendu), správní soudy " +
    "z hlediska dalších vad způsobujících neplatnost rozhodnutí nepřezkoumávají.";

  /** Crawl one decision the portal states this headnote for, or none. */
  const crawledWithHeadnote = async (legalSentence?: string) => {
    installStub({
      legalSentence,
      search: [
        htmlResponse(searchPage({ statedCount: 1, rows: [MUNICIPAL_ROW] })),
      ],
    });
    const listed = await reconciliation.listSlicePage({
      slice: SLICE,
      page: 0,
    });
    installStub({ legalSentence, search: [] });
    const built = await reconciliation.buildDecision(
      throughJsonb(listed.items.at(0)?.payload),
    );
    if (built.type !== "built") {
      throw new TypeError("Expected the fixture decision to build");
    }
    return built.decision;
  };

  test("the court's headnote reaches the decision text fields", async () => {
    const decision = await crawledWithHeadnote(HEADNOTE);

    expect(
      Bun.deepEquals(decision.textFields, {
        ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        legalSentence: { type: TEXT_FIELD_TYPE.PRESENT, text: HEADNOTE },
      }),
    ).toBe(true);
    expect(decision.metadata).not.toHaveProperty("legalSentence");
  });

  test.each([
    "-",
    "–",
    "—",
    "−",
    "  --  ",
    "",
    " \n\t ",
    "\u00a0",
    "&amp;nbsp;",
    "&lt;br /&gt;",
  ])(
    "crawl and replay retain a publisher placeholder (%j) as typed absence",
    async (placeholder) => {
      const decision = await crawledWithHeadnote(placeholder);
      const expected = {
        type: TEXT_FIELD_TYPE.ABSENT,
        reason: TEXT_ABSENCE_REASON.PUBLISHER_PLACEHOLDER,
      };
      expect(decision.textFields.legalSentence).toEqual(expected);
      const storedMetadata = storeDecisionTextFields(decision);
      expect(storedMetadata).not.toHaveProperty("legalSentence");
      expect(
        readDecisionTextMetadata(storedMetadata).textFields.legalSentence,
      ).toEqual(expected);

      const reparse = czNssAdapter.reparseStoredRaw;
      if (reparse === undefined) {
        throw new TypeError("Expected cz-nss to implement stored-raw replay");
      }
      const replay = await reparse({
        raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
        contentType: decision.sourceRawContentType ?? null,
        metadata: { ...decision.metadata, legalSentence: HEADNOTE },
        caseNumber: decision.caseNumber,
        sourceDocumentId: decision.sourceDocumentId ?? null,
        language: decision.language,
        court: decision.court,
        ecli: decision.ecli ?? null,
        decisionDate: decision.decisionDate ?? null,
        decisionType: decision.decisionType ?? null,
        sourceUrl: decision.sourceUrl ?? null,
        documentUrl: decision.documentUrl ?? null,
      });
      expect(replay.type).toBe("parsed");
      if (replay.type !== "parsed") {
        throw new TypeError("Expected the placeholder fixture to replay");
      }
      expect(replay.result.textFields.legalSentence).toEqual(expected);
      expect(replay.result.rawHash).toBe(decision.rawHash);
    },
  );

  test.each(DECISION_TEXT_FIELD_KEYS)(
    "legacy replay classifies placeholders in %s without changing real text",
    async (field) => {
      for (const placeholder of ["-", "–", "—", "−", "", " \n\t ", "\u00a0"]) {
        const { outcome } = await replayStored({
          caseNumber: "1 Az 4/2026",
          metadata: { [field]: placeholder },
        });
        expect(outcome.type).toBe("parsed");
        if (outcome.type !== "parsed") {
          throw new TypeError("Expected the placeholder fixture to replay");
        }
        expect(outcome.result.textFields[field]).toEqual({
          type: TEXT_FIELD_TYPE.ABSENT,
          reason: TEXT_ABSENCE_REASON.PUBLISHER_PLACEHOLDER,
        });
        expect(storeDecisionTextFields(outcome.result)).not.toHaveProperty(
          field,
        );
      }

      const real = await replayStored({
        caseNumber: "1 Az 4/2026",
        metadata: { [field]: HEADNOTE },
      });
      expect(real.outcome.type).toBe("parsed");
      if (real.outcome.type !== "parsed") {
        throw new TypeError("Expected the real-text fixture to replay");
      }
      expect(real.outcome.result.textFields[field]).toEqual({
        type: TEXT_FIELD_TYPE.PRESENT,
        text: toPlainText(HEADNOTE).unwrap(),
      });
    },
  );

  test.each(DECISION_TEXT_FIELD_KEYS)(
    "replay preserves typed absence and malformed sidecars for %s",
    async (field) => {
      const sidecars = [
        ...TEXT_ABSENCE_REASONS.filter(
          (reason) => reason !== TEXT_ABSENCE_REASON.NOT_PUBLISHED,
        ).map((reason) => ({ value: [{ field, reason }], reason })),
        { value: "malformed", reason: TEXT_ABSENCE_REASON.PARSE_FAILED },
        {
          value: [{ field, reason: "invalid" }],
          reason: TEXT_ABSENCE_REASON.PARSE_FAILED,
        },
      ];
      for (const { value, reason } of sidecars) {
        for (const text of [HEADNOTE, "—", " \n\t "]) {
          const metadata = {
            [field]: text,
            [DECISION_TEXT_ABSENCE_METADATA_KEY]: value,
          };
          const before = readDecisionTextMetadata(metadata).textFields[field];
          expect(before).toEqual({ type: TEXT_FIELD_TYPE.ABSENT, reason });
          if (before.type !== TEXT_FIELD_TYPE.ABSENT) {
            throw new TypeError(
              "Expected the sidecar fixture to classify absence",
            );
          }
          const { outcome } = await replayStored({
            caseNumber: "1 Az 4/2026",
            metadata,
          });
          expect(outcome.type).toBe("parsed");
          if (outcome.type !== "parsed") {
            throw new TypeError("Expected the typed-absence fixture to replay");
          }
          expect(outcome.result.textFields[field]).toEqual(before);
        }
      }
    },
  );

  test("captured publisher detail recovers a quarantined legacy sentence", async () => {
    const decision = await crawledWithHeadnote(HEADNOTE);
    const metadata = {
      ...decision.metadata,
      legalSentence: "Quarantined legacy text.",
      [DECISION_TEXT_ABSENCE_METADATA_KEY]: [
        {
          field: "legalSentence",
          reason: TEXT_ABSENCE_REASON.PARSE_FAILED,
        },
      ],
    };
    expect(readDecisionTextMetadata(metadata).textFields.legalSentence).toEqual(
      {
        type: TEXT_FIELD_TYPE.ABSENT,
        reason: TEXT_ABSENCE_REASON.PARSE_FAILED,
      },
    );
    const reparse = czNssAdapter.reparseStoredRaw;
    if (reparse === undefined) {
      throw new TypeError("Expected cz-nss to implement stored-raw replay");
    }
    const replay = await reparse({
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: decision.sourceRawContentType ?? null,
      metadata,
      caseNumber: decision.caseNumber,
      sourceDocumentId: decision.sourceDocumentId ?? null,
      language: decision.language,
      court: decision.court,
      ecli: decision.ecli ?? null,
      decisionDate: decision.decisionDate ?? null,
      decisionType: decision.decisionType ?? null,
      sourceUrl: decision.sourceUrl ?? null,
      documentUrl: decision.documentUrl ?? null,
    });
    expect(replay.type).toBe("parsed");
    if (replay.type !== "parsed") {
      throw new TypeError("Expected the captured detail fixture to replay");
    }
    expect(replay.result.textFields.legalSentence).toEqual(
      decision.textFields.legalSentence,
    );
    expect(replay.result.rawHash).toBe(decision.rawHash);
  });

  test("placeholder and missing sentences refresh in both directions", async () => {
    const missing = await crawledWithHeadnote();
    for (const marker of ["", " \n\t ", "-", "—"]) {
      const placeholder = await crawledWithHeadnote(marker);
      expect(placeholder.textFields.legalSentence).not.toEqual(
        missing.textFields.legalSentence,
      );
      expect(placeholder.rawHash).not.toBe(missing.rawHash);
      for (const { existing, incoming } of [
        { existing: missing, incoming: placeholder },
        { existing: placeholder, incoming: missing },
      ]) {
        expect(
          shouldSkipRefresh({
            existingMetadata: storeDecisionTextFields(existing),
            existingSourceHash: existing.rawHash,
            incomingMetadata: storeDecisionTextFields(incoming),
            incomingRawHash: incoming.rawHash,
          }),
        ).toBe(false);
      }
    }
  });

  test("the ano/ne flag beside the headnote is not the headnote", async () => {
    const withHeadnote = await crawledWithHeadnote(HEADNOTE);
    const without = await crawledWithHeadnote();

    // `pravnivetaanv` states ano/ne for every decision and sits beside
    // `pravnivetaupravena`; a reader keyed on the shared prefix would store
    // "ne" as the sentence for the whole corpus.
    expect(
      Bun.deepEquals(withHeadnote.textFields, {
        ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        legalSentence: { type: TEXT_FIELD_TYPE.PRESENT, text: HEADNOTE },
      }),
    ).toBe(true);
    expect(
      Bun.deepEquals(
        without.textFields,
        absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      ),
    ).toBe(true);
    expect(without.metadata).not.toHaveProperty("legalSentence");
  });

  test("a publisher dash persists as a placeholder on crawl and replay", async () => {
    const decision = await crawledWithHeadnote("-");
    expect(decision.textFields.legalSentence).toEqual({
      type: TEXT_FIELD_TYPE.ABSENT,
      reason: TEXT_ABSENCE_REASON.PUBLISHER_PLACEHOLDER,
    });
    const metadata = storeDecisionTextFields({
      metadata: decision.metadata,
      textFields: decision.textFields,
    });
    expect(metadata["legalSentence"] ?? null).toBeNull();
    expect(splitStoredDecisionTextMetadata(metadata).textFields).toEqual(
      decision.textFields,
    );
    const reparse = czNssAdapter.reparseStoredRaw;
    if (reparse === undefined || decision.sourceRaw === undefined) {
      throw new TypeError("Expected cz-nss stored-raw replay evidence");
    }
    testFetchState.set(
      asFetchMock(() => {
        throw new TypeError("Stored-raw replay must not contact the publisher");
      }),
    );
    const replay = await reparse({
      raw: new TextEncoder().encode(decision.sourceRaw),
      contentType: decision.sourceRawContentType ?? null,
      metadata,
      caseNumber: decision.caseNumber,
      sourceDocumentId: decision.sourceDocumentId ?? null,
      language: decision.language,
      court: decision.court,
      ecli: decision.ecli ?? null,
      decisionDate: decision.decisionDate ?? null,
      decisionType: decision.decisionType ?? null,
      sourceUrl: decision.sourceUrl ?? null,
      documentUrl: decision.documentUrl ?? null,
    });
    expect(replay.type).toBe("parsed");
    if (replay.type !== "parsed") {
      throw new TypeError(`Expected placeholder replay, got ${replay.type}`);
    }
    expect(replay.result.textFields).toEqual(decision.textFields);
  });

  test("a replay moves the stored headnote into the text-field contract", async () => {
    const decision = await crawledWithHeadnote(HEADNOTE);
    const reparse = czNssAdapter.reparseStoredRaw;
    if (reparse === undefined) {
      throw new TypeError("Expected cz-nss to implement stored-raw replay");
    }
    testFetchState.set(
      asFetchMock(() => {
        throw new TypeError("Stored-raw replay must not contact the publisher");
      }),
    );

    const replayed = async (
      stored: Pick<StoredRawReparseInput, "raw" | "contentType" | "metadata">,
    ) =>
      await reparse({
        ...stored,
        caseNumber: decision.caseNumber,
        sourceDocumentId: decision.sourceDocumentId ?? null,
        language: decision.language,
        court: decision.court,
        ecli: decision.ecli ?? null,
        decisionDate: decision.decisionDate ?? null,
        decisionType: decision.decisionType ?? null,
        sourceUrl: decision.sourceUrl ?? null,
        documentUrl: decision.documentUrl ?? null,
      } satisfies StoredRawReparseInput);

    // The row as stored today: both pages the crawl fetched. The headnote is
    // on the detail page, so a replay recovers it even for a row written
    // before anything read that field.
    const beforeCapture = decision.metadata;
    const recovered = await replayed({
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: decision.sourceRawContentType ?? null,
      metadata: beforeCapture,
    });

    // A row stored before the raw held every page carries the document alone,
    // and the sentence is on neither document endpoint. Only a re-crawl adds
    // it there.
    const legacy = await replayed({
      raw: new TextEncoder().encode(DOCUMENT_HTML),
      contentType: "text/html",
      metadata: beforeCapture,
    });
    // A protected stored key moves into the contract rather than being copied.
    const storedText = await replayed({
      raw: new TextEncoder().encode(DOCUMENT_HTML),
      contentType: "text/html",
      metadata: { ...beforeCapture, legalSentence: HEADNOTE },
    });

    expect(recovered.type).toBe("parsed");
    expect(legacy.type).toBe("parsed");
    expect(storedText.type).toBe("parsed");
    if (
      recovered.type !== "parsed" ||
      legacy.type !== "parsed" ||
      storedText.type !== "parsed"
    ) {
      return;
    }
    expect(
      Bun.deepEquals(recovered.result.textFields, {
        ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        legalSentence: { type: TEXT_FIELD_TYPE.PRESENT, text: HEADNOTE },
      }),
    ).toBe(true);
    expect(
      Bun.deepEquals(
        legacy.result.textFields,
        absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      ),
    ).toBe(true);
    expect(
      Bun.deepEquals(storedText.result.textFields, {
        ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        legalSentence: { type: TEXT_FIELD_TYPE.PRESENT, text: HEADNOTE },
      }),
    ).toBe(true);
    expect(recovered.result.metadata).not.toHaveProperty("legalSentence");
    expect(legacy.result.metadata).not.toHaveProperty("legalSentence");
    expect(storedText.result.metadata).not.toHaveProperty("legalSentence");
    // Crawl and replay have to agree on the hash, or every replayed row would
    // read as changed to the crawl that next re-reads it, and back again. Both
    // fingerprint the payload stored, so a row holding what the crawl fetched
    // agrees; a legacy row holding less is refreshed once by the next crawl.
    expect(recovered.result.rawHash).toBe(decision.rawHash);
    expect(legacy.result.rawHash).not.toBe(decision.rawHash);
    expect(storedText.result.rawHash).toBe(legacy.result.rawHash);
  });

  test("a headnote the court adds or edits moves the source hash", async () => {
    const none = await crawledWithHeadnote();
    const headnoted = await crawledWithHeadnote(HEADNOTE);
    const edited = await crawledWithHeadnote(`${HEADNOTE} Věta druhá.`);

    // The refresh check skips a row whose source hash stands still. The court
    // writes its headnote after publishing the decision and edits it later,
    // so a row stored before either has to hash differently once the portal
    // states the new text; otherwise the update never lands.
    expect(headnoted.rawHash).not.toBe(none.rawHash);
    expect(edited.rawHash).not.toBe(headnoted.rawHash);
  });

  test("the source hash is the fingerprint of every page stored", async () => {
    const decision = await crawledWithHeadnote();
    const parts = decodeSourceRawEnvelope(decision.sourceRaw ?? "");

    expect(Object.keys(parts ?? {}).toSorted()).toEqual([
      "detail",
      "document",
      "listing",
    ]);
    expect(decision.rawHash).toBe(
      sourceFingerprint({ sourceRaw: decision.sourceRaw ?? "" }),
    );
  });

  test("a row built from the text endpoint still stores what was fetched", async () => {
    const payload = await listedRow();
    // The portal serves the rich document for most decisions and the plain
    // text for the rest; the fallback row used to keep neither response.
    installStub({ search: [], htmlDocumentStatus: 404 });
    const built = await reconciliation.buildDecision(payload);
    if (built.type !== "built") {
      throw new TypeError("Expected the text fallback to build a decision");
    }

    const parts = decodeSourceRawEnvelope(built.decision.sourceRaw ?? "");
    expect(built.decision.fulltext).toContain("Kasační stížnost");
    expect(Object.keys(parts ?? {}).toSorted()).toEqual([
      "detail",
      "listing",
      "text",
    ]);
  });

  test("a rich document with no parsed blocks remains stored beside the fallback text", async () => {
    const payload = await listedRow();
    const html =
      '<html><head><meta name="generator" content="Aspose.Words for .NET 18.9"></head><body><p>pokračování</p></body></html>';
    expect(isNssDocumentPlaceholder(html)).toBe(false);
    expect(
      parseNssDecisionHtml({
        caseNumber: "1 Az 4/2026",
        ecli: undefined,
        court: "Městský soud v Praze",
        decisionDate: undefined,
        decisionType: undefined,
        sourceUrl: undefined,
        html,
        detailMetadata: {},
      }).documentAst.blocks,
    ).toHaveLength(0);
    installStub({ search: [] });
    const served = globalThis.fetch;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        return url.pathname.startsWith("/DokumentOriginal/Html/")
          ? htmlResponse(html)
          : await served(input, init);
      }),
    );
    const built = await reconciliation.buildDecision(payload);
    if (built.type !== "built") {
      throw new TypeError("Expected the text fallback to build a decision");
    }
    expect(built.decision.fulltext).toContain("Kasační stížnost");
    const parts = decodeSourceRawEnvelope(built.decision.sourceRaw ?? "");
    expect(parts?.["document"]).toBe(html);
    expect(parts?.["text"]).toBe(DOCUMENT_TEXT);
  });

  test("a replay rebuilds the text-served row the crawl built", async () => {
    const payload = await listedRow();
    installStub({ search: [], htmlDocumentStatus: 404 });
    const built = await reconciliation.buildDecision(payload);
    if (built.type !== "built") {
      throw new TypeError("Expected the text fallback to build a decision");
    }
    const reparse = czNssAdapter.reparseStoredRaw;
    if (reparse === undefined) {
      throw new TypeError("Expected cz-nss to implement stored-raw replay");
    }
    testFetchState.set(
      asFetchMock(() => {
        throw new TypeError("Stored-raw replay must not contact the publisher");
      }),
    );

    const outcome = await reparse({
      raw: new TextEncoder().encode(built.decision.sourceRaw ?? ""),
      contentType: built.decision.sourceRawContentType ?? null,
      caseNumber: built.decision.caseNumber,
      sourceDocumentId: built.decision.sourceDocumentId ?? null,
      language: built.decision.language,
      court: built.decision.court,
      ecli: built.decision.ecli ?? null,
      decisionDate: built.decision.decisionDate ?? null,
      decisionType: built.decision.decisionType ?? null,
      sourceUrl: built.decision.sourceUrl ?? null,
      documentUrl: built.decision.documentUrl ?? null,
      metadata: built.decision.metadata,
    } satisfies StoredRawReparseInput);

    // The portal served this decision as plain text, and that is the document
    // the row was stored on. A replay that read only the rich part would
    // report it as having none and leave the row behind.
    expect(outcome.type).toBe("parsed");
    if (outcome.type !== "parsed") {
      return;
    }
    expect(outcome.result.fulltext).toBe(built.decision.fulltext);
    expect(outcome.result.documentAst).toEqual(built.decision.documentAst);
  });

  test("refuses to write a row whose document the court did not serve", async () => {
    const payload = await listedRow();
    installStub({ search: [], documentStatus: 404 });

    // Deliberately not `built`: a detail-less row would make the identity held
    // and take the document out of every later reconciliation.
    expect((await reconciliation.buildDecision(payload)).type).toBe(
      "detail-unavailable",
    );
  });

  test("a detail page the portal failed to serve is not a row without metadata", async () => {
    // The document came back but the metadata did not. Built as is, the row
    // would carry the fallback court and no ECLI for good, since the refresh
    // hashes only listing fields; reported unavailable, the walk comes back
    // for it.
    const payload = await listedRow();
    installStub({ search: [], detailStatus: 503 });

    expect((await reconciliation.buildDecision(payload)).type).toBe(
      "detail-unavailable",
    );
  });

  test("a detail page the portal has none of still builds the row", async () => {
    const payload = await listedRow();
    installStub({ search: [], detailStatus: 404 });

    const built = await reconciliation.buildDecision(payload);
    expect(built.type).toBe("built");
    if (built.type !== "built") {
      return;
    }
    expect(built.decision.ecli).toBeUndefined();
    expect(built.decision.court === "Nejvyšší správní soud").toBe(true);
  });

  test("refuses a row that names no document at all", async () => {
    installStub({ search: [] });

    expect(
      (
        await reconciliation.buildDecision({
          caseNumber: "1 Az 4/2026",
          decisionDate: "10.06.2026",
        })
      ).type,
    ).toBe("detail-unavailable");
  });

  test("reports a payload it no longer recognises as unkeyable", async () => {
    installStub({ search: [] });

    for (const payload of [
      null,
      "1 Az 4/2026",
      { documentId: "784237" },
      { caseNumber: 4, documentId: "784237" },
      { caseNumber: "1 Az 4/2026", documentId: 784_237 },
    ]) {
      expect((await reconciliation.buildDecision(payload)).type).toBe(
        "unkeyable",
      );
    }
  });

  test("the crawl keeps the row the reconciliation refuses", async () => {
    installStub({ search: [], documentStatus: 404 });
    const row = parseResultRows(rowBlock(MUNICIPAL_ROW)).at(0);
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }

    const built = await buildCzNssDecision({
      row,
      session: { cookies: "", token: "token-for-tests", formFields: new Map() },
      signal: AbortSignal.timeout(5000),
    });

    // Same call, one outcome, two dispositions: the crawl stores the decision
    // this carries as listing-only, the reconciliation parks it.
    expect(built.type).toBe("detail-unavailable");
    expect(built.decision.caseNumber === "1 Az 4/2026").toBe(true);
    expect(built.decision.isListingOnly).toBe(true);
  });
});

// ── Reads the portal did not answer ──────────────────────

describe("cz-nss reads the portal did not answer", () => {
  let recording: RecordingLogger;

  beforeEach(() => {
    setSystemTime(new Date("2026-08-11T09:30:00.000Z"));
    recording = installRecordingLogger();
  });

  afterEach(() => {
    testFetchState.restore();
    recording.restore();
  });

  afterAll(() => {
    setSystemTime();
  });

  const SESSION = {
    cookies: "",
    token: "token-for-tests",
    formFields: new Map<string, string>(),
  };

  /**
   * Serve the portal as `installStub` does, except that a request under
   * `pathPrefix` rejects with what `failure` returns, the way `fetch` rejects.
   */
  const failRequestsUnder = (
    pathPrefix: string,
    failure: () => Error,
    stub?: StubOptions,
  ): { requests: RecordedRequest[] } => {
    const recorded = installStub(stub ?? { search: [] });
    const served = globalThis.fetch;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname.startsWith(pathPrefix)) {
          return await Promise.reject(failure());
        }
        return await served(input, init);
      }),
    );
    return recorded;
  };

  /** Abort `deadline` with a timeout, and reject with its reason as `fetch` does. */
  const deadlinePasses = (deadline: AbortController) => (): Error => {
    const reason = new DOMException("page deadline", "TimeoutError");
    deadline.abort(reason);
    return reason;
  };

  const listedMunicipalRow = (): ParsedRow => {
    const row = parseResultRows(rowBlock(MUNICIPAL_ROW)).at(0);
    if (row === undefined) {
      throw new TypeError("Expected the fixture row to parse");
    }
    return row;
  };

  const warnings = (message: string) =>
    recording.at("WARN").filter((record) => record.message === message);

  test("holds a row whose detail read fails", async () => {
    failRequestsUnder(
      "/DokumentDetail/Index/",
      () => new TypeError("fetch failed"),
    );

    const built = await buildCzNssDecision({
      row: listedMunicipalRow(),
      session: SESSION,
      signal: AbortSignal.timeout(5000),
    });

    // Stored, but as the listing alone: the reconciliation does not count it
    // as held and asks the portal for it again.
    expect(built.type).toBe("detail-unavailable");
    expect(built.decision.isListingOnly).toBe(true);
    expect(reconciliation.heldRequiresDetail).toBe(true);
    expect(
      warnings("case_law.ingestion.detail_fetch_failed").at(0)?.attributes,
    ).toMatchObject({
      documentId: MUNICIPAL_ROW.documentId,
      "failure.grade": "transient",
    });
  });

  test("a held row does not share the hash of the row a later read builds", async () => {
    // The source hash names the listing; a held row carries a hash of its
    // own, so the full row a later read builds is written over it.
    failRequestsUnder(
      "/DokumentDetail/Index/",
      () => new TypeError("fetch failed"),
    );
    const held = await buildCzNssDecision({
      row: listedMunicipalRow(),
      session: SESSION,
      signal: AbortSignal.timeout(5000),
    });
    installStub({ search: [] });
    const read = await buildCzNssDecision({
      row: listedMunicipalRow(),
      session: SESSION,
      signal: AbortSignal.timeout(5000),
    });

    expect(read.type).toBe("built");
    expect(read.decision.isListingOnly).toBeUndefined();
    expect(held.decision.rawHash).not.toBe(read.decision.rawHash);
  });

  /**
   * Run `crawl` with the page's own read budget under the test's control:
   * `spend()` passes it, as its timer would. The budget is the one timer the
   * page starts that is longer than a listing request's.
   */
  const withPageBudget = async (
    crawl: (spend: () => Error) => Promise<void>,
  ): Promise<void> => {
    let budget = new AbortController();
    const originalTimeout = AbortSignal.timeout;
    const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation(
      (milliseconds) => {
        if (milliseconds <= 60_000) {
          return originalTimeout(milliseconds);
        }
        budget = new AbortController();
        return budget.signal;
      },
    );
    try {
      await crawl(() => {
        const reason = new DOMException("page budget", "TimeoutError");
        budget.abort(reason);
        return reason;
      });
    } finally {
      timeoutSpy.mockRestore();
    }
  };

  /**
   * Serve the portal, reading detail pages until the `spendAt`-th of the
   * page (1-based), whose read passes the page budget. Counts detail reads.
   */
  const spendBudgetAtDetailRead = (
    spendAt: number,
    spend: () => Error,
    stub: StubOptions,
  ): { detailReads: () => number } => {
    installStub(stub);
    const served = globalThis.fetch;
    let detailReads = 0;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname.startsWith("/DokumentDetail/Index/")) {
          detailReads += 1;
          if (detailReads === spendAt) {
            return await Promise.reject(spend());
          }
        }
        return await served(input, init);
      }),
    );
    return { detailReads: () => detailReads };
  };

  test("keeps the rows a page read before its budget ran out and holds the rest", async () => {
    await withPageBudget(async (spend) => {
      const { detailReads } = spendBudgetAtDetailRead(2, spend, {
        search: [
          htmlResponse(
            searchPage({
              statedCount: CZ_NSS_FIRST_PAGE_ROWS + 1,
              rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
            }),
          ),
        ],
      });

      const page = await czNssAdapter.fetchPage(`${SLICE}:0`, {});

      expect(Result.isOk(page)).toBe(true);
      if (!Result.isOk(page)) {
        return;
      }
      const [read, ...held] = page.value.decisions;
      expect(read?.isListingOnly).toBeUndefined();
      expect(held).toHaveLength(CZ_NSS_FIRST_PAGE_ROWS - 1);
      expect(held.every((decision) => decision.isListingOnly === true)).toBe(
        true,
      );
      // Once the budget is spent, the rest of the page asks the portal nothing.
      expect(detailReads()).toBe(2);
      expect(page.value.nextCursor).toBe(`${SLICE}:1`);
    });
  }, 30_000);

  test.each([1, 2])(
    "keeps the prior hold when detail attempt %i expires without an answer",
    async (spendAt) => {
      const search = () =>
        htmlResponse(
          searchPage({
            statedCount: 3,
            rows: [MUNICIPAL_ROW, REGIONAL_ROW, OPTIONAL_CITATION_ROW],
          }),
        );
      installStub({
        search: [search()],
        htmlDocument: ({ pathname }) =>
          pathname.endsWith(`/${REGIONAL_ROW.documentId}`)
            ? htmlResponse("", 200, { "Retry-After": "60" })
            : undefined,
      });
      const held = (await czNssAdapter.fetchPage(`${SLICE}:0`, {})).unwrap();
      const state = held.orderedDocumentHold?.state;
      expect(state).toMatchObject({
        documentId: REGIONAL_ROW.documentId,
        marker: { consecutiveCycles: 1, stopKind: "publisher_refusal" },
      });
      const deadline =
        state?.marker.cooldownUntil ??
        panic("Expected the publisher's cooldown");
      setSystemTime(new Date(deadline));

      await withPageBudget(async (spend) => {
        const { detailReads } = spendBudgetAtDetailRead(spendAt, spend, {
          search: [search()],
        });
        const retry = (
          await czNssAdapter.fetchPage(`${SLICE}:0`, {
            [ORDERED_DOCUMENT_HOLD_KEY]: state,
          })
        ).unwrap();

        expect(retry.decisions.map((row) => row.sourceDocumentId)).toEqual([
          MUNICIPAL_ROW.documentId,
        ]);
        expect(retry.nextCursor).toBe(held.nextCursor);
        expect(retry.orderedDocumentHold?.state).toStrictEqual(state);
        expect(detailReads()).toBe(spendAt);
      });
    },
  );

  test("moves on across pages whose budget runs out on every read", async () => {
    const cursors: (string | null)[] = [];
    await withPageBudget(async (spend) => {
      // A day of one full page and one row past it.
      const search = (): Response[] => [
        htmlResponse(
          searchPage({
            statedCount: CZ_NSS_FIRST_PAGE_ROWS + 1,
            rows: fullPageRows(CZ_NSS_FIRST_PAGE_ROWS),
          }),
        ),
      ];
      spendBudgetAtDetailRead(1, spend, { search: search() });
      const first = await czNssAdapter.fetchPage(`${SLICE}:0`, {});
      expect(Result.isOk(first)).toBe(true);
      if (!Result.isOk(first)) {
        return;
      }
      expect(
        first.value.decisions.every(
          (decision) => decision.isListingOnly === true,
        ),
      ).toBe(true);
      cursors.push(first.value.nextCursor);

      spendBudgetAtDetailRead(1, spend, {
        search: search(),
        continuation: [htmlResponse(rowBlock(REGIONAL_ROW))],
      });
      const second = await czNssAdapter.fetchPage(first.value.nextCursor, {});
      expect(Result.isOk(second)).toBe(true);
      if (!Result.isOk(second)) {
        return;
      }
      expect(second.value.decisions.map((d) => d.isListingOnly)).toEqual([
        true,
      ]);
      cursors.push(second.value.nextCursor);
    });

    expect(cursors).toEqual([`${SLICE}:1`, "2026-06-11:0"]);
  }, 30_000);

  test("fails the page when the caller's signal aborts a detail read", async () => {
    const caller = new AbortController();
    spendBudgetAtDetailRead(1, deadlinePasses(caller), {
      search: [
        htmlResponse(searchPage({ statedCount: 1, rows: [MUNICIPAL_ROW] })),
      ],
    });

    const page = await czNssAdapter.fetchPage(`${SLICE}:0`, {}, caller.signal);

    // The cycle deadline or a cancellation is the pipeline's to handle: the
    // cursor stays on the page.
    expect(Result.isError(page)).toBe(true);
  });

  test("holds a row whose text read fails", async () => {
    failRequestsUnder(
      "/DokumentOriginal/Text/",
      () => new TypeError("fetch failed"),
      { search: [], htmlDocumentStatus: 404 },
    );

    const built = await buildCzNssDecision({
      row: listedMunicipalRow(),
      session: SESSION,
      signal: AbortSignal.timeout(5000),
    });

    expect(built.type).toBe("detail-unavailable");
    expect(built.decision.isListingOnly).toBe(true);
    // The detail page was read and stays on the row.
    expect(built.decision.ecli === "ECLI:CZ:MSPH:2026:1.Az.4.2026.79").toBe(
      true,
    );
    expect(
      warnings("case_law.ingestion.document_fetch_failed").at(0)?.attributes,
    ).toMatchObject({
      documentId: MUNICIPAL_ROW.documentId,
      phase: "text",
      "failure.grade": "transient",
    });
  });

  test("rethrows when the page deadline aborts a text read", async () => {
    const deadline = new AbortController();
    failRequestsUnder("/DokumentOriginal/Text/", deadlinePasses(deadline), {
      search: [],
      htmlDocumentStatus: 404,
    });

    const failure = await rejectionOf(
      buildCzNssDecision({
        row: listedMunicipalRow(),
        session: SESSION,
        signal: deadline.signal,
      }),
    );

    expect(failure).toBe(deadline.signal.reason);
  });

  test("reports a rich-text read that fails and holds the row instead of building it from the text", async () => {
    const { requests } = failRequestsUnder(
      "/DokumentOriginal/Html/",
      () => new TypeError("fetch failed"),
    );

    const built = await buildCzNssDecision({
      row: listedMunicipalRow(),
      session: SESSION,
      signal: AbortSignal.timeout(5000),
    });

    expect(built.type).toBe("detail-unavailable");
    expect(built.decision.isListingOnly).toBe(true);
    expect(
      requests.filter(({ url }) => url.includes("/DokumentOriginal/Text/")),
    ).toEqual([]);
    expect(
      warnings("case_law.ingestion.document_fetch_failed").at(0)?.attributes,
    ).toMatchObject({
      documentId: MUNICIPAL_ROW.documentId,
      phase: "document",
      "failure.grade": "transient",
    });
  });

  test("rethrows when the page deadline aborts a rich-text read", async () => {
    const deadline = new AbortController();
    const { requests } = failRequestsUnder(
      "/DokumentOriginal/Html/",
      deadlinePasses(deadline),
    );

    const failure = await rejectionOf(
      buildCzNssDecision({
        row: listedMunicipalRow(),
        session: SESSION,
        signal: deadline.signal,
      }),
    );

    expect(failure).toBe(deadline.signal.reason);
    // Once the signal is aborted, the text endpoint is asked nothing.
    expect(
      requests.filter(({ url }) => url.includes("/DokumentOriginal/Text/")),
    ).toEqual([]);
  });

  /** Answers that fail a read without stating that the document is absent. */
  const READ_FAILURES = {
    "a server error": () => htmlResponse("", 500),
    "a request timeout": () => {
      throw new DOMException("request deadline", "TimeoutError");
    },
    "an empty 204": () => new Response(null, { status: 204 }),
    "an empty 200 body": () => htmlResponse(""),
  } as const satisfies Record<string, () => Response>;

  /** Serve the portal, answering every request under `pathPrefix` with `fail`. */
  const answerUnder = (
    pathPrefix: string,
    fail: () => Response,
  ): { requests: RecordedRequest[] } => {
    const recorded = installStub({ search: [] });
    const served = globalThis.fetch;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname.startsWith(pathPrefix)) {
          return await Promise.resolve().then(fail);
        }
        return await served(input, init);
      }),
    );
    return recorded;
  };

  for (const [failure, fail] of Object.entries(READ_FAILURES)) {
    test(`holds a row whose rich-text read answers ${failure}, without reading the text`, async () => {
      const { requests } = answerUnder("/DokumentOriginal/Html/", fail);

      const built = await buildCzNssDecision({
        row: listedMunicipalRow(),
        session: SESSION,
        signal: AbortSignal.timeout(5000),
      });

      expect(built.type).toBe("detail-unavailable");
      expect(built.decision.isListingOnly).toBe(true);
      expect(built.decision.fulltext).toBeUndefined();
      expect(
        requests.filter(({ url }) => url.includes("/DokumentOriginal/Text/")),
      ).toEqual([]);
    });
  }

  for (const failure of ["an empty 204", "an empty 200 body"] as const) {
    test(`holds a row whose detail read answers ${failure}`, async () => {
      answerUnder("/DokumentDetail/Index/", READ_FAILURES[failure]);

      const built = await buildCzNssDecision({
        row: listedMunicipalRow(),
        session: SESSION,
        signal: AbortSignal.timeout(5000),
      });

      expect(built.type).toBe("detail-unavailable");
      expect(built.decision.isListingOnly).toBe(true);
      expect(built.decision.ecli).toBeUndefined();
    });
  }

  /** Build the listed row, with every request under `pathPrefix` answered `status`. */
  const buildWithStatusUnder = async (pathPrefix: string, status: number) => {
    const { requests } = answerUnder(pathPrefix, () =>
      htmlResponse("", status),
    );
    const built = await buildCzNssDecision({
      row: listedMunicipalRow(),
      session: SESSION,
      signal: AbortSignal.timeout(5000),
    });
    return { built, requests };
  };

  for (const status of [401, 403] as const) {
    for (const pathPrefix of [
      "/DokumentDetail/Index/",
      "/DokumentOriginal/Html/",
    ] as const) {
      test(`holds a row whose ${pathPrefix} read answers ${status} with the typed refusal`, async () => {
        const { built, requests } = await buildWithStatusUnder(
          pathPrefix,
          status,
        );

        expect(built.type).toBe("detail-unavailable");
        expect(built.decision.isListingOnly).toBe(true);
        expect(built.decision.fulltext).toBeUndefined();
        const outcome = built.decision.metadata[READ_OUTCOME_METADATA_KEY];
        expect(isReadRefusal(outcome)).toBe(true);
        expect(outcome).toMatchObject({ status, scope: "document" });
        // A refused rich original is never replaced by the text endpoint.
        expect(
          requests.filter(({ url }) => url.includes("/DokumentOriginal/Text/")),
        ).toEqual([]);
      });
    }

    test(`holds a row whose text read answers ${status} with the typed refusal`, async () => {
      installStub({ search: [], htmlDocumentStatus: 404 });
      const served = globalThis.fetch;
      testFetchState.set(
        asFetchMock(
          async (input: string | URL | Request, init?: RequestInit) =>
            new URL(
              input instanceof Request ? input.url : String(input),
            ).pathname.startsWith("/DokumentOriginal/Text/")
              ? htmlResponse("", status)
              : await served(input, init),
        ),
      );

      const built = await buildCzNssDecision({
        row: listedMunicipalRow(),
        session: SESSION,
        signal: AbortSignal.timeout(5000),
      });

      expect(built.type).toBe("detail-unavailable");
      expect(built.decision.isListingOnly).toBe(true);
      expect(built.decision.metadata[READ_OUTCOME_METADATA_KEY]).toMatchObject({
        type: "refused",
        status,
        scope: "document",
      });
    });
  }

  test("a row held for a failed document read states the typed unavailable outcome", async () => {
    const { built } = await buildWithStatusUnder(
      "/DokumentOriginal/Html/",
      500,
    );

    expect(built.decision.isListingOnly).toBe(true);
    const outcome = built.decision.metadata[READ_OUTCOME_METADATA_KEY];
    expect(isStoredReadUnavailable(outcome)).toBe(true);
    expect(outcome).toMatchObject({
      scope: "document",
      cause: { kind: "status", status: 500 },
    });
  });

  test("builds from the text where the portal holds no rich original", async () => {
    installStub({ search: [], htmlDocumentStatus: 404 });

    const built = await buildCzNssDecision({
      row: listedMunicipalRow(),
      session: SESSION,
      signal: AbortSignal.timeout(5000),
    });

    expect(built.type).toBe("built");
    expect(built.decision.fulltext).toContain("Kasační stížnost");
  });
});

describe("NSS publisher retention", () => {
  test("retains reporter components from table cells and keyword codes", () => {
    const detail = parseCzNssDetailMetadata(`
      <table><tr><td class="det-textval" data-field-id="nssjudikat">3540</td>
      <td class="det-textval" data-field-id="nssrok">2017</td>
      <td class="det-textval" data-field-id="nsssesit">4</td></tr></table>
      <div data-field-id="vyhledavanidlehesel"><span class="det-textval">017</span></div>
    `);
    expect(detail).toMatchObject({
      nssReporterNumber: "3540",
      nssReporterYear: "2017",
      nssReporterIssue: "4",
      nssKeywordSearchCode: "017",
    });
  });
});

test("registry metadata belongs to the exact decision rather than its referral", () => {
  const html = `<table><thead><tr><th>Spisová značka</th><th>Předkládací usnesení</th><th>Rozhodnutí RS</th><th>Stav</th></tr></thead><tbody>
    <tr><td>RS 20/2017</td><td><a href="/referral">5 As 140/2014-76</a></td><td><a href="/other">8 As 1/2017-42</a></td><td>Other status</td></tr>
    <tr><td>RS 10/2016</td><td><a href="/earlier">5 As 140/2014-53</a></td><td><a href="/original">5 As 140/2014-76</a></td><td>Rozhodnuto</td></tr>
    <tr class="nssext-extra-table-row"><td><strong>Anotace:</strong> Publisher annotation</td></tr>
  </tbody></table>`;
  expect(
    readNssRegistryMetadata({ html, reference: "5 As 140/2014-76" }),
  ).toMatchObject({
    nssRegistryCaseNumber: "RS 10/2016",
    nssRegistryReferral: "5 As 140/2014-53",
    nssRegistryStatus: "Rozhodnuto",
    nssRegistryAnnotation: "Publisher annotation",
  });
  expect(readNssRegistryMetadata({ html, reference: "missing" })).toEqual({});
});

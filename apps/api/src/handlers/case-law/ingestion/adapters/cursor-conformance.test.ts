/**
 * Cursor conformance: what every case-law adapter must do once its source
 * has nothing left to give.
 *
 * `handlers/case-law/AGENTS.md` states the rule in prose — 13: an exhausted
 * cursor parks so it only re-scans a bounded recent window; 16: a
 * forward-only cursor cannot repair history — and nothing enforced it. A
 * test written next to an adapter cannot enforce it either: it certifies
 * whatever that adapter happens to do, which is how a passing test came to
 * assert a cursor that restarts a 33-year sweep on every cycle. So the check
 * lives outside the adapters, is driven from the registry, and every adapter
 * is subjected to the same walk.
 *
 * Each adapter is walked against a stubbed HTTP layer answering every
 * request the way a source does once every published item is already stored.
 * Offset-paginated sources remain populated: an empty upstream corpus cannot
 * distinguish a correct tail park from a reset to page one. Cursor grammars
 * differ per adapter (a date, an item offset, a `<walk>:<offset>`, a
 * `<number>:<year>`), so nothing here parses one: a cursor is an opaque
 * string, and the invariants are about the SHAPE of the sequence and the
 * FOOTPRINT of the requests that sequence drives.
 */

import { Result } from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import type { AdapterKey } from "@stll/case-law-ingestion-core/case-law-consts";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";

import { getAdapter } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { ES_TC_BOE_ROBOTS } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const testFetchState = createTestFetch();

// ── Bounds ───────────────────────────────────────────────

/**
 * How many `fetchPage` calls a walk may take before the cursor sequence has
 * to have closed a loop.
 *
 * An adapter is allowed a warm-up: several start from a cursor well behind
 * the present and step towards it one slice at a time. The longest honest
 * warm-up in the registry is SK ÚS, which begins at its court's first year
 * and advances a year per call (~34 steps today, one more per calendar
 * year); the populated SK Courts model below needs 101 steps to traverse its
 * backfill and then close one full live-window lap. 192 leaves both shapes
 * ample headroom while an adapter that never converges still fails in
 * seconds rather than running until the test times out.
 */
const MAX_WALK_STEPS = 192;

/**
 * Cursor and HTTP-position budgets live beside each adapter's source model.
 * One global ceiling would let a cheap list adapter inherit CZ ÚS's honest
 * ninety-probe allowance. The total record below makes every new adapter
 * declare both parts of its steady-state cost explicitly.
 */
/** Walks are stubbed and sleepless, but CZ ÚS still drives ~2000 requests. */
const WALK_TIMEOUT_MS = 120_000;

const FIXTURE_CLOCK_MS = new Date("2026-10-06T12:00:00.000Z").getTime();

/**
 * What the pl-courts stub gives the dump: a full page and a short one. The
 * full page proves the offset advances; the short page is where the walk runs
 * out and has to park. The adapter is walked with the empty configuration
 * every adapter gets here, so this is its plain walk.
 */
const PL_DUMP_PAGE_SIZE = 100;
const PL_DUMP_ENTRIES = 150;

/** Stands in for the null start cursor when keying the sequence. */
const START_OF_WALK = "<null>";

// ── Exhausted-source stubs ───────────────────────────────

/**
 * How a source answers once every item it publishes is already stored.
 * Bespoke per adapter because list sources must stay populated while probe
 * and date-window sources legitimately answer with no recent matches. A
 * payload the adapter cannot parse is a fetch error, not an exhausted corpus,
 * and would prove nothing about its cursor.
 */
type ExhaustedSource = (request: {
  readonly method: string;
  readonly url: string;
}) => Response;

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });

const gzipJsonResponse = (body: unknown): Response =>
  new Response(Bun.gzipSync(JSON.stringify(body)), {
    headers: { "Content-Type": "application/gzip" },
  });

const htmlResponse = (body: string): Response =>
  new Response(body, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });

const NALUS_SEARCH_FORM = `<html><body>
  <input id="__VIEWSTATE" value="view-state" />
  <input id="__EVENTVALIDATION" value="validation" />
</body></html>`;

const NALUS_NO_RESULTS = `<html><body>
  <span id="ctl00_MainContent_lbError">
    Pro zadaná kritéria nebyly nalezeny žádné záznamy.
  </span>
  <input id="ctl00_bResults" disabled="disabled" />
</body></html>`;

/** NSS hands out an antiforgery token before it will accept a search. */
const NSS_SESSION_PAGE = `<html><body><form>
  <input type="hidden" name="__RequestVerificationToken" value="conformance" />
</form></body></html>`;

/** A counted empty search renders no rows and no `currParams`. */
const NSS_NO_RESULTS_PAGE =
  "<html><body><p>Počet nalezených záznamů: 0</p><table></table></body></html>";

/** The Tribunal portal's print view, holding one ruling on its only page. */
const TK_ONE_ROW_LISTING = `<html><body><form id="wyszukiwanie">
  <span>Strona wyników: 1 z 1</span>
  <table><tbody id="wyszukiwanie:dataTable_data"><tr data-ri="0"><td>
    <div id="wyszukiwanie:dataTable:0:dokument_:dokument">
      <a href="/ipo/Sprawa?cid=1&amp;dokument=1&amp;sprawa=1"><span class="sygnatura">K 1/20</span></a>
      <br />Wyrok z dnia 1 lipca 2020 r.
      <br />
    </div>
  </td></tr></tbody></table>
</form></body></html>`;

/** A case page whose record states nothing and which holds no ruling tab. */
const TK_EMPTY_CASE_PAGE =
  '<html><body><div id="sprawaForm:tabView:metryka"></div></body></html>';
const xmlResponse = (body: string): Response =>
  new Response(body, { headers: { "Content-Type": "text/xml" } });

/** How many judgments the ncourt-api stub holds, fewer than one window. */
const NCOURT_ENTRIES = 3;

/**
 * The ncourt-api stays populated, like the other offset sources. A row's
 * publication date is the tip's own `publicationDateFrom` where it states
 * one, so each tip lap lists rows its filter admits, all published before
 * the lap's mark once one lap has read them.
 */
const ncourtExhaustedSource = ({ url }: { url: string }): Response => {
  const { pathname, searchParams } = new URL(url);
  if (pathname.endsWith("/judgement/details")) {
    const id = searchParams.get("id") ?? "";
    return xmlResponse(
      `<judgement id="${id}"><signature>I C ${id}/20</signature><date>2020-01-02 01:00:00.0 CET</date><courtId>15050505</courtId><type>SENTENCE</type><judges><judge>Anna Nowak</judge></judges></judgement>`,
    );
  }
  if (pathname.endsWith("/judgement/content")) {
    return xmlResponse(
      '<xPart xDocType="Uz"><xName>Wyrok</xName><xBlock><xText>Wyrok</xText></xBlock></xPart>',
    );
  }
  const offset = Number(searchParams.get("offset") ?? "0");
  const published = `${searchParams.get("publicationDateFrom") ?? "2020-01-03"} 12:00:00.0 CET`;
  const rows = Array.from(
    { length: Math.max(0, NCOURT_ENTRIES - offset) },
    (_, index) =>
      `<judgement><id>${offset + index + 1}</id><signature>I C ${offset + index + 1}/20</signature><date>2020-01-02 01:00:00.0 CET</date><publicationDate>${published}</publicationDate><courtId>15050505</courtId><type>SENTENCE</type></judgement>`,
  );
  return xmlResponse(
    `<judgements total="${NCOURT_ENTRIES}" results="${rows.length}" offset="${offset}" limit="200">${rows.join("")}</judgements>`,
  );
};

// ── Coverage declaration ─────────────────────────────────

/**
 * What this suite does about one adapter. An adapter that cannot be driven
 * without a network, or that needs a stub nobody has written yet, is
 * excluded by name and reason — never skipped silently, and never absent.
 */
type AdapterCoverage =
  | {
      readonly disposition: "exercised";
      readonly exhaustedSource: ExhaustedSource;
      readonly clockMs?: number;
      /** Adapter-specific count of cursors in one legitimate lap. */
      readonly maxSteadyStateCursors: number;
      /** Adapter-specific cost of one legitimate steady-state lap. */
      readonly maxSteadyStatePositions: number;
    }
  | { readonly disposition: "excluded"; readonly reason: string };

/** The UOKiK view the conformance walk reads: dated rows under two undated. */
const UOKIK_VIEW_ROWS = 45;
const UOKIK_UNDATED_ROWS = 2;

const uokikViewEntry = (position: number) => {
  const dated = position > UOKIK_UNDATED_ROWS;
  const unid = position.toString(16).toUpperCase().padStart(32, "0");
  const day = dated ? `01.01.${2030 - position}` : "";
  return {
    "@position": String(position),
    "@unid": unid,
    "@noteid": String(position),
    "@siblings": String(UOKIK_VIEW_ROWS),
    entrydata: [
      {
        "@columnnumber": "0",
        "@name": "$7",
        text: {
          "0": `[<B>Numer decyzji: </B>${dated ? `DOK-${position}/2000` : "-/"}<BR><b>]Data decyzji:      [</B>${day}<BR>][<A HREF=/bp/dec_prez.nsf/0/${unid}?OpenDocument   title='opis dokumentu'></A>][<BR>][<BR>]`,
        },
      },
    ],
  };
};

const uokikExhaustedSource: ExhaustedSource = ({ url }) => {
  const parsed = new URL(url);
  if (!parsed.searchParams.has("ReadViewEntries")) {
    return new Response("Not found", { status: 404 });
  }
  const start = Number(parsed.searchParams.get("Start"));
  const count = Number(parsed.searchParams.get("Count"));
  const step = parsed.searchParams.get("NavigateReverse") === "1" ? -1 : 1;
  const positions = Array.from(
    { length: count },
    (_, index) => start + step * index,
  ).filter((position) => position >= 1 && position <= UOKIK_VIEW_ROWS);
  return jsonResponse({
    "@toplevelentries": String(UOKIK_VIEW_ROWS),
    ...(positions.length === 0
      ? {}
      : { viewentry: positions.map(uokikViewEntry) }),
  });
};

const AT_RIS_COVERAGE = {
  disposition: "exercised",
  exhaustedSource: () =>
    jsonResponse({
      OgdSearchResult: {
        OgdDocumentResults: {
          Hits: {
            "@pageNumber": "1",
            "@pageSize": "100",
            "#text": "0",
          },
        },
      },
    }),
  maxSteadyStateCursors: 4,
  maxSteadyStatePositions: 1,
} as const satisfies AdapterCoverage;

/**
 * Total over the adapter-key vocabulary, so a new jurisdiction fails to
 * compile until someone decides what happens to it here. `Record`, never
 * `Partial<Record>`: a missing decision is the outcome this suite exists to
 * make impossible.
 *
 */
const ADAPTER_CONFORMANCE = {
  [ADAPTER_KEYS.CZ_REGIONAL]: {
    disposition: "exercised",
    exhaustedSource: () =>
      jsonResponse({ items: [], totalPages: 0, pageNumber: 0 }),
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.CZ_NS]: {
    disposition: "exercised",
    exhaustedSource: ({ url }) => {
      const start = Number(new URL(url).searchParams.get("Start"));
      const archiveEntries = 240;
      const pageSize = 40;
      const count = Math.max(0, Math.min(pageSize, archiveEntries - start + 1));
      return jsonResponse({
        "@toplevelentries": String(archiveEntries),
        viewentry: Array.from({ length: count }, () => ({})),
      });
    },
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.CZ_NSS]: {
    disposition: "exercised",
    // The session GET precedes every search POST; only the POST carries a
    // date, so only the POST can report an empty day.
    exhaustedSource: ({ method }) =>
      htmlResponse(method === "POST" ? NSS_NO_RESULTS_PAGE : NSS_SESSION_PAGE),
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 2,
  },
  [ADAPTER_KEYS.CZ_US]: {
    disposition: "exercised",
    exhaustedSource: ({ method }) =>
      htmlResponse(method === "POST" ? NALUS_NO_RESULTS : NALUS_SEARCH_FORM),
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 96,
  },
  [ADAPTER_KEYS.SK_COURTS]: {
    disposition: "exercised",
    // Numbered from one and clamped below it, as the endpoint is: `page=0`
    // answers the first hundred records, exactly like `page=1`. Modelling it
    // zero-indexed would hide a walk that re-reads its first page forever.
    exhaustedSource: ({ url }) => {
      const page = Math.max(1, Number(new URL(url).searchParams.get("page")));
      const pageSize = 100;
      const archiveEntries = 5100;
      const count = Math.max(
        0,
        Math.min(pageSize, archiveEntries - (page - 1) * pageSize),
      );
      return jsonResponse({
        rozhodnutieList: Array.from({ length: count }, () => ({})),
        numFound: archiveEntries,
      });
    },
    maxSteadyStateCursors: 50,
    maxSteadyStatePositions: 50,
  },
  [ADAPTER_KEYS.SK_US]: {
    disposition: "exercised",
    // The portal answers a search that matched nothing with a bare 204.
    exhaustedSource: () => new Response(null, { status: 204 }),
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.PL_COURTS]: {
    disposition: "exercised",
    // The dump stays populated: an empty one could not tell a correct park at
    // the tail from a walk that reset to its own first page.
    exhaustedSource: ({ url }) => {
      const page = Number(new URL(url).searchParams.get("pageNumber"));
      const count = Math.max(
        0,
        Math.min(PL_DUMP_PAGE_SIZE, PL_DUMP_ENTRIES - page * PL_DUMP_PAGE_SIZE),
      );
      return jsonResponse({
        items: Array.from({ length: count }, () => ({})),
      });
    },
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.PL_SN]: {
    disposition: "exercised",
    // The proxy answers a window it holds nothing for with an empty list
    // inside its two envelopes. The crawl never reaches the detail or the
    // document task from here, because it only follows listed rows.
    exhaustedSource: () =>
      jsonResponse({ success: true, data: [{ success: true, data: [] }] }),
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.ES_TC_BOE]: {
    disposition: "exercised",
    // The walk reads a day per request. Place the clock two days after
    // the first slice so it reaches the live frontier within the step cap.
    clockMs: Date.parse("1981-01-03T12:00:00Z"),
    exhaustedSource: ({ url }) =>
      url.endsWith("/robots.txt")
        ? new Response(ES_TC_BOE_ROBOTS, {
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "Content-Length": String(Buffer.byteLength(ES_TC_BOE_ROBOTS)),
            },
          })
        : new Response(null, { status: 404 }),
    maxSteadyStateCursors: 1,
    maxSteadyStatePositions: 0,
  },
  [ADAPTER_KEYS.PL_TK]: {
    disposition: "exercised",
    // Every stage lists one ruling on one page, and its case page states no
    // ruling tab. The crawl reads that ruling once per stage from the old end
    // of the listing and then only rotates between caught-up stages.
    exhaustedSource: ({ url }) =>
      new Response(
        url.includes("/Sprawa?") ? TK_EMPTY_CASE_PAGE : TK_ONE_ROW_LISTING,
        {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": "JSESSIONID=conformance; Path=/ipo",
          },
        },
      ),
    // One cursor per stage in the rotation; each lap opens a session, builds
    // the search and reads the listing's single page.
    maxSteadyStateCursors: 3,
    maxSteadyStatePositions: 3,
  },
  [ADAPTER_KEYS.PL_NSA]: {
    disposition: "excluded",
    reason:
      "a pinned dataset revision read shard by shard, each shard checked against its published digest before a row is read, which no stub can answer; pl-nsa.test.ts walks the cursor to its park over a recorded shard and asserts the park reads nothing",
  },
  [ADAPTER_KEYS.AT_COURTS]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: {
    disposition: "excluded",
    reason:
      "The archive advances by complete paired annual ZIP members; an empty HTTP page is a broken archive, not an exhausted listing. Covered in it-constitutional.test.ts by 'live Italian archives reject a shared missing tail and accept new years beyond the census' and 'walk rests at the end without refetching, stops on broken archives with cursor unmoved, and retries aborted pages cleanly'.",
  },
  [ADAPTER_KEYS.AT_VFGH]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_VWGH]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_BVWG]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_LVWG]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_ASYLGH]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_UBAS]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_UVS]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_VERG]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_UMSE]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_BKS]: AT_RIS_COVERAGE,
  [ADAPTER_KEYS.AT_FINDOK]: {
    disposition: "exercised",
    exhaustedSource: () =>
      gzipJsonResponse({
        generierungsdatum: "07.08.2026 06:16",
        data: [],
      }),
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.EU_ECJ]: {
    disposition: "exercised",
    exhaustedSource: () =>
      jsonResponse({ head: { vars: [] }, results: { bindings: [] } }),
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.COE_ECHR]: {
    disposition: "exercised",
    exhaustedSource: () => jsonResponse({ resultcount: 0, results: [] }),
    maxSteadyStateCursors: 10,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.UK_FCL]: {
    disposition: "exercised",
    exhaustedSource: () =>
      xmlResponse('<feed xmlns="http://www.w3.org/2005/Atom"/>'),
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.HU_BHGY]: {
    disposition: "exercised",
    // The search answers a window it holds nothing for with an empty list and
    // a zero count under `Success: true`. The crawl never reaches the download
    // from here, because it only follows listed rows.
    exhaustedSource: () =>
      jsonResponse({ List: [], Count: 0, Success: true, Message: null }),
    // The sweep steps over every empty window it is allowed to before it banks
    // where it got to, so one lap is the cursor it parks on plus the tip's.
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.PL_KIO]: {
    disposition: "exercised",
    // The listing answers a window it holds nothing for with a zero count and
    // no rows. The crawl never reaches a record from here, because it only
    // follows listed rows.
    exhaustedSource: () =>
      htmlResponse(
        '<input type="hidden" value="0,0,0,0,0" id="resultCounts" />',
      ),
    maxSteadyStateCursors: 4,
    // A parked lap is three single pages: the present month, the count of
    // rows dated up to its end, and the one tail page that count points at —
    // rulings with no issue date sit past every month and are only reachable
    // there.
    maxSteadyStatePositions: 3,
  },
  [ADAPTER_KEYS.PL_NCOURT]: {
    disposition: "exercised",
    // The walk reads the corpus once and hands over to the tip. After a tip
    // lap the lane waits for its day to close: a cycle within it makes no
    // request and returns the cursor it was given.
    exhaustedSource: ncourtExhaustedSource,
    maxSteadyStateCursors: 1,
    maxSteadyStatePositions: 0,
  },
  [ADAPTER_KEYS.PL_KIS]: {
    disposition: "exercised",
    // The newest-id probe (one row) sees the one document the service holds;
    // every month window and the tip list nothing past it.
    exhaustedSource: ({ url }) =>
      jsonResponse(
        url.includes("size=1&")
          ? { results: [{ ID_INFORMACJI: "1" }], totalHits: 1 }
          : { results: [], totalHits: 0 },
      ),
    maxSteadyStateCursors: 4,
    maxSteadyStatePositions: 1,
  },
  [ADAPTER_KEYS.PL_UODO]: {
    disposition: "exercised",
    // The search answers a keyset it holds nothing past with an empty array.
    // The crawl never reaches a body from here, because it only follows
    // listed records.
    exhaustedSource: () => jsonResponse([]),
    // A lap that reaches the tip parks the cursor on the day it ended, and a
    // cycle on that day makes no request and returns the cursor it was given.
    maxSteadyStateCursors: 1,
    maxSteadyStatePositions: 0,
  },
  [ADAPTER_KEYS.PL_UOKIK]: {
    disposition: "exercised",
    // A populated view every row of which is already stored: the walk reads
    // it oldest first, the decision pages answer 404 and are kept on their
    // rows, and the rows stating no date are read once at the top.
    exhaustedSource: uokikExhaustedSource,
    // A lap that reaches the newest row parks the cursor on the day it ended,
    // and a cycle on that day makes no request and returns its cursor.
    maxSteadyStateCursors: 1,
    maxSteadyStatePositions: 0,
  },
  [ADAPTER_KEYS.CZ_UOHS]: {
    disposition: "excluded",
    reason: "the complete JSON-LD export is covered by adapter fixture tests",
  },
  [ADAPTER_KEYS.BR_TJDFT]: {
    disposition: "exercised",
    // Every closed publication day answers an empty window, so the frontier
    // crosses the last closed day's two bases and waits on a day that has
    // not closed: a cycle there sends nothing and returns its cursor.
    exhaustedSource: () =>
      jsonResponse({
        hits: { value: 0 },
        agregacoes: {},
        paginacao: { pagina: 0, tamanho: 40 },
        registros: [],
      }),
    maxSteadyStateCursors: 1,
    maxSteadyStatePositions: 0,
  },
  [ADAPTER_KEYS.CZ_ISIR]: {
    disposition: "excluded",
    reason:
      "the feed walk by action id, the cursor standing still at the feed's end and the stop on an unread document are covered by cz-isir.test.ts against a composed feed page",
  },
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: {
    disposition: "excluded",
    reason:
      "the sitemap walk, the parked cycle at the newest entry, an edited entry met again and the stop on an unread page are covered by cz-ns-sbirka.test.ts against recorded sitemaps",
  },
  [ADAPTER_KEYS.BR_TST]: {
    disposition: "excluded",
    reason:
      "the walk, the window restart, the quiet parked cycle and the rate-limit halt are covered by br-tst.test.ts against a scripted search",
  },
} as const satisfies Record<AdapterKey, AdapterCoverage>;

/**
 * Reading the declaration widens it back to the union. The literal type
 * `satisfies` produced is what makes the record total; the union is what
 * makes an exclusion expressible at the point of use.
 */
const coverageFor = (key: AdapterKey): AdapterCoverage =>
  ADAPTER_CONFORMANCE[key];

const DECLARED_ADAPTER_KEYS = Object.values(ADAPTER_KEYS);

// ── Walk harness ─────────────────────────────────────────

const resolveUrl = (input: string | URL | Request): string => {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
};

/**
 * A position is what the request asks the source for, not the endpoint it
 * asks. Adapters that page by POST body (a SPARQL query, a search filter,
 * an ASP.NET form) hit one URL for every slice of the corpus, so the body
 * has to be part of the identity or their footprint would read as 1 no
 * matter how much they swept.
 */
const positionKey = (
  method: string,
  url: string,
  body: RequestInit["body"],
): string =>
  typeof body === "string" && body.length > 0
    ? `${method} ${url} ${body}`
    : `${method} ${url}`;

type ExhaustedProbe = {
  readonly positions: Set<string>;
  readonly restore: () => void;
};

const installExhaustedSource = (respond: ExhaustedSource): ExhaustedProbe => {
  const positions = new Set<string>();

  testFetchState.set(
    asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = resolveUrl(input);
      const method = init?.method ?? "GET";
      positions.add(positionKey(method, url, init?.body));
      return await Promise.resolve(respond({ method, url }));
    }),
  );

  return {
    positions,
    restore: () => {
      testFetchState.restore();
    },
  };
};

/** One `fetchPage` call and what it cost. */
type WalkStep = {
  /** Cursor handed in. `null` only on the first step. */
  readonly from: string | null;
  /** Cursor handed back. */
  readonly to: string;
  /** Distinct source positions this step requested. */
  readonly positions: readonly string[];
};

type WalkOutcome =
  | {
      readonly type: "converged";
      readonly steps: readonly WalkStep[];
      /** Exactly one lap of the repeating tail. */
      readonly steadyState: readonly WalkStep[];
    }
  /** Still emitting never-before-seen cursors when the cap ran out. */
  | { readonly type: "diverged"; readonly steps: readonly WalkStep[] }
  /** Returned `null`, which restarts the adapter from scratch (rule 13). */
  | { readonly type: "restarted"; readonly steps: readonly WalkStep[] }
  | {
      readonly type: "errored";
      readonly steps: readonly WalkStep[];
      readonly message: string;
    };

type WalkExhaustedOptions = {
  readonly adapter: SourceAdapter;
  readonly maxSteps: number;
  readonly respond: ExhaustedSource;
};

const walkExhausted = async ({
  adapter,
  maxSteps,
  respond,
}: WalkExhaustedOptions): Promise<WalkOutcome> => {
  const steps: WalkStep[] = [];
  const firstSeenAt = new Map<string, number>();
  let cursor: string | null = null;

  for (let step = 0; step < maxSteps; step++) {
    const key = cursor ?? START_OF_WALK;
    const seenAt = firstSeenAt.get(key);
    if (seenAt !== undefined) {
      return { type: "converged", steps, steadyState: steps.slice(seenAt) };
    }
    firstSeenAt.set(key, steps.length);

    const probe = installExhaustedSource(respond);
    const result = await adapter.fetchPage(cursor, {});
    probe.restore();

    if (!Result.isOk(result)) {
      return { type: "errored", steps, message: result.error.message };
    }
    const { nextCursor } = result.value;
    if (nextCursor === null) {
      return { type: "restarted", steps };
    }

    steps.push({
      from: cursor,
      to: nextCursor,
      positions: [...probe.positions],
    });
    cursor = nextCursor;
  }

  return { type: "diverged", steps };
};

const formatSequence = (steps: readonly WalkStep[]): string =>
  [...steps.map((step) => step.from ?? "null"), steps.at(-1)?.to ?? "-"].join(
    " -> ",
  );

const distinctPositions = (steps: readonly WalkStep[]): string[] => [
  ...new Set(steps.flatMap((step) => step.positions)),
];

/** Enough of the footprint to recognise the sweep, not all thousand of it. */
const POSITION_SAMPLE = 6;

const describeFootprint = (positions: readonly string[]): string =>
  `${positions.length} distinct positions, e.g. ${positions
    .slice(0, POSITION_SAMPLE)
    .join(", ")}`;

// ── Invariants ───────────────────────────────────────────

describe("an exhausted source leaves every adapter parked", () => {
  const originalSleep = Bun.sleep;
  let fixtureClock = FIXTURE_CLOCK_MS;
  const setFixtureClock = (time: number) => {
    fixtureClock = time;
    setSystemTime(time);
  };

  beforeEach(() => {
    setFixtureClock(FIXTURE_CLOCK_MS);
    // Keep calendar windows deterministic and spend pacing delays on the
    // fixture clock, so the walk never waits for a live publisher interval.
    Bun.sleep = async (duration) => {
      fixtureClock =
        typeof duration === "number"
          ? fixtureClock + Math.max(0, duration)
          : Math.max(fixtureClock, duration.getTime());
      setSystemTime(fixtureClock);
    };
  });

  afterEach(() => {
    // The walk restores fetch after every step; this covers the step that
    // never returned, so one adapter's stub can never answer the next one's.
    testFetchState.restore();
    Bun.sleep = originalSleep;
    setSystemTime();
  });

  for (const key of DECLARED_ADAPTER_KEYS) {
    const coverage = coverageFor(key);

    if (coverage.disposition === "excluded") {
      test.skip(`${key}: excluded — ${coverage.reason}`, () => {
        expect(coverage.reason.length).toBeGreaterThan(0);
      });
      continue;
    }

    test(
      `${key}: parks within a bounded window`,
      async () => {
        if (coverage.clockMs !== undefined) {
          setFixtureClock(coverage.clockMs);
        }
        expect(Date.now()).toBe(coverage.clockMs ?? FIXTURE_CLOCK_MS);
        const adapter = getAdapter(key);
        expect(adapter, `${key} is declared but not registered`).toBeDefined();
        if (adapter === undefined) {
          return;
        }

        const outcome = await walkExhausted({
          adapter,
          maxSteps: MAX_WALK_STEPS,
          respond: coverage.exhaustedSource,
        });

        switch (outcome.type) {
          case "errored": {
            throw new Error(
              `${key}: the exhausted-source stub does not satisfy this adapter (${outcome.message}). Fix the stub; an unparseable payload proves nothing about the cursor.`,
            );
          }
          case "restarted": {
            throw new Error(
              `${key}: returned a null cursor, which restarts the adapter from scratch instead of parking (rule 13). Sequence: ${formatSequence(outcome.steps)}`,
            );
          }
          case "diverged": {
            throw new Error(
              `${key}: still emitting never-before-seen cursors after ${MAX_WALK_STEPS} steps against an exhausted source, so the sweep never converges. Sequence: ${formatSequence(outcome.steps)}`,
            );
          }
          case "converged": {
            // 2. Bounded steady state, by cursor.
            expect(
              outcome.steadyState.length,
              `${key}: steady state spans ${outcome.steadyState.length} cursors, above the adapter-specific bound of ${coverage.maxSteadyStateCursors}. Sequence: ${formatSequence(outcome.steps)}`,
            ).toBeLessThanOrEqual(coverage.maxSteadyStateCursors);

            // 2/3. Bounded steady state, by what a lap actually re-fetches.
            const positions = distinctPositions(outcome.steadyState);
            expect(
              positions.length,
              `${key}: one lap of the parked cursor re-fetches ${describeFootprint(positions)}. The adapter-specific bound is ${coverage.maxSteadyStatePositions}: a parked adapter re-checks a bounded recent window, it does not re-sweep its corpus (rules 13 and 16). Sequence: ${formatSequence(outcome.steps)}`,
            ).toBeLessThanOrEqual(coverage.maxSteadyStatePositions);
            break;
          }
          default: {
            const unhandled: never = outcome;
            throw new Error(`Unhandled walk outcome: ${String(unhandled)}`);
          }
        }
      },
      WALK_TIMEOUT_MS,
    );
  }
});

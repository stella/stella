import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { fileURLToPath } from "node:url";

import {
  decodeSourceRawEnvelope,
  decodeSourceRawEnvelopeObjects,
  encodeSourceRawEnvelope,
  type IngestionResult,
  listingIdentityKey,
  SOURCE_DOCUMENT_ID_MAX_LENGTH,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
/* oxlint-disable typescript/promise-function-async -- fetch mock callbacks return Promise.resolve without being async */
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { sha256Hex } from "@stll/sha256/bun";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  buildSkUsDecision,
  fetchSkUsListing,
  SK_US_FIRST_SLICE,
  skUsAdapter,
  skUsListingIdentity,
} from "@/api/handlers/case-law/ingestion/adapters/sk-us";
import { tipWindowSlices } from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import { errorTag } from "@/api/lib/errors/error-tag";
import {
  isReadRefusal,
  READ_OUTCOME_METADATA_KEY,
  readAbsent,
  readPresent,
  type ReadRefusal,
} from "@/api/lib/errors/read-outcome";
import {
  AdapterFetchError,
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import { readGzipJson } from "@/api/lib/gzip-json";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/lib/rate-limit/publisher-request-gate";
import { isRecord } from "@/api/lib/type-guards";
import { requireReconciliation } from "@/api/tests/helpers/case-law-adapter-test-utils";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

registerSharedPublisherGate();
const testFetchState = createTestFetch();

const reconciliation = requireReconciliation(skUsAdapter);

test.each([403, 429])(
  "HTTP %s search refusal stays typed on crawl and reconciliation",
  async (status) => {
    const crawl = mockFetch({ search: [{ type: "status", status }] });
    const result = await skUsAdapter.fetchPage("2021:0", {});
    expect(result.isErr() ? result.error : undefined).toMatchObject({
      httpStatus: status,
      stopKind: "publisher_refusal",
    });
    expect(crawl.calls()).toBe(1);

    const slice = mockFetch({ search: [{ type: "status", status }] });
    const rejected = await rejectionOf(
      reconciliation.listSlicePage({ slice: "2021-01", page: 0 }),
    );
    expect(rejected).toMatchObject({
      httpStatus: status,
      stopKind: "publisher_refusal",
    });
    expect(slice.calls()).toBe(1);
  },
);

const storedReplayInput = (decision: IngestionResult) => {
  const objects = decision.sourceRawObjects ?? {};
  const refs = Object.fromEntries(
    Object.entries(objects).map(([part, object]) => [
      part,
      {
        location: part,
        sha256: sha256Hex(object.bytes),
        byteLength: object.bytes.byteLength,
        contentType: object.contentType,
      },
    ]),
  );
  return {
    raw: new TextEncoder().encode(
      encodeSourceRawEnvelope(
        decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
          panic("Missing source envelope"),
        refs,
      ),
    ),
    contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    caseNumber: decision.caseNumber,
    sourceDocumentId: decision.sourceDocumentId ?? null,
    court: decision.court,
    language: decision.language,
    ecli: decision.ecli ?? null,
    decisionDate: decision.decisionDate ?? null,
    decisionType: decision.decisionType ?? null,
    sourceUrl: decision.sourceUrl ?? null,
    documentUrl: decision.documentUrl ?? null,
    metadata: decision.metadata,
    readObject: async (key: string) => Result.ok(objects[key]?.bytes ?? null),
  };
};

/**
 * The stored refusal marker, typed as the stored shape: metadata values are
 * branded plain text, so the narrowed metadata value cannot be compared with
 * a literal directly.
 */
const storedRefusal = (decision: IngestionResult): ReadRefusal => {
  const marker = decision.metadata[READ_OUTCOME_METADATA_KEY];
  if (!isReadRefusal(marker)) {
    throw new Error("expected a stored refusal");
  }
  return marker;
};

/**
 * Whether the reconciliation walk reads this held row again: its row states
 * a value the adapter's `recheckHeld` rule names.
 */
const readAgainByReconciliation = (decision: IngestionResult): boolean => {
  const recheck = reconciliation.recheckHeld;
  if (recheck === undefined) {
    return false;
  }
  const stated = decision.metadata[recheck.metadataKey];
  return recheck.values.some((value) => value === stated);
};

const SEARCH_PATH = "/o/v1/dms/search";
const CONTENT_PATH = "/o/v1/dms/content";
const CODELIST_PATH = "/o/v1/codelist/decision";
const COURT_FILE_PREFIX = "/o/v1/dms/file/";
const DOWNLOAD_PREFIX = "/docDownload/";

/**
 * The decision text the stubbed service renders, carrying one anonymized
 * run: a black-on-black span over non-breaking spaces, which is how this
 * court redacts.
 */
const DOCUMENT_XHTML =
  `<html><body><div><span style="font-size: 21px; ">N\u00c1LEZ<br/><br/></span>` +
  `<span style="font-size: 12px; ">\u00dastavn\u00fd s\u00fad rozhodol o s\u0165a\u017enosti s\u0165a\u017eovate\u013ea <br/></span>` +
  `<span style="color: #000000; background-color: #000000; font-size: 12px; ">${"&nbsp;".repeat(6)}</span>` +
  `<span style="font-size: 12px; "> takto <br/><br/>rozh od ol :  <br/><br/>` +
  `S\u0165a\u017enosti sa vyhovuje. <br/></span></div></body></html>`;

const CODELIST_BODY = JSON.stringify({
  codelist: {
    mkJudgeReporter: ["Ivan Fia\u010dan"],
    mkDifferentViewJudges: ["Peter Straka"],
  },
});

const COURT_FILE_BODY = JSON.stringify({
  documents: [
    {
      docType: "USSR_COURTFILE",
      documentId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      mkEntryDate: "06/30/2020 00:00:00",
      mkReferences: ["2196/2020"],
    },
  ],
  numFound: 1,
});

/** The facet counts a docket-narrowed search answers with. */
const facetsBody = (judges: readonly string[]): string =>
  JSON.stringify({
    documents: [],
    numFound: judges.length,
    facetCount: {
      mkDifferentViewJudges: Object.fromEntries(
        judges.map((judge) => [judge, 1]),
      ),
      mkDefendant: { "Najvy\u0161\u0161\u00ed s\u00fad SR": 1 },
      mkPublicDefendant: {},
      mkViolator: {},
      mkFormOfProposer: { "Fyzick\u00e1 osoba": 1 },
      mkKindOfOtherProposer: {},
      mkFileNumberOfDefendantProceeding: {},
    },
  });

/**
 * Items shaped like the DMS actually answers: real document ids, the court's
 * own docket spelling, and its `MM/DD/YYYY HH:mm:ss` dates. A shortened stand-in
 * would let an identity or date rule pass here and fail on live traffic.
 */
const PLENARY_OPINION = {
  documentId: "7964d54e-6708-48e9-92cc-5cc400aab1e3",
  mkDocumentType: "Rozhodnutie - Nález",
  mkRSAPNumberOfFile: "PL. ÚS 4/2020",
  mkRVPNumberOfFile: "1448/2020",
  mkECLI: "ECLI:SK:USSR:2020:PL.US.4.2020.1",
  mkDateOfDecision: "03/12/2020 00:00:00",
  mkFormOfDecision: "Nález",
  mkJudgeReporter: "Ivan Fiačan",
} as const;

const CHAMBER_RESOLUTION = {
  documentId: "2d6903ee-0dd6-4281-8edc-8c814a52b0b1",
  mkDocumentType: "Rozhodnutie - Uznesenie z predbežného prerokovania",
  mkRSAPNumberOfFile: "I. ÚS 132/93",
  mkDateOfDecision: "12/15/1993 00:00:00",
  mkFormOfDecision: "Uznesenie",
} as const;

/** The identity the same record has when listed without its document id. */
const quarantineIdentityOf = (doc: Parameters<typeof skUsListingIdentity>[0]) =>
  skUsListingIdentity({ ...doc, documentId: null });

/** The DMS lists metadata rows with no downloadable document behind them. */
const WITHOUT_DOCUMENT_ID = {
  mkDocumentType: "Rozhodnutie - Uznesenie z predbežného prerokovania",
  mkRSAPNumberOfFile: "I. ÚS 132/93",
  mkDateOfDecision: "12/15/1993 00:00:00",
} as const;

type SearchBody = {
  start: number;
  pageSize: number;
  docType: string;
  searchFilter: {
    filterNameValue: {
      type: string;
      fieldName: string;
      fieldValue: { FROM: string; TO: string };
    }[];
  };
};

const parseSearchBody = (init: RequestInit | undefined): SearchBody => {
  const body: unknown = JSON.parse(
    typeof init?.body === "string" ? init.body : "{}",
  );
  // The mock feeds back exactly what the adapter serialized; the assertions
  // below are what actually check its shape.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-local narrowing of the adapter's own request body
  return body as SearchBody;
};

const dateRangeOf = (body: SearchBody): { FROM: string; TO: string } => {
  const filter = body.searchFilter.filterNameValue.at(0);
  if (filter === undefined) {
    throw new Error("search body carried no filter");
  }
  return filter.fieldValue;
};

/** How the stubbed DMS answers one search request. */
type SearchStub =
  | {
      type: "page";
      documents: readonly Record<string, unknown>[];
      numFound: number;
    }
  /** A 2xx body the response validator has to judge on its own. */
  | { type: "body"; json: string }
  | { type: "status"; status: number };

/** How the stubbed document download answers. */
type DownloadStub =
  | { type: "pdf" }
  /** A 200 carrying the portal's error page instead of the document. */
  | { type: "not-a-pdf" }
  | { type: "status"; status: number }
  /** The request fails before any response, as a dropped connection does. */
  | { type: "fails"; error: Error }
  /** A 200 whose body resets after its first bytes. */
  | { type: "body-resets" };

type MockOptions = {
  /** Listing responses, one per request, in order. */
  search: readonly SearchStub[];
  /** Answers derived from the window asked for; takes precedence over `search`. */
  searchFor?: (body: SearchBody) => SearchStub;
  download?: DownloadStub;
  contentBody?: string;
  onSearch?: (body: SearchBody, headers: Headers) => void;
  /** Judges the per-docket facet query reports as dissenting. */
  dissenters?: readonly string[];
  /** How each supplementary surface answers; unnamed ones serve their response. */
  supplementary?: Partial<Record<SupplementarySurface, SurfaceAnswer>>;
  collection?: SearchStub;
  codelistBody?: string;
};

/** The responses served for one decision beside its listing row and its file. */
const SUPPLEMENTARY_SURFACES = [
  "content",
  "facets",
  "collection",
  "file",
  "codelist",
] as const;

type SupplementarySurface = (typeof SUPPLEMENTARY_SURFACES)[number];

/** How a surface answers in place of the response it serves. */
type SurfaceAnswer =
  | { type: "status"; status: number }
  | { type: "empty-200" }
  | { type: "timeout" };

/** The answers that are failures to read, not the service stating an absence. */
const FAILED_READS = [
  { type: "status", status: 500 },
  { type: "status", status: 204 },
  { type: "empty-200" },
  { type: "timeout" },
] as const satisfies readonly SurfaceAnswer[];

const surfaceAnswer = (
  answer: SurfaceAnswer | undefined,
  served: () => Response,
): Promise<Response> => {
  if (answer === undefined) {
    return Promise.resolve(served());
  }
  switch (answer.type) {
    case "status":
      return Promise.resolve(
        new Response(answer.status === 204 ? null : "", {
          status: answer.status,
        }),
      );
    case "empty-200":
      return Promise.resolve(new Response("", { headers: JSON_HEADERS }));
    case "timeout":
      return Promise.reject(
        new DOMException("The operation timed out.", "TimeoutError"),
      );
    default: {
      const exhaustive: never = answer;
      throw new Error(
        `unhandled surface answer: ${JSON.stringify(exhaustive)}`,
      );
    }
  }
};

/**
 * Whether a search body is the crawl's listing query or the per-docket facet
 * query. Both go to the same endpoint; only the second narrows on the docket,
 * which is what makes the two countable apart.
 */
const isFacetQuery = (body: SearchBody): boolean =>
  body.searchFilter.filterNameValue.some(
    (filter) => filter.fieldName === "mkRSAPNumberOfFileNorm",
  );

/** A payload that opens like a real PDF; its body is not a parseable one. */
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\n");

const downloadResponse = (stub: DownloadStub): Response => {
  switch (stub.type) {
    case "pdf":
      return new Response(PDF_BYTES, {
        headers: { "Content-Type": "application/pdf" },
      });
    case "not-a-pdf":
      return new Response(
        "<html><body>Dokument nie je dostupný</body></html>",
        {
          headers: { "Content-Type": "text/html" },
        },
      );
    case "status":
      return new Response(null, { status: stub.status });
    case "fails":
      throw stub.error;
    case "body-resets":
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            controller.enqueue(PDF_BYTES.slice(0, 8));
          },
          pull: (controller) => {
            controller.error(new TypeError("Connection reset by peer"));
          },
        }),
        { headers: { "Content-Type": "application/pdf" } },
      );
    default: {
      const exhaustive: never = stub;
      throw new Error(`unhandled download stub: ${JSON.stringify(exhaustive)}`);
    }
  }
};

/**
 * bun-types declares `.rejects.toThrow` as void, so awaiting it trips
 * type-aware lint; capture the rejection explicitly instead.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  await Promise.allSettled([promise]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );

const JSON_HEADERS = { "Content-Type": "application/json" } as const;

const searchResponse = (stub: SearchStub): Response => {
  switch (stub.type) {
    case "page":
      return new Response(
        JSON.stringify({ documents: stub.documents, numFound: stub.numFound }),
        {
          headers: JSON_HEADERS,
        },
      );
    case "body":
      return new Response(stub.json, { headers: JSON_HEADERS });
    case "status":
      return new Response(stub.status === 204 ? null : "upstream failure", {
        status: stub.status,
      });
    default: {
      const exhaustive: never = stub;
      throw new Error(`unhandled search stub: ${JSON.stringify(exhaustive)}`);
    }
  }
};

type MockHandle = {
  contents: string[];
  /** Listing queries: the crawl's own cost, excluding the facet reads. */
  calls: () => number;
  downloads: () => number;
  facetCalls: () => number;
};

test("two refused documents at one DMS endpoint store a hold before the third", async () => {
  const documents = ["101", "102", "103"].map((documentId) => ({
    ...PLENARY_OPINION,
    documentId,
  }));
  const stub = mockFetch({
    search: [{ type: "page", documents, numFound: 3 }],
    supplementary: { content: { type: "status", status: 403 } },
  });
  let time = 1_800_000_000_000;
  const now = () => time;
  const store = publisherGateRedisFixture(now);
  const page = await withPublisherGateFixture(
    {
      redis: () => store.redis,
      now,
      sleep: async (duration) => {
        time += duration;
      },
    },
    async () => await skUsAdapter.fetchPage("2021:0", {}),
  );
  expect(stub.contents).toHaveLength(2);
  expect(stub.contents.at(0)).toContain('"documentId":"101"');
  expect(stub.contents.at(1)).toContain('"documentId":"102"');
  expect(page.isErr() ? page.error : undefined).toMatchObject({
    stopKind: "publisher_refusal",
  });
  expect(store.cooldownUntil()).toBeGreaterThan(now());
});

test("repeat refusals for the same POST body count once", async () => {
  const stub = mockFetch({
    search: [
      {
        type: "page",
        documents: [PLENARY_OPINION, PLENARY_OPINION],
        numFound: 2,
      },
    ],
    supplementary: { content: { type: "status", status: 403 } },
  });
  const page = await skUsAdapter.fetchPage("2021:0", {});
  expect(stub.contents).toHaveLength(2);
  expect(stub.contents.at(0)).toEqual(stub.contents.at(1));
  expect(page.isOk()).toBe(true);
});

const mockFetch = ({
  dissenters = [],
  download = { type: "pdf" },
  onSearch,
  search,
  searchFor,
  supplementary = {},
  collection = { type: "page", documents: [], numFound: 0 },
  codelistBody = CODELIST_BODY,
  contentBody = JSON.stringify({
    content: Buffer.from(DOCUMENT_XHTML).toBase64(),
  }),
}: MockOptions): MockHandle => {
  const contents: string[] = [];
  let searchCall = 0;
  let downloadCall = 0;
  let facetCall = 0;
  testFetchState.set(
    asFetchMock((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === SEARCH_PATH) {
        const body = parseSearchBody(init);
        if (body.docType === "USSR_ZNAU") {
          return surfaceAnswer(supplementary.collection, () =>
            searchResponse(collection),
          );
        }
        if (isFacetQuery(body)) {
          facetCall += 1;
          return surfaceAnswer(
            supplementary.facets,
            () =>
              new Response(facetsBody(dissenters), { headers: JSON_HEADERS }),
          );
        }
        onSearch?.(body, new Headers(init?.headers));
        const next =
          searchFor?.(body) ??
          search.at(Math.min(searchCall, search.length - 1));
        searchCall += 1;
        return Promise.resolve(
          next === undefined
            ? new Response("no search response stubbed", { status: 500 })
            : searchResponse(next),
        );
      }
      if (url.pathname === CONTENT_PATH) {
        if (typeof init?.body !== "string") {
          panic("Expected a serialized content request");
        }
        contents.push(init.body);
        return surfaceAnswer(
          supplementary.content,
          () => new Response(contentBody, { headers: JSON_HEADERS }),
        );
      }
      if (url.pathname === CODELIST_PATH) {
        return surfaceAnswer(
          supplementary.codelist,
          () => new Response(codelistBody, { headers: JSON_HEADERS }),
        );
      }
      if (url.pathname.startsWith(COURT_FILE_PREFIX)) {
        return surfaceAnswer(
          supplementary.file,
          () => new Response(COURT_FILE_BODY, { headers: JSON_HEADERS }),
        );
      }
      if (url.pathname.startsWith(DOWNLOAD_PREFIX)) {
        downloadCall += 1;
        return Promise.resolve(downloadResponse(download));
      }
      return Promise.resolve(
        new Response(`unexpected request: ${url.toString()}`, { status: 500 }),
      );
    }),
  );
  return {
    contents,
    calls: () => searchCall,
    downloads: () => downloadCall,
    facetCalls: () => facetCall,
  };
};

describe("sk-us reconciliation slices", () => {
  beforeAll(() => {
    setSystemTime(new Date("2026-08-11T09:30:00.000Z"));
  });

  afterAll(() => {
    setSystemTime();
  });

  test("starts at the first month the API publishes for", () => {
    expect(reconciliation.firstSlice).toBe("1993-01");
    expect(SK_US_FIRST_SLICE).toBe(reconciliation.firstSlice);
  });

  test("slices a UTC instant to its calendar month", () => {
    expect(reconciliation.sliceOf(new Date("2026-01-31T23:59:59.999Z"))).toBe(
      "2026-01",
    );
    // A local-time month would answer 2026-01 here in any negative offset.
    expect(reconciliation.sliceOf(new Date("2026-02-01T00:00:00.000Z"))).toBe(
      "2026-02",
    );
  });

  test("steps across the year boundary in both directions", () => {
    expect(reconciliation.nextSlice("2020-12")).toBe("2021-01");
    expect(reconciliation.previousSlice("2021-01")).toBe("2020-12");
  });

  test("stops at the ends of the walk", () => {
    expect(reconciliation.previousSlice(SK_US_FIRST_SLICE)).toBeNull();
    expect(reconciliation.previousSlice("1993-02")).toBe(SK_US_FIRST_SLICE);
    // The tip is the current month; there is no slice past it to walk into.
    expect(reconciliation.nextSlice("2026-08")).toBeNull();
    expect(reconciliation.nextSlice("2026-07")).toBe("2026-08");
  });

  test("walk order is the ledger's lexicographic order", () => {
    let slice = SK_US_FIRST_SLICE;
    let walked = 0;
    // Bounded so a broken step cannot spin the suite; far above the ~400
    // months between the feed's first slice and the frozen clock.
    for (; walked < 1000; walked += 1) {
      const next = reconciliation.nextSlice(slice);
      if (next === null) {
        break;
      }
      // The ledger orders slices as plain strings, so every step forward must
      // also be a step up in byte order.
      expect(next > slice).toBe(true);
      expect(reconciliation.previousSlice(next)).toBe(slice);
      slice = next;
    }
    expect(slice).toBe(reconciliation.sliceOf(new Date()));
    expect(walked).toBe(403);
  });

  test("tip window is six months, newest first", () => {
    expect(tipWindowSlices(reconciliation, new Date())).toEqual([
      "2026-08",
      "2026-07",
      "2026-06",
      "2026-05",
      "2026-04",
      "2026-03",
    ]);
  });

  test("tip window truncates at the first slice for a young source", () => {
    expect(tipWindowSlices(reconciliation, new Date("1993-03-15T00:00:00Z"))) //
      .toEqual(["1993-03", "1993-02", "1993-01"]);
  });
});

describe("sk-us listing identity", () => {
  test("keys an item on the DMS document id, as the crawl stores it", () => {
    expect(skUsListingIdentity(PLENARY_OPINION)).toEqual({
      type: "document",
      sourceDocumentId: PLENARY_OPINION.documentId,
    });
    expect(listingIdentityKey(skUsListingIdentity(PLENARY_OPINION))).toBe(
      `document:${PLENARY_OPINION.documentId}`,
    );
  });

  test("a docket's documents are separate identities, as the store now is", () => {
    // The court publishes each opinion of a plenary decision as its own
    // document under one docket; keyed on the docket they were one row.
    const sibling = {
      ...PLENARY_OPINION,
      documentId: "9c2f0f01-6a2f-4a53-9a4e-2b6cf9a5f4d2",
    };
    expect(listingIdentityKey(skUsListingIdentity(sibling))).not.toBe(
      listingIdentityKey(skUsListingIdentity(PLENARY_OPINION)),
    );
  });

  test("an id the decision column cannot hold keys the row's audit identity", () => {
    // Keyed as the same record listed with no id at all, so the row is
    // stored once rather than hunted under an id no column can hold.
    const identity = skUsListingIdentity({
      ...PLENARY_OPINION,
      documentId: "d".repeat(SOURCE_DOCUMENT_ID_MAX_LENGTH + 1),
    });
    expect(identity).toMatchObject({ type: "document" });
    expect(identity).toEqual(quarantineIdentityOf(PLENARY_OPINION));
  });

  test("a row with no document id is keyed on its audit identity, not dropped", () => {
    const identity = skUsListingIdentity(WITHOUT_DOCUMENT_ID);
    expect(identity).toMatchObject({ type: "document" });
    expect(listingIdentityKey(identity)).toMatch(
      /^document:sk-us-quarantine:[0-9a-f]{64}$/u,
    );
    // The DMS states empty fields as null; null states no id either.
    expect(
      skUsListingIdentity({ ...WITHOUT_DOCUMENT_ID, documentId: null }),
    ).toEqual(identity);
  });

  test("an item stating nothing that names it stays unidentifiable", () => {
    // A usable id with no docket is not quarantined: the id is the record.
    expect(
      skUsListingIdentity({ ...CHAMBER_RESOLUTION, mkRSAPNumberOfFile: "" }),
    ).toEqual({
      type: "unidentifiable",
    });
    expect(
      skUsListingIdentity({ ...WITHOUT_DOCUMENT_ID, mkRSAPNumberOfFile: "" }),
    ).toEqual({
      type: "unidentifiable",
    });
    expect(
      listingIdentityKey(
        skUsListingIdentity({
          ...WITHOUT_DOCUMENT_ID,
          mkRSAPNumberOfFile: null,
        }),
      ),
    ).toBeNull();
  });
});

describe("sk-us row without a usable document id", () => {
  afterEach(() => {
    testFetchState.restore();
  });

  test("the audit identity is read off fields that survive the id coming back", () => {
    const identity = quarantineIdentityOf(PLENARY_OPINION);
    // Listing position, the ECLI and later publication dates move between
    // listings of one record; the identity does not.
    expect(
      quarantineIdentityOf({
        ...PLENARY_OPINION,
        index: 41,
        mkECLI: null,
        mkPublicationDate: "04/01/2020 00:00:00",
      }),
    ).toEqual(identity);
    // A separate opinion under the same docket on the same day is its own row.
    expect(
      quarantineIdentityOf({ ...PLENARY_OPINION, mkDifferentView: "Áno" }),
    ).not.toEqual(identity);
    expect(
      quarantineIdentityOf({ ...PLENARY_OPINION, mkRVPNumberOfFile: "1/2020" }),
    ).not.toEqual(identity);
  });

  test("the crawl stores it listing-only without asking the court for more", async () => {
    const stub = mockFetch({
      search: [
        {
          type: "page",
          documents: [WITHOUT_DOCUMENT_ID],
          numFound: 1,
        },
      ],
    });

    const page = (await skUsAdapter.fetchPage("2021:0", {})).unwrap();

    const identity = skUsListingIdentity(WITHOUT_DOCUMENT_ID);
    expect(page.itemBuildFailures).toEqual([]);
    expect(page.decisions).toHaveLength(1);
    expect(page.decisions.at(0)).toMatchObject({
      sourceDocumentId:
        identity.type === "document" ? identity.sourceDocumentId : null,
      caseNumber: WITHOUT_DOCUMENT_ID.mkRSAPNumberOfFile,
      court: "Ústavný súd SR",
      decisionDate: "1993-12-15",
      isListingOnly: true,
      metadata: {
        identityQuarantined: true,
        listedOnly: true,
        listedOnlyReason: "no_usable_document_id",
        documentType: WITHOUT_DOCUMENT_ID.mkDocumentType,
      },
    });
    expect(page.decisions.at(0)?.caseNumberIsPlaceholder).toBeUndefined();
    expect(page.decisions.at(0)?.sourceUrl).toBeUndefined();
    expect(
      decodeSourceRawEnvelope(page.decisions.at(0)?.sourceRaw ?? ""),
    ).toEqual({
      listing: JSON.stringify(WITHOUT_DOCUMENT_ID),
    });
    expect(stub.downloads()).toBe(0);
    expect(stub.facetCalls()).toBe(0);
  });

  test("a row stating only its registry number is labelled a placeholder", async () => {
    mockFetch({ search: [] });
    const registryOnly = {
      ...WITHOUT_DOCUMENT_ID,
      mkRSAPNumberOfFile: null,
      mkRVPNumberOfFile: "1448/2020",
    };

    const built = await buildSkUsDecision(registryOnly);

    if (built.type !== "built") {
      throw new Error(`expected a built row, got ${built.type}`);
    }
    const { caseNumber, caseNumberIsPlaceholder, sourceDocumentId } =
      built.decision;
    expect(caseNumberIsPlaceholder).toBe(true);
    expect(String(caseNumber)).toBe(String(sourceDocumentId));
    expect(listingIdentityKey(skUsListingIdentity(registryOnly))).toBe(
      `document:${String(sourceDocumentId)}`,
    );
  });

  test("the reconciliation builds a parked one and holds it without a document", async () => {
    mockFetch({ search: [] });
    // Parked as JSONB, where the DMS's null document id survives.
    const parked: unknown = structuredClone({
      ...WITHOUT_DOCUMENT_ID,
      documentId: null,
    });

    const built = await reconciliation.buildDecision(parked);

    expect(built).toMatchObject({
      type: "built",
      decision: { isListingOnly: true },
    });
    const identity = skUsListingIdentity(WITHOUT_DOCUMENT_ID);
    // Read as held, or the walk would hunt a document nothing can address.
    expect(reconciliation.heldWithoutDetail?.(identity)).toBe(true);
    expect(
      reconciliation.heldWithoutDetail?.(skUsListingIdentity(PLENARY_OPINION)),
    ).toBe(false);
  });

  test("the keyed record takes over the row its id-less listing stored", async () => {
    mockFetch({ search: [] });

    const built = await buildSkUsDecision(PLENARY_OPINION);

    const quarantined = quarantineIdentityOf(PLENARY_OPINION);
    expect(built.type).toBe("built");
    expect(
      built.type === "built"
        ? built.decision.sourceDocumentIdRepairAliases
        : undefined,
    ).toEqual([
      quarantined.type === "document" ? quarantined.sourceDocumentId : "",
    ]);
  });

  test("a stored quarantined row replays to itself", async () => {
    mockFetch({ search: [] });
    const built = await buildSkUsDecision(WITHOUT_DOCUMENT_ID);
    if (built.type !== "built") {
      throw new Error(`expected a built row, got ${built.type}`);
    }

    const replayed = await skUsAdapter.reparseStoredRaw?.(
      storedReplayInput(built.decision),
    );

    expect(replayed).toEqual({ type: "parsed", result: built.decision });
    expect(
      await skUsAdapter.reparseStoredRaw?.({
        ...storedReplayInput(built.decision),
        sourceDocumentId: "another-row",
      }),
    ).toMatchObject({ type: "rejected" });
  });

  test("a stored quarantined row replays to itself when its docket carries a character ingestion strips", async () => {
    mockFetch({ search: [] });
    const docket = WITHOUT_DOCUMENT_ID.mkRSAPNumberOfFile;
    const withStrippedCharacters = {
      ...WITHOUT_DOCUMENT_ID,
      mkRSAPNumberOfFile: `\u200B${docket}\uFEFF`,
    };
    const built = await buildSkUsDecision(withStrippedCharacters);
    if (built.type !== "built") {
      throw new Error(`expected a built row, got ${built.type}`);
    }
    // What the pipeline stores: the raw without the characters it strips.
    const stored = sanitizeResult(built.decision).unwrap();

    const replayed = await skUsAdapter.reparseStoredRaw?.(
      storedReplayInput(stored),
    );

    expect(replayed).toMatchObject({
      type: "parsed",
      result: {
        sourceDocumentId: stored.sourceDocumentId,
        caseNumber: docket,
      },
    });
    expect(skUsListingIdentity(withStrippedCharacters)).toEqual(
      skUsListingIdentity(WITHOUT_DOCUMENT_ID),
    );
  });

  test("a text field of another type reads as absent instead of failing the row", async () => {
    mockFetch({ search: [] });
    // Parked as JSONB, where a field whose type the DMS changed survives.
    const parked: unknown = structuredClone({
      ...WITHOUT_DOCUMENT_ID,
      mkClauseTitle: 7,
      mkClauseText: ["Právna veta"],
    });

    const built = await reconciliation.buildDecision(parked);

    expect(built).toMatchObject({
      type: "built",
      decision: {
        isListingOnly: true,
        textFields: {
          headnote: { type: "absent" },
          legalSentence: { type: "absent" },
        },
      },
    });
    expect(
      built.type === "built"
        ? decodeSourceRawEnvelope(built.decision.sourceRaw ?? "")
        : undefined,
    ).toEqual({ listing: JSON.stringify(parked) });
  });
});

describe("sk-us listSlicePage", () => {
  afterEach(() => {
    testFetchState.restore();
  });

  test("asks the publisher for exactly the slice's month", async () => {
    const ranges: { FROM: string; TO: string }[] = [];
    const authHeaders: (string | null)[] = [];
    mockFetch({
      search: [{ type: "page", documents: [], numFound: 0 }],
      onSearch: (body, headers) => {
        ranges.push(dateRangeOf(body));
        authHeaders.push(headers.get("Authorization"));
        expect(body.docType).toBe("USSR_DECISION_MK");
        expect(body.pageSize).toBe(100);
      },
    });

    await reconciliation.listSlicePage({ slice: "2020-03", page: 0 });
    await reconciliation.listSlicePage({ slice: "2020-02", page: 2 });
    await reconciliation.listSlicePage({ slice: "2021-02", page: 0 });

    expect(ranges).toEqual([
      { FROM: "2020-03-01", TO: "2020-03-31" },
      // February's last day is derived, not assumed: a leap year and a
      // common one must not ask for the same window.
      { FROM: "2020-02-01", TO: "2020-02-29" },
      { FROM: "2021-02-01", TO: "2021-02-28" },
    ]);
    // The endpoint rejects a request carrying a token it cannot verify.
    expect(authHeaders).toEqual([null, null, null]);
  });

  test("pages a month by the listing page size", async () => {
    const starts: number[] = [];
    mockFetch({
      search: [{ type: "page", documents: [PLENARY_OPINION], numFound: 361 }],
      onSearch: (body) => {
        starts.push(body.start);
      },
    });

    const first = await reconciliation.listSlicePage({
      slice: "2026-06",
      page: 0,
    });
    const last = await reconciliation.listSlicePage({
      slice: "2026-06",
      page: 3,
    });

    expect(starts).toEqual([0, 300]);
    expect(first.totalPages).toBe(4);
    expect(last.totalPages).toBe(4);
    expect(first.items).toHaveLength(1);
    expect(first.items.at(0)?.identity).toEqual({
      type: "document",
      sourceDocumentId: PLENARY_OPINION.documentId,
    });
  });

  test("the parked payload is the listing item verbatim and JSON-replayable", async () => {
    mockFetch({
      search: [{ type: "page", documents: [PLENARY_OPINION], numFound: 1 }],
    });

    const { items } = await reconciliation.listSlicePage({
      slice: "2020-03",
      page: 0,
    });
    const payload: unknown = items.at(0)?.payload;
    // The loop parks this verbatim in JSONB and replays it days later.
    const serialized = JSON.stringify(payload);
    const parked: unknown = JSON.parse(serialized);

    expect(payload).toEqual(PLENARY_OPINION);
    expect(parked).toEqual(PLENARY_OPINION);
  });

  test("a month the publisher lists nothing for is an empty slice", async () => {
    mockFetch({ search: [{ type: "page", documents: [], numFound: 0 }] });

    expect(
      await reconciliation.listSlicePage({ slice: "1993-01", page: 0 }),
    ).toEqual({
      items: [],
      totalPages: 0,
      publisherCount: 0,
    });
  });

  test("a server error throws instead of reading as an empty slice", async () => {
    const stub = mockFetch({
      search: [{ type: "status", status: 500 }],
    });

    const rejection = await rejectionOf(
      reconciliation.listSlicePage({ slice: "2026-06", page: 0 }),
    );

    expect(rejection).toMatchObject({
      _tag: "AdapterFetchError",
      message: "SK ÚS search failed: 500",
      stopKind: "source_unreachable",
    });
    // Retried once, then surfaced: a slice recorded empty during an outage
    // would settle and never be walked again.
    expect(stub.calls()).toBe(2);
  });

  // ── A record the DMS will not serialise ──────────────────
  //
  // 2025-04 states 278 decisions, and every window containing result index
  // 194 answers 204 with an empty body: start=193&pageSize=1 answers 200,
  // start=194&pageSize=1 answers 204, start=195&pageSize=1 answers 200.

  /** Result index the stubbed DMS refuses, exactly as 2025-04's does. */
  const UNSERVED_INDEX = 194;
  const POISONED_NUM_FOUND = 278;

  /**
   * What one refused page may cost: two requests per halving of the adapter's
   * 100-record listing page, the refused request that started it, and the one
   * that confirms the isolated record is refused rather than unlucky.
   */
  const SPLIT_REQUEST_BOUND = 2 * Math.ceil(Math.log2(100)) + 1 + 1;

  // The split budget permits 28 child requests and at most 15 singleton
  // confirmations, plus the initial request, even when every record refuses.
  const OUTAGE_REQUEST_BOUND = 44;

  /** A DMS document for result index `index`, keyed the way the real ones are. */
  const documentAt = (index: number) => ({
    ...PLENARY_OPINION,
    documentId: `7964d54e-6708-48e9-92cc-5cc4${String(index).padStart(8, "0")}`,
    mkRSAPNumberOfFile: `III. ÚS ${index}/2025`,
    mkDateOfDecision: "04/15/2025 00:00:00",
  });

  /** The DMS as 2025-04's is: 204 for any window covering `UNSERVED_INDEX`. */
  const poisonedDms = ({
    pageSize,
    start,
  }: Pick<SearchBody, "start" | "pageSize">): SearchStub => {
    if (start <= UNSERVED_INDEX && UNSERVED_INDEX < start + pageSize) {
      return { type: "status", status: 204 };
    }
    const end = Math.min(start + pageSize, POISONED_NUM_FOUND);
    return {
      type: "page",
      documents: Array.from({ length: Math.max(0, end - start) }, (_, offset) =>
        documentAt(start + offset),
      ),
      numFound: POISONED_NUM_FOUND,
    };
  };

  test("an empty 204 throws rather than settling the slice", async () => {
    const stub = mockFetch({ search: [{ type: "status", status: 204 }] });

    const rejection = await rejectionOf(
      reconciliation.listSlicePage({ slice: "2026-06", page: 0 }),
    );

    expect(rejection instanceof Error ? rejection.message : "").toContain(
      "no body",
    );
    expect(stub.calls()).toBeGreaterThan(1);
    expect(stub.calls()).toBeLessThanOrEqual(OUTAGE_REQUEST_BOUND);
  }, 30_000);

  test("a record the DMS refuses is isolated, not allowed to refuse its page", async () => {
    // Without a split this page answers 204 whole and the month is held.
    expect(poisonedDms({ start: 100, pageSize: 100 })).toEqual({
      type: "status",
      status: 204,
    });

    const stub = mockFetch({ search: [], searchFor: poisonedDms });

    const page = await reconciliation.listSlicePage({
      slice: "2025-04",
      page: 1,
    });

    // The page is whole: 99 keyed records plus the one that cannot be keyed,
    // which the engine counts as unidentifiable and leaves out of both
    // `reported` and `collected`.
    expect(page.items).toHaveLength(100);
    expect(page.totalPages).toBe(3);
    const unkeyableAt = page.items.findIndex(
      ({ identity }) => listingIdentityKey(identity) === null,
    );
    // In place, not appended: the walk must not reorder what the publisher
    // lists, or a replay would key the wrong payloads.
    expect(unkeyableAt).toBe(UNSERVED_INDEX - 100);
    expect(page.items.at(unkeyableAt)?.identity).toEqual({
      type: "unidentifiable",
    });
    expect(
      page.items.filter(
        ({ identity }) => listingIdentityKey(identity) === null,
      ),
    ).toHaveLength(1);
    expect(stub.calls()).toBe(SPLIT_REQUEST_BOUND);
  }, 30_000);

  test("a page of a poisoned month that carries no refused record costs one request", async () => {
    const stub = mockFetch({ search: [], searchFor: poisonedDms });

    const page = await reconciliation.listSlicePage({
      slice: "2025-04",
      page: 0,
    });

    expect(page.items).toHaveLength(100);
    expect(stub.calls()).toBe(1);
  });

  test("a one-record 204 that does not repeat lists the record it named", async () => {
    // An unidentifiable item is excluded from the slice rather than parked, so
    // nothing retries it: a 204 the endpoint answered once under load and not
    // again would drop a real decision out of `reported` for good.
    let singletonCalls = 0;
    const transientDms = (
      body: Pick<SearchBody, "start" | "pageSize">,
    ): SearchStub => {
      const isTheRecord = body.start === UNSERVED_INDEX && body.pageSize === 1;
      if (!isTheRecord) {
        return poisonedDms(body);
      }
      singletonCalls += 1;
      return singletonCalls === 1
        ? { type: "status", status: 204 }
        : {
            type: "page",
            documents: [documentAt(UNSERVED_INDEX)],
            numFound: POISONED_NUM_FOUND,
          };
    };

    const stub = mockFetch({ search: [], searchFor: transientDms });

    const page = await reconciliation.listSlicePage({
      slice: "2025-04",
      page: 1,
    });

    // The record is asked for twice and served the second time, so it is a
    // listed decision like any other and nothing is unidentifiable.
    expect(singletonCalls).toBe(2);
    expect(page.items).toHaveLength(100);
    expect(
      page.items.filter(
        ({ identity }) => listingIdentityKey(identity) === null,
      ),
    ).toHaveLength(0);
    expect(page.items.at(UNSERVED_INDEX - 100)?.identity).toEqual({
      type: "document",
      sourceDocumentId: documentAt(UNSERVED_INDEX).documentId,
    });
    expect(stub.calls()).toBe(SPLIT_REQUEST_BOUND);
  }, 30_000);

  test("halves that disagree on the month's size throw rather than bank a page", async () => {
    // Both halves size the same month, so two counts mean the page cannot be
    // sized; keeping either would write a `reported` the slice never reaches.
    const stub = mockFetch({
      search: [
        { type: "status", status: 204 },
        { type: "page", documents: [PLENARY_OPINION], numFound: 200 },
        { type: "page", documents: [CHAMBER_RESOLUTION], numFound: 201 },
      ],
    });

    const rejection = await rejectionOf(
      reconciliation.listSlicePage({ slice: "2025-04", page: 0 }),
    );

    expect(rejection).toBeInstanceOf(AdapterFetchError);
    expect(rejection instanceof Error ? rejection.message : "").toContain(
      "200 and 201",
    );
    expect(stub.calls()).toBe(3);
  }, 30_000);

  test("a payload without a count throws rather than reporting zero pages", async () => {
    mockFetch({
      search: [{ type: "body", json: JSON.stringify({ documents: [] }) }],
    });

    expect(
      await rejectionOf(
        reconciliation.listSlicePage({ slice: "2026-06", page: 0 }),
      ),
    ).toMatchObject({
      name: "PublisherPageError",
      message: "Publisher page rejected: invalid-shape",
      stopKind: "adapter_error",
    });
  });
});

describe("sk-us getTotalCount", () => {
  beforeAll(() => {
    setSystemTime(new Date("2026-09-25T09:30:00.000Z"));
  });

  afterAll(() => {
    setSystemTime();
  });

  afterEach(() => {
    testFetchState.restore();
  });

  test("reads the court's own count over the crawl's whole date span", async () => {
    const bodies: SearchBody[] = [];
    mockFetch({
      search: [
        { type: "page", documents: [PLENARY_OPINION], numFound: 53_605 },
      ],
      onSearch: (body) => {
        bodies.push(body);
      },
    });

    const count = await skUsAdapter.getTotalCount(AbortSignal.timeout(5000));

    expect(count).toEqual({
      type: "count",
      total: 53_605,
      basis: "publisher-stated",
    });
    expect(bodies).toHaveLength(1);
    const [body] = bodies;
    expect(body?.pageSize).toBe(1);
    expect(body?.docType).toBe("USSR_DECISION_MK");
    expect(body === undefined ? null : dateRangeOf(body)).toEqual({
      FROM: `${SK_US_FIRST_SLICE}-01`,
      TO: "2026-12-31",
    });
  });

  test("a 204 is a failed probe, not an empty court", async () => {
    mockFetch({ search: [{ type: "status", status: 204 }] });

    expect(
      await skUsAdapter.getTotalCount(AbortSignal.timeout(5000)),
    ).toMatchObject({
      type: "probe-failed",
      refusal: undefined,
      errorTag: "unreadable-payload",
    });
  });

  test("a zero count is not recorded as the court's size", async () => {
    mockFetch({ search: [{ type: "page", documents: [], numFound: 0 }] });

    expect(
      await skUsAdapter.getTotalCount(AbortSignal.timeout(5000)),
    ).toMatchObject({
      type: "probe-failed",
      refusal: undefined,
      errorTag: "unreadable-payload",
    });
  });

  test("a refused request is a failed probe rather than a throw", async () => {
    mockFetch({ search: [{ type: "status", status: 503 }] });

    const count = await skUsAdapter.getTotalCount(AbortSignal.timeout(5000));

    expect(count.type).toBe("probe-failed");
  });
});

describe("sk-us buildDecision", () => {
  afterEach(() => {
    testFetchState.restore();
  });

  test("builds the decision the crawl would have stored", async () => {
    mockFetch({ search: [] });

    const outcome = await reconciliation.buildDecision(PLENARY_OPINION);

    expect(outcome.type).toBe("built");
    if (outcome.type !== "built") {
      return;
    }
    expect(outcome.decision.caseNumber === "PL. ÚS 4/2020").toBe(true);
    expect(outcome.decision.language).toBe("sk");
    expect(outcome.decision.country).toBe("SVK");
    expect(outcome.decision.decisionDate).toBe("2020-03-12");
    expect(outcome.decision.documentUrl).toBe(
      "https://www.ustavnysud.sk/docDownload/7964d54e-6708-48e9-92cc-5cc400aab1e3",
    );
    expect(outcome.decision.sourceRawContentType).toBe(
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    expect(outcome.decision.isListingOnly).toBeUndefined();
    // The file the court serves is binary, so the envelope names it instead
    // of holding it; the bytes are handed over for the pipeline to store.
    expect(outcome.decision.sourceRawBytes).toBeUndefined();
    expect(outcome.decision.sourceRawObjects?.["document-file"]?.bytes).toEqual(
      PDF_BYTES,
    );
  });

  test("collection enrichment survives stored replay and never substitutes the collection document identity", async () => {
    mockFetch({ search: [] });
    const entry = {
      documentId: "11111111-2222-4333-8444-555555555555",
      docType: "USSR_ZNAU",
      mkRSAPNumberOfFile: PLENARY_OPINION.mkRSAPNumberOfFile,
      mkDateOfDecision: PLENARY_OPINION.mkDateOfDecision,
      mkTypeOfDecision: ["nález"],
      mkClauseTitle: "Preskúmanie zákonnosti",
      mkClauseText: "Rozhodnutie musí byť preskúmateľné.",
      mkLawReportsNumber: "4",
      mkYearOfLawReports: 2020,
    };
    const collectionJson = JSON.stringify({ documents: [entry], numFound: 1 });
    const built = await buildSkUsDecision(PLENARY_OPINION, {
      context: {
        collectionListing: async ({ caseNumber, decisionDate }) => {
          expect(caseNumber).toBe(PLENARY_OPINION.mkRSAPNumberOfFile);
          expect(decisionDate).toBe("2020-03-12");
          return await Promise.resolve(readPresent(collectionJson));
        },
        facets: async () =>
          await Promise.resolve(
            readPresent(
              JSON.stringify({ documents: [PLENARY_OPINION], numFound: 1 }),
            ),
          ),
        courtFile: async () => await Promise.resolve(readAbsent("http-404")),
        codelist: async () => await Promise.resolve(readAbsent("http-404")),
      },
    });
    if (built.type !== "built") {
      throw new Error(`expected a built decision, got ${built.type}`);
    }
    const { decision } = built;
    expect(decision.sourceDocumentId).toBe(PLENARY_OPINION.documentId);
    expect(
      Bun.deepEquals(decision.textFields.legalSentence, {
        type: "present",
        text: entry.mkClauseText,
      }),
    ).toBe(true);
    expect(
      decodeSourceRawEnvelope(decision.sourceRaw ?? "")?.["collection-listing"],
    ).toBe(collectionJson);
    const reparse = skUsAdapter.reparseStoredRaw;
    if (reparse === undefined) {
      throw new Error("sk-us must support stored replay");
    }
    testFetchState.set(
      asFetchMock(async () => panic("Replay must not request the publisher")),
    );
    const replayed = await reparse(storedReplayInput(decision));
    expect(replayed.type).toBe("parsed");
    if (replayed.type !== "parsed") {
      throw new Error("the captured collection must be reparsable");
    }
    expect(replayed.result.textFields).toEqual(decision.textFields);
    expect(replayed.result.metadata).toEqual(decision.metadata);
    expect(replayed.result).toEqual(decision);
    const again = await reparse(storedReplayInput(replayed.result));
    expect(again).toEqual(replayed);
  });

  test("every response the court served for the decision is in the envelope", async () => {
    const codelistBody = JSON.stringify({
      codelist: {
        mkJudgeReporter: ["Ivan Fiačan", "Another published judge"],
        mkDifferentViewJudges: ["Peter Straka"],
        newlyPublishedRoster: [],
      },
      publisherRevision: "retained",
    });
    mockFetch({ search: [], dissenters: ["Peter Straka"], codelistBody });

    const outcome = await reconciliation.buildDecision(PLENARY_OPINION);
    if (outcome.type !== "built") {
      throw new Error(`expected a built decision, got ${outcome.type}`);
    }
    const parts = decodeSourceRawEnvelope(outcome.decision.sourceRaw ?? "");

    // The listing row is what names the decision, and before the envelope it
    // was the one response a decision with a document kept none of.
    expect(Object.keys(parts ?? {}).toSorted()).toEqual([
      "codelists",
      "collection-listing",
      "document",
      "facets",
      "file",
      "listing",
    ]);
    expect(JSON.parse(parts?.["listing"] ?? "null")).toEqual(PLENARY_OPINION);
    expect(parts?.["document"]).toContain("rozh od ol");
    expect(parts?.["codelists"]).toBe(codelistBody);
    expect(
      await skUsAdapter.sourceFields.listSourceFields(parts ?? {}),
    ).toContain("newlyPublishedRoster");
  });

  test("a collection listing the service states nothing for stays visible beside the publisher inclusion flag", async () => {
    for (const [includeToZnaU, publicationStatus] of [
      [true, "selected"],
      [false, "not_included"],
    ] as const) {
      mockFetch({ search: [], collection: { type: "status", status: 404 } });
      const built = await buildSkUsDecision({
        ...PLENARY_OPINION,
        mkIncludeToZnaU: includeToZnaU,
      });
      if (built.type !== "built") {
        throw new Error(`expected a built decision, got ${built.type}`);
      }
      expect(
        Bun.deepEquals(built.decision.metadata["publishedInCollection"], {
          status: publicationStatus,
          reason: "unavailable",
        }),
      ).toBe(true);
      expect(
        decodeSourceRawEnvelope(built.decision.sourceRaw ?? "")?.[
          "collection-listing"
        ],
      ).toBeUndefined();
    }
  });

  test("the judges the source states structurally reach the row", async () => {
    mockFetch({ search: [], dissenters: ["Peter Straka"] });

    const outcome = await reconciliation.buildDecision(PLENARY_OPINION);
    if (outcome.type !== "built") {
      throw new Error(`expected a built decision, got ${outcome.type}`);
    }
    // The rapporteur is a field on the row; the dissenter is an index field
    // the row never carries and the facet query is the only statement of.
    expect(
      Bun.deepEquals(outcome.decision.judges, [
        { role: "rapporteur", nameAsPrinted: "Ivan Fiačan" },
        { role: "dissenting", nameAsPrinted: "Peter Straka" },
      ]),
    ).toBe(true);
  });

  test("a separate opinion's kind is the value the court sends, not its letters", async () => {
    mockFetch({ search: [] });

    const outcome = await reconciliation.buildDecision({
      ...PLENARY_OPINION,
      mkDifferentView: "Odlišné stanovisko iné",
    });
    if (outcome.type !== "built") {
      throw new Error(`expected a built decision, got ${outcome.type}`);
    }
    // The field is one value of a three-entry vocabulary. Read as a list it
    // deduplicates into the set of its own characters, which is what every
    // separate opinion ingested before this carried.
    expect(
      outcome.decision.metadata["dissentingOpinion"] ===
        "Odlišné stanovisko iné",
    ).toBe(true);
  });

  test("a petitioner kind reads the same whether the court sends one or several", async () => {
    mockFetch({ search: [] });

    const single = await reconciliation.buildDecision({
      ...PLENARY_OPINION,
      mkTypeOfProposer: "Fyzická osoba",
    });
    const several = await reconciliation.buildDecision({
      ...PLENARY_OPINION,
      mkTypeOfProposer: ["Iná", "Skupina poslancov NR SR"],
    });
    if (single.type !== "built" || several.type !== "built") {
      throw new Error("expected both decisions to build");
    }
    expect(
      Bun.deepEquals(single.decision.metadata["typeOfProposer"], [
        "Fyzická osoba",
      ]),
    ).toBe(true);
    expect(
      Bun.deepEquals(several.decision.metadata["typeOfProposer"], [
        "Iná",
        "Skupina poslancov NR SR",
      ]),
    ).toBe(true);
  });

  test("the docket file answers what the decision row leaves empty", async () => {
    mockFetch({ search: [] });

    const outcome = await reconciliation.buildDecision(PLENARY_OPINION);
    if (outcome.type !== "built") {
      throw new Error(`expected a built decision, got ${outcome.type}`);
    }
    // Neither is on a decision row: the date the petition reached the court
    // and the files it refers to are stated on the docket file alone.
    expect(outcome.decision.metadata["entryDate"] === "2020-06-30").toBe(true);
    expect(
      Bun.deepEquals(outcome.decision.metadata["references"], ["2196/2020"]),
    ).toBe(true);
  });

  /** The envelope part each per-decision surface is kept as. */
  const SURFACE_PART = {
    content: "document",
    facets: "facets",
    collection: "collection-listing",
    file: "file",
    codelist: "codelists",
  } as const satisfies Record<SupplementarySurface, string>;

  const PER_DECISION_SURFACES = SUPPLEMENTARY_SURFACES.filter(
    (surface) => surface !== "codelist",
  );

  test.each(
    PER_DECISION_SURFACES.flatMap((surface) =>
      FAILED_READS.map((answer) => [surface, answer] as const),
    ),
  )(
    "a %s read that fails is an unavailable unread item (%o)",
    async (surface, answer) => {
      mockFetch({ search: [], supplementary: { [surface]: answer } });
      const built = await buildSkUsDecision(PLENARY_OPINION);
      expect(built).toMatchObject({
        type: "unread",
        part: SURFACE_PART[surface],
        item: {
          listing: {
            sourceDocumentId: PLENARY_OPINION.documentId,
            isListingOnly: true,
          },
          outcome: { type: "unavailable" },
        },
      });
      // Nothing the failed read would have stated is on the row.
      const parts = Object.keys(
        decodeSourceRawEnvelope(
          built.type === "unread" ? (built.item.listing.sourceRaw ?? "") : "",
        ) ?? {},
      );
      expect(parts).not.toContain(SURFACE_PART[surface]);
      expect(parts).not.toContain("document-file");

      mockFetch({ search: [], supplementary: { [surface]: answer } });
      expect(await reconciliation.buildDecision(PLENARY_OPINION)).toEqual({
        type: "detail-unavailable",
      });
    },
  );

  test.each([401, 403, 451] as const)(
    "a refused text read (%d) is a refused unread item, scope document",
    async (status) => {
      mockFetch({
        search: [],
        supplementary: { content: { type: "status", status } },
      });
      expect(await buildSkUsDecision(PLENARY_OPINION)).toMatchObject({
        type: "unread",
        part: "document",
        item: {
          listing: { isListingOnly: true },
          outcome: {
            type: "refused",
            status,
            scope: "document",
            cause: { kind: "http-status", retryAfter: null },
          },
        },
      });
    },
  );

  const PART_SURFACES = ["facets", "collection", "file", "codelist"] as const;

  test.each(
    PART_SURFACES.flatMap((surface) =>
      ([401, 403] as const).map((status) => [surface, status] as const),
    ),
  )(
    "a refused %s read (%d) builds without the part and types the refusal",
    async (surface, status) => {
      mockFetch({
        search: [],
        supplementary: { [surface]: { type: "status", status } },
      });
      const built = await buildSkUsDecision(PLENARY_OPINION);
      expect(built.type).toBe("built");
      if (built.type !== "built") {
        return;
      }
      expect(storedRefusal(built.decision)).toEqual({
        type: "refused",
        status,
        scope: "part",
        cause: { kind: "http-status", retryAfter: null },
      });
      const { refusal, ...served } =
        decodeSourceRawEnvelope(built.decision.sourceRaw ?? "") ?? {};
      expect(Object.keys(served)).not.toContain(SURFACE_PART[surface]);
      expect(JSON.parse(refusal ?? "null")).toEqual(
        storedRefusal(built.decision),
      );
      // The row holds its document, so only the recheck rule reads it again.
      expect(built.decision.isListingOnly).not.toBe(true);
      expect(readAgainByReconciliation(built.decision)).toBe(true);

      // The same part stated absent stores the same responses without the
      // refusal, so the stored bytes, and with them the fingerprint, differ.
      mockFetch({
        search: [],
        supplementary: { [surface]: { type: "status", status: 404 } },
      });
      const absent = await buildSkUsDecision(PLENARY_OPINION);
      if (absent.type !== "built") {
        throw new Error(`expected a built decision, got ${absent.type}`);
      }
      expect(absent.decision.metadata[READ_OUTCOME_METADATA_KEY]).toBe(
        undefined,
      );
      expect(decodeSourceRawEnvelope(absent.decision.sourceRaw ?? "")).toEqual(
        served,
      );
      expect(absent.decision.sourceRaw).not.toBe(built.decision.sourceRaw);
      expect(absent.decision.rawHash).not.toBe(built.decision.rawHash);
      for (const { decision } of [built, absent]) {
        expect(decision.rawHash).toBe(
          sourceFingerprint({
            sourceRaw: decision.sourceRaw ?? "",
            sourceRawObjects: decision.sourceRawObjects,
          }),
        );
      }
      expect(readAgainByReconciliation(absent.decision)).toBe(false);
    },
  );

  test("a served decision carries no read-outcome marker", async () => {
    mockFetch({ search: [] });
    const built = await buildSkUsDecision(PLENARY_OPINION);
    if (built.type !== "built") {
      throw new Error(`expected a built decision, got ${built.type}`);
    }
    expect(
      Object.hasOwn(built.decision.metadata, READ_OUTCOME_METADATA_KEY),
    ).toBe(false);
    expect(readAgainByReconciliation(built.decision)).toBe(false);
  });

  test.each(["content", "facets", "file", "codelist"] as const)(
    "a %s read answering 429 ends the cycle as the publisher's typed refusal after one request",
    async (surface) => {
      let requests = 0;
      mockFetch({
        search: [],
        supplementary: { [surface]: { type: "status", status: 429 } },
      });
      const served = globalThis.fetch;
      testFetchState.set(
        asFetchMock(
          async (input: string | URL | Request, init?: RequestInit) => {
            requests += 1;
            return await served(input, init);
          },
        ),
      );
      const rejection = await rejectionOf(buildSkUsDecision(PLENARY_OPINION));
      expect(rejection).toBeInstanceOf(AdapterFetchError);
      expect(
        rejection instanceof AdapterFetchError
          ? { stopKind: rejection.stopKind, httpStatus: rejection.httpStatus }
          : null,
      ).toEqual({
        stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
        httpStatus: 429,
      });
      // No read after the refusal: the codelist is read first, then the text.
      expect(requests).toBeLessThanOrEqual(
        { codelist: 1, content: 2, facets: 3, file: 5 }[surface],
      );
    },
  );

  test.each(FAILED_READS)(
    "a codelist read that fails is an unavailable unread item (%o)",
    async (answer) => {
      mockFetch({ search: [], supplementary: { codelist: answer } });
      expect(await buildSkUsDecision(PLENARY_OPINION)).toMatchObject({
        type: "unread",
        part: "codelist",
        item: {
          listing: { isListingOnly: true },
          outcome: { type: "unavailable" },
        },
      });

      mockFetch({ search: [], supplementary: { codelist: answer } });
      expect(await reconciliation.buildDecision(PLENARY_OPINION)).toEqual({
        type: "detail-unavailable",
      });
    },
  );

  test.each(SUPPLEMENTARY_SURFACES)(
    "a %s surface that states it holds nothing builds without its part",
    async (surface) => {
      mockFetch({
        search: [],
        supplementary: { [surface]: { type: "status", status: 404 } },
      });

      const outcome = await reconciliation.buildDecision(PLENARY_OPINION);
      if (outcome.type !== "built") {
        throw new Error(`expected a built decision, got ${outcome.type}`);
      }
      const parts = Object.keys(
        decodeSourceRawEnvelope(outcome.decision.sourceRaw ?? "") ?? {},
      );
      expect(parts).not.toContain(SURFACE_PART[surface]);
      expect(parts.toSorted()).toEqual(
        [
          ...Object.values(SURFACE_PART).filter(
            (part) => part !== SURFACE_PART[surface],
          ),
          "listing",
        ].toSorted(),
      );
    },
  );

  test("the identity the walk keys is the identity the build stores", async () => {
    mockFetch({ search: [] });

    const outcome = await reconciliation.buildDecision(PLENARY_OPINION);
    expect(outcome.type).toBe("built");
    if (outcome.type !== "built") {
      return;
    }
    // Silent drift here is the whole failure mode: a walk that keys an item
    // one way and a build that stores it another leaves the slice permanently
    // short and re-fetches the same document forever.
    expect(
      listingIdentityKey({
        type: "document",
        sourceDocumentId: outcome.decision.sourceDocumentId ?? "",
      }),
    ).toBe(listingIdentityKey(skUsListingIdentity(PLENARY_OPINION)));
  });

  test("the built decision carries the URL its docket-keyed row was stored under", async () => {
    mockFetch({ search: [] });

    const outcome = await reconciliation.buildDecision(PLENARY_OPINION);
    expect(outcome.type).toBe("built");
    if (outcome.type !== "built") {
      return;
    }
    // The hint the pipeline re-keys an existing null-id row by: it must be the
    // URL that row carries, which is the one this build stores as `sourceUrl`.
    expect(outcome.decision.legacySourceUrls).toEqual([
      outcome.decision.sourceUrl ?? "",
    ]);
    expect(outcome.decision.sourceUrl).toBe(
      `https://www.ustavnysud.sk/docDownload/${PLENARY_OPINION.documentId}`,
    );
  });

  test("a document the court does not serve is never written", async () => {
    mockFetch({ search: [], download: { type: "status", status: 404 } });

    expect(await reconciliation.buildDecision(CHAMBER_RESOLUTION)).toEqual({
      type: "detail-unavailable",
    });
  });

  test("the marker the crawl stores is what makes heldness require detail", async () => {
    mockFetch({ search: [], download: { type: "status", status: 404 } });

    // Two halves of one decision, asserted together because either alone is
    // silently wrong. The crawl keeps the row the reconciliation refuses and
    // marks it `isListingOnly`; the capability declares that such a row is not
    // held. Drop the marker and the declaration filters nothing; drop the
    // declaration and the marked row reads as held, the slice reads reconciled,
    // and the court is never asked for that document again.
    expect(await buildSkUsDecision(CHAMBER_RESOLUTION)).toMatchObject({
      type: "detail-unavailable",
      decision: { isListingOnly: true },
    });
    expect(reconciliation.heldRequiresDetail).toBe(true);
  });

  test("a 200 that is not a PDF is no document either", async () => {
    mockFetch({ search: [], download: { type: "not-a-pdf" } });

    // The portal answers a missing document with an error page under a 200.
    // Kept apart from a PDF this parser cannot read: those bytes are the
    // decision and are stored for re-parsing, an error page never is.
    expect(await reconciliation.buildDecision(CHAMBER_RESOLUTION)).toEqual({
      type: "detail-unavailable",
    });
  });

  test("an empty content string retains the PDF as the document", async () => {
    const fetches = mockFetch({ search: [], contentBody: '{"content":""}' });
    const outcome = await reconciliation.buildDecision(CHAMBER_RESOLUTION);
    expect(outcome).toMatchObject({
      type: "built",
      decision: {
        sourceDocumentId: CHAMBER_RESOLUTION.documentId,
        sourceRawObjects: {
          "document-file": { bytes: PDF_BYTES, contentType: "application/pdf" },
        },
      },
    });
    expect(fetches.downloads()).toBe(1);
  });

  test("the default identity listing read preserves a header-only refusal", async () => {
    let requests = 0;
    testFetchState.set(
      asFetchMock(async () => {
        requests++;
        return new Response('{"numFound":0,"documents":[]}', {
          headers: { ...JSON_HEADERS, "cf-mitigated": "challenge" },
        });
      }),
    );
    const outcome = await fetchSkUsListing({
      documentId: CHAMBER_RESOLUTION.documentId,
      caseNumber: CHAMBER_RESOLUTION.mkRSAPNumberOfFile,
    });
    expect(outcome).toMatchObject({
      type: "retry_later",
      error: { stopKind: "publisher_refusal" },
    });
    expect(requests).toBe(1);
  });

  test("a payload that no longer states an identity is unkeyable", async () => {
    mockFetch({ search: [] });

    expect(await reconciliation.buildDecision({})).toEqual({
      type: "unkeyable",
    });
    expect(
      await reconciliation.buildDecision({
        ...PLENARY_OPINION,
        mkRSAPNumberOfFile: "",
      }),
    ).toEqual({ type: "unkeyable" });
    // A document id whose type the DMS changed under us is no usable id: the
    // row is kept under its audit identity, as the crawl keeps it.
    expect(
      await reconciliation.buildDecision({ ...PLENARY_OPINION, documentId: 7 }),
    ).toMatchObject({
      type: "built",
      decision: {
        sourceDocumentId: listingIdentityKey(
          quarantineIdentityOf(PLENARY_OPINION),
        )?.replace(/^document:/u, ""),
        isListingOnly: true,
      },
    });
  });

  test("replays a payload that round-tripped through storage", async () => {
    mockFetch({
      search: [{ type: "page", documents: [PLENARY_OPINION], numFound: 1 }],
    });
    const { items } = await reconciliation.listSlicePage({
      slice: "2020-03",
      page: 0,
    });
    const serialized = JSON.stringify(items.at(0)?.payload ?? null);
    const parked: unknown = JSON.parse(serialized);

    const outcome = await reconciliation.buildDecision(parked);

    expect(outcome.type).toBe("built");
  });
});

describe("sk-us crawl and reconciliation dispose of a missing document differently", () => {
  const originalSleep = Bun.sleep;

  beforeEach(() => {
    Bun.sleep = () => Promise.resolve();
  });

  afterEach(() => {
    testFetchState.restore();
    Bun.sleep = originalSleep;
  });

  test("the crawl keeps the listing-only row the reconciliation refuses", async () => {
    mockFetch({ search: [], download: { type: "status", status: 404 } });

    const built = await buildSkUsDecision(CHAMBER_RESOLUTION);

    expect(built.type).toBe("detail-unavailable");
    if (built.type !== "detail-unavailable") {
      return;
    }
    // The crawl's cursor moves past this document either way, so it stores
    // what the listing proves — flagged, so a later refresh cannot overwrite
    // detail a successful fetch recovered.
    expect(built.decision.caseNumber === "I. ÚS 132/93").toBe(true);
    expect(
      built.decision.decisionType === CHAMBER_RESOLUTION.mkFormOfDecision,
    ).toBe(true);
    expect(
      built.decision.metadata["decisionType"] ===
        CHAMBER_RESOLUTION.mkFormOfDecision,
    ).toBe(true);
    expect(built.decision.metadata["decisionTypeKey"] === "uznesenie").toBe(
      true,
    );
    expect(built.decision.isListingOnly).toBe(true);
    expect(built.decision.sourceRawContentType).toBe(
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
  });

  test("a document whose text read fails is reported as an unread item beside the page's other decisions", async () => {
    mockFetch({
      search: [
        {
          type: "page",
          documents: [PLENARY_OPINION, CHAMBER_RESOLUTION],
          numFound: 2,
        },
      ],
    });
    const served = globalThis.fetch;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (
          url.pathname === CONTENT_PATH &&
          typeof init?.body === "string" &&
          init.body.includes(CHAMBER_RESOLUTION.documentId)
        ) {
          return new Response("", { status: 500 });
        }
        return await served(input, init);
      }),
    );

    const page = (await skUsAdapter.fetchPage("2021:0", {})).unwrap();

    expect(
      page.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
    ).toEqual([PLENARY_OPINION.documentId]);
    expect(
      page.unreadItems?.map(({ listing, outcome }) => ({
        sourceDocumentId: listing.sourceDocumentId,
        isListingOnly: listing.isListingOnly,
        outcome,
      })),
    ).toEqual([
      {
        sourceDocumentId: CHAMBER_RESOLUTION.documentId,
        isListingOnly: true,
        outcome: {
          type: "unavailable",
          cause: { kind: "status", status: 500 },
        },
      },
    ]);
  });

  test.each([
    ["500", { type: "status", status: 500 }],
    ["204", { type: "status", status: 204 }],
    [
      "timeout",
      {
        type: "fails",
        error: new DOMException("The operation timed out.", "TimeoutError"),
      },
    ],
  ] as const)(
    "a document file read answering %s is an unavailable unread item that keeps every other response",
    async (_label, download) => {
      mockFetch({
        search: [{ type: "page", documents: [PLENARY_OPINION], numFound: 1 }],
        download,
      });

      const page = (await skUsAdapter.fetchPage("2021:0", {})).unwrap();

      expect(page.decisions).toEqual([]);
      const unread = page.unreadItems?.at(0);
      expect(unread?.outcome.type).toBe("unavailable");
      expect(unread?.listing).toMatchObject({
        sourceDocumentId: PLENARY_OPINION.documentId,
        isListingOnly: true,
      });
      // Listing-only: the pipeline keeps a stored row's detail over it,
      // and a never-stored row keeps every response that was read.
      expect(
        Object.keys(
          decodeSourceRawEnvelope(unread?.listing.sourceRaw ?? "") ?? {},
        ),
      ).toContain("document");
      expect(unread?.listing.sourceRawObjects).toBeUndefined();
    },
  );

  test.each([401, 403] as const)(
    "a refused document file (%d) is a refused unread item, scope document",
    async (status) => {
      mockFetch({
        search: [{ type: "page", documents: [PLENARY_OPINION], numFound: 1 }],
        download: { type: "status", status },
      });

      const page = (await skUsAdapter.fetchPage("2021:0", {})).unwrap();

      expect(page.decisions).toEqual([]);
      expect(page.unreadItems?.map(({ outcome }) => outcome)).toEqual([
        {
          type: "refused",
          status,
          scope: "document",
          cause: { kind: "http-status", retryAfter: null },
        },
      ]);
    },
  );

  test("a document file answering 429 fails the page as the publisher's typed refusal", async () => {
    mockFetch({
      search: [{ type: "page", documents: [PLENARY_OPINION], numFound: 1 }],
      download: { type: "status", status: 429 },
    });

    const page = await skUsAdapter.fetchPage("2021:0", {});

    expect(page.isErr()).toBe(true);
    if (page.isOk()) {
      return;
    }
    expect(page.error.httpStatus).toBe(429);
    expect(page.error.stopKind).toBe(INGESTION_STOP_KIND.PUBLISHER_REFUSAL);
  });

  test("a document file served with an empty body is unavailable, not a document the court withholds", async () => {
    mockFetch({ search: [], download: { type: "status", status: 200 } });

    expect(await buildSkUsDecision(CHAMBER_RESOLUTION)).toMatchObject({
      type: "unread",
      part: "document-file",
      item: {
        outcome: { type: "unavailable", cause: { kind: "empty-body" } },
      },
    });
  });

  test("a document file whose body resets after the headers keeps its listed identity as an unread item", async () => {
    mockFetch({
      search: [{ type: "page", documents: [PLENARY_OPINION], numFound: 1 }],
      download: { type: "body-resets" },
    });

    const page = (await skUsAdapter.fetchPage("2021:0", {})).unwrap();

    expect(page.decisions).toEqual([]);
    expect(
      page.unreadItems?.map(({ listing, outcome }) => ({
        sourceDocumentId: listing.sourceDocumentId,
        outcome:
          outcome.type === "unavailable" ? outcome.cause.kind : outcome.type,
      })),
    ).toEqual([
      { sourceDocumentId: PLENARY_OPINION.documentId, outcome: "thrown" },
    ]);
  });

  test.each([
    ["404", { type: "status", status: 404 }],
    ["a 200 that is not a PDF", { type: "not-a-pdf" }],
  ] as const)(
    "a document file the court states it does not serve (%s) keeps a listing-only row",
    async (_label, download) => {
      mockFetch({
        search: [{ type: "page", documents: [PLENARY_OPINION], numFound: 1 }],
        download,
      });

      const page = (await skUsAdapter.fetchPage("2021:0", {})).unwrap();

      expect(
        page.decisions.map(({ sourceDocumentId, isListingOnly }) => ({
          sourceDocumentId,
          isListingOnly,
        })),
      ).toEqual([
        { sourceDocumentId: PLENARY_OPINION.documentId, isListingOnly: true },
      ]);
    },
  );

  test("a codelist read that fails leaves the page's items unread, so the pipeline holds the page", async () => {
    mockFetch({
      search: [{ type: "page", documents: [PLENARY_OPINION], numFound: 1 }],
      supplementary: { codelist: { type: "status", status: 500 } },
    });

    const page = (await skUsAdapter.fetchPage("2021:0", {})).unwrap();

    expect(page.decisions).toEqual([]);
    expect(page.unreadItems?.map(({ outcome }) => outcome)).toEqual([
      { type: "unavailable", cause: { kind: "status", status: 500 } },
    ]);
  });

  test("stored replay without the PDF object or XHTML replays from the stored listing without a publisher request", async () => {
    mockFetch({ search: [] });
    const built = await buildSkUsDecision(CHAMBER_RESOLUTION);
    if (built.type !== "built") {
      throw new Error(`expected a built decision, got ${built.type}`);
    }
    const input = storedReplayInput(built.decision);
    const parts =
      decodeSourceRawEnvelope(built.decision.sourceRaw ?? "") ??
      panic("Missing fixture envelope");
    const { document: _document, ...withoutDocument } = parts;
    const refs = decodeSourceRawEnvelopeObjects(
      new TextDecoder().decode(input.raw),
    );
    testFetchState.set(
      asFetchMock(async () => panic("Replay must not request the publisher")),
    );
    for (const raw of [
      new TextEncoder().encode(built.decision.sourceRaw ?? ""),
      new TextEncoder().encode(encodeSourceRawEnvelope(withoutDocument, refs)),
    ]) {
      const outcome = await skUsAdapter.reparseStoredRaw?.({ ...input, raw });
      expect(outcome).toMatchObject({
        type: "parsed",
        result: { caseNumber: built.decision.caseNumber },
      });
    }
    const missingBody = await skUsAdapter.reparseStoredRaw?.({
      ...input,
      readObject: async () => Result.ok(null),
    });
    expect(missingBody).toMatchObject({
      type: "parsed",
      result: {
        caseNumber: built.decision.caseNumber,
        isListingOnly: true,
      },
    });
  });

  test("stored-raw replay keeps the stated type and derives the same comparison key", async () => {
    mockFetch({ search: [] });
    const built = await buildSkUsDecision(CHAMBER_RESOLUTION);
    if (built.type !== "built") {
      throw new Error(`expected a built decision, got ${built.type}`);
    }
    testFetchState.set(
      asFetchMock(async () => panic("Replay must not request the publisher")),
    );
    const outcome = await skUsAdapter.reparseStoredRaw?.(
      storedReplayInput(built.decision),
    );
    expect(outcome).toMatchObject({
      type: "parsed",
      result: {
        decisionType: CHAMBER_RESOLUTION.mkFormOfDecision,
        metadata: {
          decisionType: CHAMBER_RESOLUTION.mkFormOfDecision,
          decisionTypeKey: "uznesenie",
        },
      },
    });
  });

  test("builds nothing for a document whose download fails and reports the download", async () => {
    mockFetch({
      search: [],
      download: { type: "fails", error: new TypeError("fetch failed") },
    });
    const logs = installRecordingLogger();
    try {
      const built = await buildSkUsDecision(CHAMBER_RESOLUTION);

      expect(built).toMatchObject({
        type: "unread",
        part: "document-file",
        item: { outcome: { type: "unavailable", cause: { kind: "thrown" } } },
      });
      expect(
        logs
          .at("WARN")
          .filter(
            (record) =>
              record.message === "case_law.ingestion.detail_fetch_failed",
          )
          .map((record) => record.attributes),
      ).toEqual([
        expect.objectContaining({
          adapterKey: "sk-us",
          documentId: CHAMBER_RESOLUTION.documentId,
          "error.type": "TypeError",
          "failure.grade": "transient",
        }),
      ]);
    } finally {
      logs.restore();
    }
  });

  test("a download cut short by the caller's abort ends the build", async () => {
    const controller = new AbortController();
    const abortError = new DOMException("Aborted", "AbortError");
    mockFetch({ search: [], download: { type: "fails", error: abortError } });
    const fetchDocument = globalThis.fetch;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("/docDownload/")) {
          controller.abort(abortError);
        }
        return await fetchDocument(input, init);
      }),
    );

    const outcome = await buildSkUsDecision(CHAMBER_RESOLUTION, {
      signal: controller.signal,
    })
      .then((built) => built.type)
      .catch((error: unknown) => `rejected: ${errorTag(error)}`);

    // Not a listing-only row: the build did not finish.
    expect(outcome).toStartWith("rejected");
  });
});

/**
 * The service answers every key on every row and sends `null` for an empty
 * one, and the three list-valued keys arrive as one value on some rows and
 * several on others. The crawl and the reconciliation build through the same
 * function, and both are driven here: the crawl drops an item it cannot build,
 * so only a count of what it kept shows a build that fails on every row.
 */
describe("sk-us rows as the court sends them", () => {
  const FIXTURES = new URL("__fixtures__/", import.meta.url);

  afterEach(() => {
    testFetchState.restore();
  });

  const recordedRows = async (): Promise<Record<string, unknown>[]> => {
    const page = await readGzipJson(new URL("sk-us-listing.json.gz", FIXTURES));
    const documents = isRecord(page) ? page["documents"] : undefined;
    if (!Array.isArray(documents)) {
      throw new TypeError("the recorded listing carries no documents");
    }
    return documents.filter(isRecord);
  };

  const LIST_FIELDS = [
    ["mkComplainedLegalRegulation", "challengedLegislation"],
    ["mkClarificationOfLegalRegulation", "clarificationOfLegalRegulation"],
    ["mkTypeOfProposer", "typeOfProposer"],
  ] as const;

  const withListFields = (value: unknown): Record<string, unknown> => ({
    ...PLENARY_OPINION,
    ...Object.fromEntries(LIST_FIELDS.map(([key]) => [key, value])),
  });

  test("plain source lists survive beside Unicode-normalized derived lists", async () => {
    mockFetch({ search: [] });
    const values = [
      " Ústavná sťažnosť ",
      normalizeUnicode("Ústavná sťažnosť", "NFD"),
      "",
      "Iné",
    ];
    const outcome = await reconciliation.buildDecision({
      ...withListFields(values),
      mkWordRegister: values,
    });
    expect(outcome.type).toBe("built");
    if (outcome.type !== "built") {
      throw new TypeError("the metadata fixture must build");
    }
    expect(
      Bun.deepEquals(
        outcome.decision.metadata["proceedingSubject"],
        values.map((value) => value.trim()),
      ),
    ).toBe(true);
    expect(
      Bun.deepEquals(
        outcome.decision.metadata["challengedLegislation"],
        values.map((value) => value.trim()),
      ),
    ).toBe(true);
    expect(outcome.decision.metadata["normalizedValues"]).toMatchObject({
      proceedingSubject: ["Ústavná sťažnosť", "Iné"],
      challengedLegislation: ["Ústavná sťažnosť", "Iné"],
    });
  });

  test("every recorded row builds on the reconciliation path", async () => {
    mockFetch({ search: [] });
    const rows = await recordedRows();
    // The recording states `null` for a rapporteur and for every list key on
    // some row, which is what the fixture has to carry to reach the fault.
    expect(rows.some((row) => row["mkJudgeReporter"] === null)).toBe(true);
    expect(rows.every((row) => row["mkTypeOfProposer"] === null)).toBe(true);

    const types: string[] = [];
    for (const row of rows) {
      types.push((await reconciliation.buildDecision(row)).type);
    }

    expect(types).toEqual(rows.map(() => "built"));
  });

  test("every recorded row builds on the crawl", async () => {
    const rows = await recordedRows();
    mockFetch({
      search: [{ type: "page", documents: rows, numFound: rows.length }],
    });

    const result = await skUsAdapter.fetchPage("2021:0", {});

    expect(result.unwrap().decisions).toHaveLength(rows.length);
  });

  test.each([
    ["absent", undefined, []],
    ["null", null, []],
    ["one value", "Fyzická osoba", ["Fyzická osoba"]],
    [
      "several values",
      ["Iná", "Skupina poslancov NR SR"],
      ["Iná", "Skupina poslancov NR SR"],
    ],
  ])("a list key sent %s reads as a list", async (_shape, value, expected) => {
    mockFetch({ search: [] });

    const built = await buildSkUsDecision(withListFields(value));
    const reconciled = await reconciliation.buildDecision(
      withListFields(value),
    );

    if (built.type !== "built" || reconciled.type !== "built") {
      throw new Error("expected both paths to build");
    }
    for (const [, stored] of LIST_FIELDS) {
      expect(Bun.deepEquals(built.decision.metadata[stored], expected)).toBe(
        true,
      );
      expect(
        Bun.deepEquals(reconciled.decision.metadata[stored], expected),
      ).toBe(true);
    }
  });

  // The reconciliation engine parks a failed item under `errorTag(error)`; a
  // shape the adapter cannot read must name the field, not a spread.
  test.each([
    ["an object", { value: "Fyzická osoba" }],
    ["a number", 7],
    ["a list holding a non-string", ["Iná", null]],
  ])(
    "a list key sent as %s is refused as that field",
    async (_shape, value) => {
      mockFetch({ search: [] });

      for (const [key] of LIST_FIELDS) {
        const row = { ...PLENARY_OPINION, [key]: value };
        for (const thrown of [
          await rejectionOf(buildSkUsDecision(row)),
          await rejectionOf(reconciliation.buildDecision(row)),
        ]) {
          expect(thrown).toBeInstanceOf(UnpersistableDecisionFieldError);
          expect(errorTag(thrown)).toBe("UnpersistableDecisionFieldError");
          expect(
            thrown instanceof UnpersistableDecisionFieldError
              ? thrown.field
              : undefined,
          ).toBe(UNPERSISTABLE_DECISION_FIELDS.VALUE_LIST);
        }
      }
    },
  );
});

/**
 * What the steady-state crawl costs the court once the current year is listed
 * to its end.
 *
 * The cursor used to park at the offset the tail started from, so every cycle
 * re-listed that tail and re-downloaded a PDF for each decision on it — work
 * that wrote nothing, forever. The arithmetic below is the whole change: a
 * cycle the court added nothing to spends one search request, and a cycle that
 * collects documents leaves the cursor past them.
 */
describe("the sk-us steady-state frontier", () => {
  beforeAll(() => {
    setSystemTime(new Date("2026-08-11T09:30:00.000Z"));
  });

  afterAll(() => {
    setSystemTime();
  });

  afterEach(() => {
    testFetchState.restore();
  });

  /** Where the crawl parked after listing the current year to its end. */
  const PARKED_OFFSET = 120;
  const PARKED_CURSOR = `2026:${PARKED_OFFSET}`;

  /** What the court states the year held when the cursor last moved. */
  const YEAR_NUM_FOUND = 123;

  /** Three decisions the court published since then. */
  const newDocument = (index: number) => ({
    ...PLENARY_OPINION,
    documentId: `7964d54e-6708-48e9-92cc-5cc40000000${index}`,
    mkRSAPNumberOfFile: `III. ÚS ${index + 1}/2026`,
    mkDateOfDecision: "08/10/2026 00:00:00",
  });
  const NEW_DOCUMENTS = [newDocument(0), newDocument(1), newDocument(2)];

  const fetchPageAt = async (cursor: string | null) => {
    const result = await skUsAdapter.fetchPage(cursor, {});
    if (result.isErr()) {
      throw result.error;
    }
    return result.unwrap();
  };

  test.each([
    { cursor: "2025:120", nextCursor: "2026:0", window: "window 2025+120" },
    {
      cursor: PARKED_CURSOR,
      nextCursor: `${PARKED_CURSOR}:refused`,
      window: `window 2026+${String(PARKED_OFFSET)}`,
    },
  ])(
    "a wholly refused crawl window checkpoints $cursor as $nextCursor",
    async ({ cursor, nextCursor, window }) => {
      const stub = mockFetch({ search: [{ type: "status", status: 204 }] });
      const page = await fetchPageAt(cursor);
      expect(stub.calls()).toBeLessThanOrEqual(30);
      expect(stub.downloads()).toBe(0);
      expect(page.decisions).toEqual([]);
      // The window's year owes every month a re-walk.
      const year = window.slice("window ".length, "window ".length + 4);
      expect(page.itemBuildFailures).toEqual([
        {
          kind: "read_failed",
          reference: window,
          httpStatus: null,
          rewalk: { fromSlice: `${year}-01`, toSlice: `${year}-12` },
        },
      ]);
      expect(page.nextCursor).toBe(nextCursor);
    },
  );

  test("a refused current frontier polls once and resumes its plain cursor when served", async () => {
    const refusedCursor = `${PARKED_CURSOR}:refused`;
    const refused = mockFetch({ search: [{ type: "status", status: 204 }] });
    const waiting = await fetchPageAt(refusedCursor);
    expect(refused.calls()).toBe(1);
    expect(refused.downloads()).toBe(0);
    expect(waiting.nextCursor).toBe(refusedCursor);
    expect(waiting.itemBuildFailures).toEqual([
      {
        kind: "read_failed",
        reference: `window 2026+${String(PARKED_OFFSET)}`,
        httpStatus: null,
        rewalk: { fromSlice: "2026-01", toSlice: "2026-12" },
      },
    ]);

    const served = mockFetch({
      search: [
        { type: "page", documents: NEW_DOCUMENTS, numFound: YEAR_NUM_FOUND },
      ],
    });
    const recovered = await fetchPageAt(waiting.nextCursor);
    expect(served.calls()).toBe(1);
    expect(served.downloads()).toBe(NEW_DOCUMENTS.length);
    expect(recovered.decisions).toHaveLength(NEW_DOCUMENTS.length);
    expect(recovered.nextCursor).toBe(`2026:${YEAR_NUM_FOUND}`);
  });

  test.each(
    [[0], [4], [9], [3, 4], [4, 5]].map((poisonIndices) => ({ poisonIndices })),
  )(
    "deterministic refusals at page indices %j are counted while every other record is collected",
    async ({ poisonIndices }) => {
      const documents = Array.from({ length: 10 }, (_, index) =>
        newDocument(index),
      );
      const poisonOffsets = poisonIndices.map((index) => PARKED_OFFSET + index);
      let confirmations = 0;
      const stub = mockFetch({
        search: [],
        searchFor: ({ start, pageSize }) => {
          if (
            poisonOffsets.some(
              (poisonOffset) =>
                start <= poisonOffset && poisonOffset < start + pageSize,
            )
          ) {
            if (pageSize === 1) {
              confirmations++;
            }
            return { type: "status", status: 204 };
          }
          return {
            type: "page",
            documents: documents.slice(
              start - PARKED_OFFSET,
              start - PARKED_OFFSET + pageSize,
            ),
            numFound: PARKED_OFFSET + documents.length,
          };
        },
      });

      const page = await fetchPageAt(PARKED_CURSOR);

      expect(confirmations).toBe(2 * poisonIndices.length);
      expect(
        page.decisions.map(({ caseNumber }) => String(caseNumber)),
      ).toEqual(
        documents
          .filter((_, index) => !poisonIndices.includes(index))
          .map(({ mkRSAPNumberOfFile }) => mkRSAPNumberOfFile),
      );
      expect(stub.downloads()).toBe(documents.length - poisonIndices.length);
      expect(stub.calls()).toBeLessThanOrEqual(
        poisonIndices.length * (2 * Math.ceil(Math.log2(10)) + 1) + 1,
      );
      expect(page.itemBuildFailures).toEqual(
        poisonOffsets.map((offset) => ({
          kind: "read_failed",
          reference: `record 2026+${String(offset)}`,
          httpStatus: null,
          rewalk: { fromSlice: "2026-01", toSlice: "2026-12" },
        })),
      );
      expect(page.nextCursor).toBe(`2026:${PARKED_OFFSET + documents.length}`);
    },
    30_000,
  );

  test("a cycle the court added nothing to costs one search and no downloads", async () => {
    const starts: number[] = [];
    const stub = mockFetch({
      search: [{ type: "page", documents: [], numFound: YEAR_NUM_FOUND }],
      onSearch: (body) => {
        starts.push(body.start);
      },
    });

    const page = await fetchPageAt(PARKED_CURSOR);

    expect(stub.calls()).toBe(1);
    expect(stub.downloads()).toBe(0);
    expect(starts).toEqual([PARKED_OFFSET]);
    expect(page.decisions).toHaveLength(0);
    expect(page.nextCursor).toBe(PARKED_CURSOR);
  });

  test("a cycle that collects three decisions costs one search and three downloads", async () => {
    const stub = mockFetch({
      search: [
        {
          type: "page",
          documents: NEW_DOCUMENTS,
          numFound: YEAR_NUM_FOUND + NEW_DOCUMENTS.length,
        },
      ],
    });

    const page = await fetchPageAt(PARKED_CURSOR);

    expect(stub.calls()).toBe(1);
    expect(stub.downloads()).toBe(NEW_DOCUMENTS.length);
    expect(page.decisions).toHaveLength(NEW_DOCUMENTS.length);
    // The cursor stops where the listing stopped, not where it started.
    expect(page.nextCursor).toBe(
      `2026:${PARKED_OFFSET + NEW_DOCUMENTS.length}`,
    );
    expect(page.nextCursor).not.toBe(PARKED_CURSOR);
  });

  test("the cycle after a collection stands still instead of re-downloading it", async () => {
    const stub = mockFetch({
      search: [],
      searchFor: ({ start }) => ({
        type: "page",
        documents: start === PARKED_OFFSET ? NEW_DOCUMENTS : [],
        numFound: YEAR_NUM_FOUND + NEW_DOCUMENTS.length,
      }),
    });

    const collecting = await fetchPageAt(PARKED_CURSOR);
    const quiet = await fetchPageAt(collecting.nextCursor);

    // The point of the frontier: those three PDFs are paid for once, and the
    // next cycle spends a single search request to learn there is nothing
    // behind them.
    expect(stub.calls()).toBe(2);
    expect(stub.downloads()).toBe(NEW_DOCUMENTS.length);
    expect(quiet.decisions).toHaveLength(0);
    expect(quiet.nextCursor).toBe(collecting.nextCursor);
  });
});

/**
 * What the court actually served, against what this adapter says it serves.
 *
 * The suites above drive the adapter with payloads shaped like the
 * publisher's. These read the publisher's own bytes: one recorded response
 * per surface the census declares stored. A key the service adds, a facet
 * it stops answering, a vocabulary it renames all reach this file as a
 * failure rather than as an inventory that quietly stops being total.
 */
describe("the responses this court served, as recorded", () => {
  const FIXTURES = new URL("__fixtures__/", import.meta.url);

  const readJsonGz = async (name: string): Promise<Record<string, unknown>> => {
    const payload = await readGzipJson(new URL(name, FIXTURES));
    if (!isRecord(payload)) {
      throw new TypeError(`${name} is not a JSON object`);
    }
    return payload;
  };

  test("every key the search row carries has a disposition", async () => {
    const page = await readJsonGz("sk-us-listing.json.gz");
    const documents = page["documents"];
    if (!Array.isArray(documents) || documents.length === 0) {
      throw new Error("the recorded listing carries no documents");
    }

    const { fields } = skUsAdapter.sourceFields;
    const undeclared = [
      ...new Set(
        documents.flatMap((document) =>
          isRecord(document) ? Object.keys(document) : [],
        ),
      ),
    ].filter((key) => fields[key] === undefined);

    expect(undeclared).toEqual([]);
  });

  test("the facet query answers exactly the index fields this adapter asks for", async () => {
    const facets = await readJsonGz("sk-us-facets.json.gz");
    const counts = facets["facetCount"];
    if (!isRecord(counts)) {
      throw new Error("the recorded facet response states no counts");
    }

    const { fields } = skUsAdapter.sourceFields;
    expect(
      Object.keys(counts).filter((key) => fields[key] === undefined),
    ).toEqual([]);
    // The separate-opinion judges are the reason this query exists: no
    // projection ever carries them, whatever `fieldsToReturn` asks for.
    expect(Object.keys(counts["mkDifferentViewJudges"] ?? {})).not.toEqual([]);
  });

  test("the docket file states the filing date no decision row carries", async () => {
    const file = await readJsonGz("sk-us-file.json.gz");
    const documents = file["documents"];
    if (!Array.isArray(documents)) {
      throw new TypeError("the recorded docket file carries no documents");
    }
    const header = documents.find(
      (document) =>
        isRecord(document) && document["docType"] === "USSR_COURTFILE",
    );

    expect(isRecord(header) ? header["mkEntryDate"] : undefined).toBeTruthy();
    // The publisher's own grouping of a docket: the header plus the
    // documents filed under it, which is stronger than grouping by docket.
    expect(documents.length).toBeGreaterThan(1);
  });

  test("the vocabularies still name the two judge rosters", async () => {
    const payload = await readJsonGz("sk-us-codelist.json.gz");
    const codelist = payload["codelist"];
    if (!isRecord(codelist)) {
      throw new TypeError("the recorded vocabularies state no codelist");
    }

    for (const name of ["mkJudgeReporter", "mkDifferentViewJudges"]) {
      const roster = codelist[name];
      expect(Array.isArray(roster) ? roster.length : 0).toBeGreaterThan(0);
    }
  });

  test("the document the service renders is the text, and the file is bytes", async () => {
    const content = await readJsonGz("sk-us-content.json.gz");
    const encoded = content["content"];
    if (typeof encoded !== "string") {
      throw new TypeError("the recorded document states no content");
    }
    const xhtml = Buffer.from(encoded, "base64").toString("utf-8");
    const file = Bun.gunzipSync(
      new Uint8Array(
        await Bun.file(
          fileURLToPath(new URL("sk-us-decision.pdf.gz", FIXTURES)),
        ).arrayBuffer(),
      ),
    );

    // Two renderings of one decision. The markup is what the parser reads;
    // the file is kept for what a later reader may want it for, and the
    // envelope names it by a digest over these exact bytes.
    expect(xhtml).toContain("PL. ÚS 11/2021");
    expect(new TextDecoder().decode(file.subarray(0, 5))).toBe("%PDF-");
  });
});

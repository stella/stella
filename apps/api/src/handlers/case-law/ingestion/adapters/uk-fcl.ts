// parser-output-unchanged: the adapter definition is imported from its own module; parsed output is unchanged.
// parser-output-unchanged: [uk-fcl] a failed source total keeps the refusal behind it; no decision it builds changes.
// parser-output-unchanged: Atom feed checks retain the existing entry projection and document parser.
// parser-output-unchanged: [uk-fcl] extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: pure helper and publisher-gate hook imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: Page publisher-request status affects ingestion freshness, not decision fields parsed from stored XML.
// parser-output-unchanged: imports ingestion bindings directly from their existing owner.
import { panic, Result } from "better-result";
import * as slimdom from "slimdom";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { GBR_EWHC_DIVISIONS } from "@stll/api-contract/decision-docket-grammar";
import {
  readPublisherTextPage,
  settleCheckedPublisherPage,
} from "@stll/case-law-adapters/publisher-page";
import type { PublisherPageEvidence } from "@stll/case-law-adapters/publisher-page";
import { publisherRequestIntervalMs } from "@stll/case-law-adapters/publisher-policy";
import {
  readPublisher,
  unreadPublisherError,
} from "@stll/case-law-adapters/publisher-read";
import { adapterCatch } from "@stll/case-law-adapters/utils";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import {
  excludedSourceSurface,
  PUBLISHER_REQUEST,
  SOURCE_TOTAL_PROBE_FAILURE,
  sourceTotalProbeFailed,
  sourceTotalRead,
  storedSourceSurface,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  SourceFieldDisposition,
  SourceRawParts,
  SourceSurfaceCensus,
  SourceSurfaceDisposition,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { restrictOutboundUrl } from "@stll/case-law-ingestion-core/restrict-outbound-url";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import { load } from "@stll/html";
import { readCappedBytes } from "@stll/skills/streaming";
import { Temporal } from "@stll/time";

import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";

import {
  buildUkFclDecision,
  readUkFclFeed,
  reparseUkFclStoredRaw,
} from "./uk-fcl-feed";

const ORIGIN = "https://caselaw.nationalarchives.gov.uk";
const KEY = ADAPTER_KEYS.UK_FCL;
const FIRST_YEAR = 2001;
const PER_PAGE = 50;
const MAX_EMPTY_SLICES = 16;
const MAX_BYTES = 16 * 1024 * 1024;
export const UK_FCL_COURTS = [
  ...new Set([
    "uksc",
    "ewca/civ",
    "ewca/crim",
    ...GBR_EWHC_DIVISIONS.map(
      (division) =>
        `ewhc/${division === "Costs" ? "scco" : division.toLowerCase()}`,
    ),
  ]),
];
const fail = (message: string) =>
  new AdapterFetchError({ message, adapterKey: KEY, cursor: null });
const xml = (raw: string) => load(raw, { xml: true });
const instant = (value: string) =>
  Result.try({
    try: () => Temporal.Instant.from(value).epochMilliseconds,
    catch: () => fail("Invalid publisher timestamp"),
  });
const requestBody = async (url: string, signal?: AbortSignal) =>
  Result.gen(async function* () {
    const target = restrictOutboundUrl({
      rawUrl: url,
      hostPolicy: { type: "exact-origin", origins: [ORIGIN] },
    });
    if (target === null) {
      return Result.err(fail("Invalid publisher URL"));
    }
    const outcome = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          readPublisher(target, {
            adapterKey: KEY,
            fetchStage:
              target.pathname === "/atom.xml" ? "listing" : "document",
            refusalScope:
              target.pathname === "/atom.xml" ? "source" : "document",
            retryPolicy: "publisher-backoff",
            redirect: "error",
            headers: { "User-Agent": INGESTION_USER_AGENT },
            signal,
            timeoutMs: 30_000,
          }),
        catch: adapterCatch(KEY, null),
      }),
    );
    switch (outcome.type) {
      case "present":
        break;
      case "absent":
      case "refused":
      case "unavailable":
        return Result.err(
          unreadPublisherError({
            outcome,
            adapterKey: KEY,
            cursor: null,
            message: "Publisher response could not be read",
          }),
        );
      default:
        outcome satisfies never;
        return panic("Unexpected publisher read outcome");
    }
    const response = outcome.value;
    const body = response.body;
    const bytes =
      body === null
        ? null
        : yield* Result.await(
            Result.tryPromise({
              try: async () => readCappedBytes(body, MAX_BYTES),
              catch: adapterCatch(KEY, null),
            }),
          );
    return Result.ok({
      body: bytes === null ? "" : new TextDecoder().decode(bytes),
      headers: response.headers,
      httpStatus: response.status,
    });
  });
const request = async (url: string, signal?: AbortSignal) => {
  const received = await requestBody(url, signal);
  if (received.isErr()) {
    return received;
  }
  const context = { adapterKey: KEY, cursor: null };
  return await settleCheckedPublisherPage(
    readPublisherTextPage({
      ...context,
      ...received.value,
      refusalScope: "document",
      inspect: (body) =>
        /<(?:[\w.-]+:)?akomaNtoso\b/u.test(body)
          ? Result.ok(body)
          : Result.err({ type: "expected-content-missing" }),
      isEmpty: () => false,
    }),
    context,
    signal,
  );
};

const requestAtom = async <TValue>(
  url: string,
  signal: AbortSignal | undefined,
  inspect: (body: string) => Result<TValue, PublisherPageEvidence>,
  isEmpty: (value: TValue) => boolean,
): Promise<Result<TValue, AdapterFetchError>> => {
  const received = await requestBody(url, signal);
  if (received.isErr()) {
    return Result.err(received.error);
  }
  const context = {
    adapterKey: KEY,
    cursor: null,
    refusalScope: "source",
  } as const;
  const checked = readPublisherTextPage<TValue>({
    ...context,
    ...received.value,
    inspect,
    isEmpty,
  });
  return await settleCheckedPublisherPage(checked, context);
};

const atomEvidence = (
  body: string,
  message: string,
): PublisherPageEvidence => ({
  type: /<(?:[\w.-]+:)?feed(?:\s|>)/u.test(body)
    ? "expected-content-invalid"
    : "expected-content-missing",
  message,
});

const requestFeed = async (url: string, signal?: AbortSignal) =>
  requestAtom(
    url,
    signal,
    (feed) => {
      const listed = readUkFclFeed(feed, PER_PAGE);
      return listed.isErr()
        ? Result.err({
            ...atomEvidence(feed, listed.error.message),
            cause: listed.error,
          })
        : Result.ok({ ...listed.value, feed });
    },
    (listed) => listed.entries.length === 0,
  );

type FeedUrlOptions = { year?: number; court?: string; page?: number };
const feedUrl = ({ year, court, page = 1 }: FeedUrlOptions = {}) => {
  const url = new URL("/atom.xml", ORIGIN);
  url.search = new URLSearchParams({
    order: year === undefined ? "-transformation" : "date",
    per_page: String(PER_PAGE),
    page: String(page),
    ...(court === undefined ? {} : { court }),
    ...(year === undefined
      ? {}
      : {
          from_date_0: "1",
          from_date_1: "1",
          from_date_2: String(year),
          to_date_0: "31",
          to_date_1: "12",
          to_date_2: String(year),
        }),
  }).toString();
  if (court === undefined) {
    for (const slug of UK_FCL_COURTS) {
      url.searchParams.append("court", slug);
    }
  }
  return url.toString();
};

const courtFilter = (index: number) => {
  const court = UK_FCL_COURTS.at(index);
  return court === undefined ? {} : { court };
};

const payloadSchema = v.strictObject({
  feed: v.string(),
  sourceDocumentId: v.string(),
});
type UkFclPayload = v.InferOutput<typeof payloadSchema>;
export const fetchUkFclDecision = async (
  payload: UkFclPayload,
  signal?: AbortSignal,
) =>
  Result.gen(async function* () {
    const listed = yield* readUkFclFeed(payload.feed, PER_PAGE);
    if (
      !listed.entries.some(
        ({ sourceDocumentId }) => sourceDocumentId === payload.sourceDocumentId,
      )
    ) {
      return Result.err(fail("Document identity absent from feed"));
    }
    return buildUkFclDecision({
      ...payload,
      document: yield* Result.await(
        request(`${ORIGIN}/${payload.sourceDocumentId}/data.xml`, signal),
      ),
    });
  });

const sweepSchema = v.strictObject({
  type: v.literal("sweep"),
  boundary: v.string(),
  year: v.pipe(v.number(), v.integer(), v.minValue(FIRST_YEAR)),
  court: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(UK_FCL_COURTS.length - 1),
  ),
  url: v.string(),
});
const tipSchema = v.strictObject({
  type: v.literal("tip"),
  frontier: v.string(),
  pending: v.string(),
  url: v.string(),
});
const cursorSchema = v.variant("type", [sweepSchema, tipSchema]);
type CrawlCursor = v.InferOutput<typeof cursorSchema>;
const tip = (frontier: string) =>
  ({ type: "tip", frontier, pending: frontier, url: feedUrl() }) as const;
const currentYear = () => Temporal.Now.plainDateISO("UTC").year;
const fetchPage = async (cursor: string | null, signal?: AbortSignal) =>
  Result.gen(async function* () {
    let state: CrawlCursor;
    if (cursor === null) {
      const head = yield* Result.await(requestFeed(feedUrl(), signal));
      let boundary = "1970-01-01T00:00:00Z";
      for (const entry of head.entries) {
        if ((yield* instant(entry.updated)) > (yield* instant(boundary))) {
          boundary = entry.updated;
        }
      }
      state = {
        type: "sweep",
        boundary,
        year: FIRST_YEAR,
        court: 0,
        url: feedUrl({ year: FIRST_YEAR, ...courtFilter(0) }),
      } as const;
    } else {
      const decoded = Result.try({
        try: (): unknown => JSON.parse(cursor),
        catch: () => fail("Invalid crawl cursor"),
      });
      if (decoded.isErr()) {
        return Result.err(decoded.error);
      }
      const parsed = v.safeParse(cursorSchema, decoded.value);
      if (!parsed.success) {
        return Result.err(fail("Invalid crawl cursor"));
      }
      state = parsed.output;
      switch (state.type) {
        case "sweep":
          yield* instant(state.boundary);
          break;
        case "tip":
          if (
            (yield* instant(state.pending)) < (yield* instant(state.frontier))
          ) {
            return Result.err(fail("Invalid daily frontier"));
          }
          break;
        default:
          state satisfies never;
          return panic("Unexpected UK crawl state");
      }
    }
    for (let empty = 0; empty < MAX_EMPTY_SLICES; empty++) {
      const sourceUrl = state.url;
      const target = restrictOutboundUrl({
        rawUrl: sourceUrl,
        hostPolicy: { type: "exact-origin", origins: [ORIGIN] },
      });
      if (target?.pathname !== "/atom.xml") {
        return Result.err(fail("Invalid listing URL"));
      }
      const listed = yield* Result.await(requestFeed(sourceUrl, signal));
      const { feed } = listed;
      if (listed.next === sourceUrl) {
        return Result.err(fail("Listing continuation repeats its page"));
      }
      const decisions: IngestionResult[] = [];
      let reached = listed.next === null;
      let newest = state.type === "tip" ? state.pending : state.boundary;
      for (const entry of listed.entries) {
        const updated = entry.updated;
        if (
          state.type === "tip" &&
          (yield* instant(updated)) < (yield* instant(state.frontier))
        ) {
          reached = true;
          break;
        }
        if ((yield* instant(updated)) > (yield* instant(newest))) {
          newest = updated;
        }
        // Publisher exposes one XML endpoint per decision; the shared gate serializes requests.
        decisions.push(
          yield* Result.await(
            fetchUkFclDecision(
              { feed, sourceDocumentId: entry.sourceDocumentId },
              signal,
            ),
          ),
        );
      }
      switch (state.type) {
        case "tip":
          return Result.ok({
            decisions,
            publisherRequest: PUBLISHER_REQUEST.ANSWERED,
            sourceUrl,
            nextCursor: JSON.stringify(
              reached
                ? tip(newest)
                : {
                    type: "tip",
                    frontier: state.frontier,
                    pending: newest,
                    url: listed.next,
                  },
            ),
          });
        case "sweep": {
          if (listed.next !== null) {
            return Result.ok({
              decisions,
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              sourceUrl,
              nextCursor: JSON.stringify({
                type: "sweep",
                boundary: state.boundary,
                year: state.year,
                court: state.court,
                url: listed.next,
              }),
            });
          }
          const court = (state.court + 1) % UK_FCL_COURTS.length;
          const year = state.year + (court === 0 ? 1 : 0);
          state =
            year > currentYear()
              ? tip(state.boundary)
              : {
                  type: "sweep",
                  boundary: state.boundary,
                  year,
                  court,
                  url: feedUrl({ year, ...courtFilter(court) }),
                };
          if (
            decisions.length > 0 ||
            state.type === "tip" ||
            empty === MAX_EMPTY_SLICES - 1
          ) {
            return Result.ok({
              decisions,
              publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              sourceUrl,
              nextCursor: JSON.stringify(state),
            });
          }
          break;
        }
        default:
          state satisfies never;
          return panic("Unexpected UK crawl state");
      }
    }
    return panic("Crawl did not return a checkpoint");
  });

const storedXmlField = {
  disposition: "stored",
  target: { type: "metadata", key: "xmlFields" },
} as const satisfies SourceFieldDisposition;
const storedFeedField = {
  disposition: "stored",
  target: { type: "metadata", key: "feedFields" },
} as const satisfies SourceFieldDisposition;
type UkFclPublisherRecord = Readonly<
  Record<
    | "{http://www.w3.org/2005/Atom}title"
    | "{http://www.w3.org/2005/Atom}published"
    | "{http://www.w3.org/2005/Atom}updated"
    | "{http://www.w3.org/2005/Atom}author"
    | "{http://www.w3.org/2005/Atom}name"
    | "{http://www.w3.org/2005/Atom}id"
    | "{http://www.w3.org/2005/Atom}link"
    | "{https://caselaw.nationalarchives.gov.uk}uri"
    | "{https://caselaw.nationalarchives.gov.uk}identifier"
    | "{https://caselaw.nationalarchives.gov.uk}contenthash"
    | "{https://caselaw.nationalarchives.gov.uk}assets_base"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}akomaNtoso"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}judgment"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}meta"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}identification"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRWork"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRthis"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRuri"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRdate"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRauthor"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRcountry"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRnumber"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRname"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRExpression"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRlanguage"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRManifestation"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}references"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}TLCOrganization"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}TLCPerson"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}TLCRole"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}proprietary"
    | "{https://caselaw.nationalarchives.gov.uk/akn}court"
    | "{https://caselaw.nationalarchives.gov.uk/akn}year"
    | "{https://caselaw.nationalarchives.gov.uk/akn}number"
    | "{https://caselaw.nationalarchives.gov.uk/akn}cite"
    | "{https://caselaw.nationalarchives.gov.uk/akn}parser"
    | "{https://caselaw.nationalarchives.gov.uk/akn}hash"
    | "{https://caselaw.nationalarchives.gov.uk/akn}tna-enrichment-engine"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}header"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}p"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}neutralCitation"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}party"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}judge"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}docDate"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}block"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}ref"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}judgmentBody"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}decision"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}level"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}heading"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}paragraph"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}num"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}content"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}b"
    | "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}img",
    unknown
  >
>;

export const UK_FCL_SOURCE_FIELDS = {
  "{http://www.w3.org/2005/Atom}title": storedFeedField,
  "{http://www.w3.org/2005/Atom}published": storedFeedField,
  "{http://www.w3.org/2005/Atom}updated": storedFeedField,
  "{http://www.w3.org/2005/Atom}author": storedFeedField,
  "{http://www.w3.org/2005/Atom}name": storedFeedField,
  "{http://www.w3.org/2005/Atom}id": storedFeedField,
  "{http://www.w3.org/2005/Atom}link": storedFeedField,
  "{https://caselaw.nationalarchives.gov.uk}uri": storedFeedField,
  "{https://caselaw.nationalarchives.gov.uk}identifier": storedFeedField,
  "{https://caselaw.nationalarchives.gov.uk}contenthash": storedFeedField,
  "{https://caselaw.nationalarchives.gov.uk}assets_base": storedFeedField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}akomaNtoso":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}judgment": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}meta": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}identification":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRWork": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRthis": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRuri": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRdate": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRauthor":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRcountry":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRnumber":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRname": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRExpression":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRlanguage":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}FRBRManifestation":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}references":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}TLCOrganization":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}TLCPerson": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}TLCRole": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}proprietary":
    storedXmlField,
  "{https://caselaw.nationalarchives.gov.uk/akn}court": storedXmlField,
  "{https://caselaw.nationalarchives.gov.uk/akn}year": storedXmlField,
  "{https://caselaw.nationalarchives.gov.uk/akn}number": storedXmlField,
  "{https://caselaw.nationalarchives.gov.uk/akn}cite": storedXmlField,
  "{https://caselaw.nationalarchives.gov.uk/akn}parser": storedXmlField,
  "{https://caselaw.nationalarchives.gov.uk/akn}hash": storedXmlField,
  "{https://caselaw.nationalarchives.gov.uk/akn}tna-enrichment-engine":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}header": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}p": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}neutralCitation":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}party": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}judge": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}docDate": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}block": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}ref": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}judgmentBody":
    storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}decision": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}level": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}heading": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}paragraph": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}num": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}content": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}b": storedXmlField,
  "{http://docs.oasis-open.org/legaldocml/ns/akn/3.0}img": storedXmlField,
} as const satisfies Record<keyof UkFclPublisherRecord, SourceFieldDisposition>;
const SOURCE_SURFACES = [
  "listing",
  "document",
  "html",
  "pdf",
  "images",
] as const;
const sourceSurfaces = {
  surfaces: {
    listing: storedSourceSurface("listing"),
    document: storedSourceSurface("document"),
    html: excludedSourceSurface("HTML renders the stored LegalDocML document"),
    pdf: excludedSourceSurface("Print rendition of the stored judgment"),
    images: excludedSourceSurface(
      "Image acquisition is outside the text ingestion surface",
    ),
  } as const satisfies Record<
    (typeof SOURCE_SURFACES)[number],
    SourceSurfaceDisposition
  >,
} as const satisfies SourceSurfaceCensus;
type SliceCoordinates = { year: number; court: number };
const slice = ({ year, court }: SliceCoordinates) =>
  `${year}-${String(court).padStart(2, "0")}`;
const parseSlice = (value: string) => {
  const matched = /^(\d{4})-(\d{2})$/u.exec(value);
  const year = parseIntegerToken(matched?.at(1), {
    sign: "unsigned",
    min: FIRST_YEAR,
  });
  const court = parseIntegerToken(matched?.at(2), {
    sign: "unsigned",
    min: 0,
    max: UK_FCL_COURTS.length - 1,
  });
  if (year.isErr() || court.isErr()) {
    return Result.err(fail("Invalid decision slice"));
  }
  return Result.ok({ year: year.value, court: court.value });
};
export const ukFclAdapter = defineSourceAdapter({
  key: KEY,
  documentStage: "inline",
  language: "en",
  minRequestIntervalMs: publisherRequestIntervalMs(KEY),
  pageTimeoutMs: 120_000,
  maxSyncPages: 10,
  sourceSurfaces,
  sourceFields: {
    status: "declared",
    fields: UK_FCL_SOURCE_FIELDS,
    listSourceFields: async (parts: SourceRawParts) => {
      const listed = readUkFclFeed(parts["listing"] ?? "", PER_PAGE);
      if (listed.isErr()) {
        return await Promise.reject(listed.error);
      }
      return [
        ...new Set(
          listed.value.entries.flatMap((entry) => Object.keys(entry.fields)),
        ),
        ...Array.from(
          slimdom
            .parseXmlDocument(parts["document"] ?? "")
            .getElementsByTagNameNS("*", "*"),
          (element) => `{${element.namespaceURI ?? ""}}${element.localName}`,
        ),
      ];
    },
  },
  reparseStoredRaw: reparseUkFclStoredRaw,
  // parser-output-unchanged: [uk-fcl] the total asks for every court the crawl ingests; parsed output is unchanged.
  async getTotalCount(signal) {
    // Count the same courts that the sweep and the tip feed ingest.
    const url = `${ORIGIN}/atom.xml?per_page=10&${UK_FCL_COURTS.map(
      (court) => `court=${encodeURIComponent(court)}`,
    ).join("&")}`;
    const counted = await requestAtom<number>(
      url,
      signal,
      (raw) => {
        const $ = xml(raw);
        const total = $("opensearch\\:totalResults");
        const count = parseIntegerToken(
          (total.prop("textContent") ?? "").trim(),
          {
            sign: "unsigned",
            min: 0,
          },
        );
        return total.length === 1 && count.isOk()
          ? Result.ok(count.value)
          : Result.err(atomEvidence(raw, "Publisher total unavailable"));
      },
      (count) => count === 0,
    );
    return counted.isOk()
      ? sourceTotalRead(counted.value)
      : sourceTotalProbeFailed(
          SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
          counted.error,
        );
  },
  reconciliation: {
    firstSlice: slice({ year: FIRST_YEAR, court: 0 }),
    sliceOf: (now) =>
      slice({
        year: Temporal.Instant.fromEpochMilliseconds(
          now.getTime(),
        ).toZonedDateTimeISO("UTC").year,
        court: UK_FCL_COURTS.length - 1,
      }),
    tipWindowDays: UK_FCL_COURTS.length * 2,
    nextSlice(value) {
      const { year, court } = parseSlice(value).unwrap(
        "Slice traversal receives coordinates produced by this adapter's slice walk",
      );
      const next = slice({
        year: year + (court + 1 === UK_FCL_COURTS.length ? 1 : 0),
        court: (court + 1) % UK_FCL_COURTS.length,
      });
      return next >
        slice({ year: currentYear(), court: UK_FCL_COURTS.length - 1 })
        ? null
        : next;
    },
    previousSlice(value) {
      const { year, court } = parseSlice(value).unwrap(
        "Slice traversal receives coordinates produced by this adapter's slice walk",
      );
      const previous = slice({
        year: year - (court === 0 ? 1 : 0),
        court: (court + UK_FCL_COURTS.length - 1) % UK_FCL_COURTS.length,
      });
      return previous < slice({ year: FIRST_YEAR, court: 0 }) ? null : previous;
    },
    heldRequiresDetail: false,
    revisionOf: (payload) => {
      const parsed = v.safeParse(payloadSchema, payload);
      if (!parsed.success) {
        return null;
      }
      const listed = readUkFclFeed(parsed.output.feed, PER_PAGE);
      if (listed.isErr()) {
        return null;
      }
      const entry = listed.value.entries.find(
        (item) => item.sourceDocumentId === parsed.output.sourceDocumentId,
      );
      if (entry === undefined) {
        return null;
      }
      return {
        sourceDocumentId: entry.sourceDocumentId,
        contentHash: entry.contentHash,
        updated: entry.updated,
      };
    },
    async listSlicePage({ slice: value, page, signal }) {
      const coordinates = parseSlice(value);
      if (coordinates.isErr()) {
        return await Promise.reject(coordinates.error);
      }
      const { year, court } = coordinates.value;
      const listed = await requestFeed(
        feedUrl({ year, ...courtFilter(court), page: page + 1 }),
        signal,
      );
      if (listed.isErr()) {
        return await Promise.reject(listed.error);
      }
      return {
        items: listed.value.entries.map((entry) => ({
          identity: {
            type: "document" as const,
            sourceDocumentId: entry.sourceDocumentId,
          },
          payload: {
            feed: listed.value.feed,
            sourceDocumentId: entry.sourceDocumentId,
          },
        })),
        totalPages: page + (listed.value.next === null ? 1 : 2),
      };
    },
    async buildDecision(payload, signal) {
      const parsed = v.safeParse(payloadSchema, payload);
      if (!parsed.success) {
        return { type: "unkeyable" };
      }
      const built = await fetchUkFclDecision(parsed.output, signal);
      if (built.isErr()) {
        return await Promise.reject(built.error);
      }
      return { type: "built", decision: built.value };
    },
  },
  async fetchPage(cursor, _config, signal) {
    return (await fetchPage(cursor, signal)).mapError(
      adapterCatch(KEY, cursor),
    );
  },
});

// parser-output-unchanged: [sk-courts] The decision-index document reader is a separate disabled read, and the issue PDF limit keeps its value; decision parsing uses neither.
// parser-output-unchanged: [sk-courts] The decision index is a separate disabled read; issue parsing and decision parsing do not use it.
// parser-output-unchanged: [sk-courts] The registered sk-courts adapter disables collection enrichment. The separate collection cache moves to version 6.
// parser-output-unchanged: Checked collection responses retain the same robots rules and valid document bytes.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: pure helper and publisher-gate hook imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: listing-stage labels do not alter collection parsing.
// parser-output-unchanged: publisher reads use readPublisher with identical status handling; collection parsing is unchanged.
import { panic, Result } from "better-result";

import {
  checkPublisherPageRefusalHeader,
  type PublisherPageError,
  readPublisherBytesPage,
  readPublisherTextPage,
} from "@stll/case-law-adapters/publisher-page";
import type { PublisherGateId } from "@stll/case-law-adapters/publisher-policy";
import {
  readPublisher,
  releaseRejectedPublisherBody,
  unreadPublisherError,
  type UnreadPublisherOutcome,
} from "@stll/case-law-adapters/publisher-read";
import { parkPublisherReadRefusal } from "@stll/case-law-adapters/retry";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { restrictOutboundUrl } from "@stll/case-law-ingestion-core/restrict-outbound-url";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { decodeUtf8 } from "@stll/mojibake/declared-charset";
import { readCappedBytes } from "@stll/skills/streaming";
import { Temporal } from "@stll/time";

import {
  joinSkCollectionRecords,
  parseSkCollectionPages,
  type SkCollectionTextPage,
} from "@/api/handlers/case-law/ingestion/adapters/sk-collection-parser";
import {
  advanceSkCourtIndexRun,
  nextSkCourtIndexPage,
  readSkCourtIndexPage,
  readSkCourtIndexPdfLinks,
  SK_COURT_INDEX_PAGE_SIZE,
  type SK_COURT_INDEX_PDF_PREFIX,
  type SkCourtIndexPage,
  skCourtIndexPageOf,
  type SkCourtIndexPdfLinks,
} from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";
import { isReadRefusal, type ReadOutcome } from "@/api/lib/errors/read-outcome";
import {
  SK_COLLECTION_PARSER_VERSION,
  SK_COLLECTION_PDF_MAX_BYTES,
  SK_COLLECTION_SERIES,
  SK_COURT_INDEX_VERSION,
  type SkCollectionConnector,
  type SkCollectionIssue,
  type SkCollectionIssueCache,
  SkCollectionIssueError,
  type SkCollectionReadOptions,
  type SkCollectionReadOutcome,
  type SkCollectionSeries,
  type SkCourtIndexPdfOutcome,
  type SkCourtIndexReadOutcome,
  type SkCourtIndexRun,
} from "@/api/lib/legal-search/sk-collection-enrichment";

const PUBLISHERS = {
  [SK_COLLECTION_SERIES.NS_R]: {
    origin: "https://www.nsud.sk",
    gate: "nsud-sk",
    prefix: "/data/att/",
  },
  [SK_COLLECTION_SERIES.NSS_ZNSS]: {
    origin: "https://www.nssud.sk",
    gate: "nssud-sk",
    prefix: "/wp-content/uploads/",
  },
} as const satisfies Record<
  SkCollectionSeries,
  { origin: string; gate: PublisherGateId; prefix: string }
>;

const INDEX_PATH = "/wp-json/nssud/v1/rozhodnutia/search";
/** The one collection resource the court's decision index is read from. */
const INDEX_RESOURCE = {
  series: SK_COLLECTION_SERIES.NSS_ZNSS,
  url: `${PUBLISHERS[SK_COLLECTION_SERIES.NSS_ZNSS].origin}${INDEX_PATH}`,
} as const;
/** Restated so the request target is a literal of this module. */
const INDEX_PDF_PREFIX =
  "/wp-json/nssud/v1/rozhodnutia/pdf/" satisfies typeof SK_COURT_INDEX_PDF_PREFIX;
/** A link this close to its expiry is asked for again. */
const INDEX_PDF_LINK_MARGIN_MS = 5 * 60 * 1000;
const INDEX_MAX_BYTES = 8 * 1024 * 1024;

const REQUEST_TIMEOUT_MS = 30_000;
const ROBOTS_MAX_BYTES = 512 * 1024;
const PDF_MAX_PAGES = 256;
const PRODUCT_TOKEN = "stella-collections";
const USER_AGENT = `${INGESTION_USER_AGENT} ${PRODUCT_TOKEN}/1.0`;

type CollectionRequestOptions = {
  series: SkCollectionSeries;
  url: string;
  headers: Headers;
  signal?: AbortSignal | undefined;
} & (
  { method: "GET" | "HEAD"; body?: never } | { method: "POST"; body: string }
);

/** What a response belongs to: an issue, or the decision index. */
type CollectionResource = Pick<SkCollectionIssue, "series" | "url">;

const outcomeHttpStatus = (
  outcome: ReadOutcome<Response>,
): number | undefined => {
  switch (outcome.type) {
    case "present":
      return outcome.value.status;
    case "absent":
      if (outcome.evidence === "http-404") {
        return 404;
      }
      if (outcome.evidence === "http-410") {
        return 410;
      }
      return undefined;
    case "refused":
      return outcome.status;
    case "unavailable":
      return outcome.cause.kind === "status" ||
        outcome.cause.kind === "no-content" ||
        outcome.cause.kind === "empty-body"
        ? outcome.cause.status
        : undefined;
    default:
      outcome satisfies never;
      return panic(`Unhandled read outcome: ${String(outcome)}`);
  }
};

const outcomeStatusLabel = (outcome: UnreadPublisherOutcome): string => {
  const status = outcomeHttpStatus(outcome);
  if (status !== undefined) {
    return String(status);
  }
  return outcome.type === "absent" ? outcome.evidence : outcome.cause.kind;
};

const requestIssue = async ({
  series,
  url,
  method,
  headers,
  signal,
  body,
}: CollectionRequestOptions): Promise<ReadOutcome<Response>> => {
  const publisher = PUBLISHERS[series];
  const target = restrictOutboundUrl({
    hostPolicy: {
      type: "exact-origin",
      origins: ["https://www.nsud.sk", "https://www.nssud.sk"],
    },
    pathPrefixes: [
      "/data/att/",
      "/wp-content/uploads/",
      "/robots.txt",
      INDEX_PATH,
      INDEX_PDF_PREFIX,
    ],
    rawUrl: url,
  });
  if (target === null) {
    return panic("Collection URL is outside the publisher boundary");
  }
  if (
    target.origin !== publisher.origin ||
    (target.pathname !== "/robots.txt" &&
      target.href !== INDEX_RESOURCE.url &&
      !(
        series === INDEX_RESOURCE.series &&
        target.pathname.startsWith(INDEX_PDF_PREFIX)
      ) &&
      !target.pathname.startsWith(publisher.prefix))
  ) {
    return panic("Collection URL is outside the selected publisher");
  }
  return await readPublisher(target, {
    fetchStage: "listing",
    adapterKey: ADAPTER_KEYS.SK_COURTS,
    publisherGate: publisher.gate,
    headers,
    method,
    ...(body === undefined ? {} : { body }),
    redirect: "error",
    signal,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
};

type RobotsRule = { type: "allow" | "disallow"; path: string };
type RobotsGroup = {
  agents: string[];
  rules: RobotsRule[];
  crawlDelay: number;
};

const robotsPathKey = (path: string) =>
  encodeURI(path)
    .replace(/%25([\dA-F]{2})/giu, "%$1")
    .replace(/%([\dA-F]{2})/giu, (encoded, hex: string) => {
      const character = String.fromCodePoint(Number.parseInt(hex, 16));
      return /[\w.~-]/u.test(character) ? character : encoded.toUpperCase();
    });

/** Greedy wildcard matching avoids running publisher-controlled regular expressions. */
const robotsPathMatches = (rawPattern: string, rawPath: string) => {
  const key = robotsPathKey(rawPattern);
  const pattern = key.endsWith("$") ? key.slice(0, -1) : `${key}*`;
  const path = robotsPathKey(rawPath);
  let patternIndex = 0;
  let pathIndex = 0;
  let starIndex = -1;
  let retryIndex = 0;
  while (pathIndex < path.length) {
    if (pattern[patternIndex] === "*") {
      starIndex = patternIndex++;
      retryIndex = pathIndex;
      continue;
    }
    if (pattern[patternIndex] === path[pathIndex]) {
      patternIndex++;
      pathIndex++;
      continue;
    }
    if (starIndex === -1) {
      return false;
    }
    patternIndex = starIndex + 1;
    pathIndex = ++retryIndex;
  }
  while (pattern[patternIndex] === "*") {
    patternIndex++;
  }
  return patternIndex === pattern.length;
};

/** RFC 9309 groups and longest path matching; stricter crawl delays stop the read. */
const robotsAllows = (text: string, path: string): boolean => {
  const groups: RobotsGroup[] = [];
  let group: RobotsGroup | undefined;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.split("#").at(0)?.trim() ?? "";
    const colon = line.indexOf(":");
    if (colon === -1) {
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "user-agent") {
      if (
        group === undefined ||
        group.rules.length > 0 ||
        group.crawlDelay > 0
      ) {
        group = { agents: [], rules: [], crawlDelay: 0 };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
      continue;
    }
    if (group === undefined) {
      continue;
    }
    if (name === "allow" || name === "disallow") {
      if (value !== "") {
        group.rules.push({ type: name, path: value });
      }
      continue;
    }
    if (name === "crawl-delay") {
      group.crawlDelay = Number(value);
    }
  }
  const specific = groups.filter(({ agents }) =>
    agents.includes(PRODUCT_TOKEN),
  );
  const selected =
    specific.length > 0
      ? specific
      : groups.filter(({ agents }) => agents.includes("*"));
  if (
    selected.some(
      ({ crawlDelay }) => !Number.isFinite(crawlDelay) || crawlDelay > 2,
    )
  ) {
    return false;
  }
  const rules = selected.flatMap(({ rules: groupRules }) => groupRules);
  if (rules.some((rule) => rule.path.length > 2048)) {
    return false;
  }
  const matching = rules
    .filter((rule) => robotsPathMatches(rule.path, path))
    .toSorted(
      (left, right) =>
        robotsPathKey(right.path).length - robotsPathKey(left.path).length ||
        (left.type === "allow" ? -1 : 1),
    );
  return matching.at(0)?.type !== "disallow";
};

const COLLECTION_PAGE_CONTEXT = {
  adapterKey: ADAPTER_KEYS.SK_COURTS,
  cursor: null,
  refusalScope: "part",
} as const;

const collectionPageError = async (
  failure: PublisherPageError,
  issue: CollectionResource,
  signal: AbortSignal | undefined,
  message = failure.message,
): Promise<SkCollectionIssueError> => {
  const cause =
    failure.classification === "refusal"
      ? await parkPublisherReadRefusal(
          PUBLISHERS[issue.series].gate,
          failure,
          COLLECTION_PAGE_CONTEXT,
          signal,
        )
      : failure;
  return new SkCollectionIssueError({
    message: cause === failure ? message : cause.message,
    issueUrl: issue.url,
    cause,
  });
};

/** An answer without a body to read, keeping what the publisher stated. */
const collectionReadError = (outcome: UnreadPublisherOutcome) =>
  unreadPublisherError({
    outcome,
    message: "Collection request failed",
    adapterKey: COLLECTION_PAGE_CONTEXT.adapterKey,
    cursor: COLLECTION_PAGE_CONTEXT.cursor,
  });

type CollectionBodyKind = "robots" | "pdf" | "index";

const isExpectedBody = (kind: CollectionBodyKind, body: Uint8Array) => {
  switch (kind) {
    case "robots":
      return !decodeUtf8(body).trimStart().startsWith("<");
    case "pdf":
      return decodeUtf8(body.subarray(0, 5)) === "%PDF-";
    case "index":
      return decodeUtf8(body).trimStart().startsWith("{");
    default:
      kind satisfies never;
      return panic(`Unhandled collection body: ${String(kind)}`);
  }
};

const responseBytes = async ({
  response,
  maxBytes,
  issue,
  kind,
  signal,
}: {
  response: Response;
  maxBytes: number;
  issue: CollectionResource;
  kind: CollectionBodyKind;
  signal: AbortSignal | undefined;
}): Promise<Result<Uint8Array, SkCollectionIssueError>> => {
  const context = {
    ...COLLECTION_PAGE_CONTEXT,
    headers: response.headers,
    httpStatus: response.status,
  };
  const header = checkPublisherPageRefusalHeader(context);
  if (header.isErr()) {
    await releaseRejectedPublisherBody(response);
    return Result.err(await collectionPageError(header.error, issue, signal));
  }
  const bytes =
    response.body === null
      ? null
      : await readCappedBytes(response.body, maxBytes);
  const page = readPublisherBytesPage({
    ...context,
    body: bytes ?? new Uint8Array(),
    emptyBody: kind === "robots" && bytes !== null ? "inspect" : undefined,
    inspect: (body) =>
      isExpectedBody(kind, body)
        ? Result.ok(body)
        : Result.err({ type: "expected-content-missing" }),
    isEmpty: (body) => body.length === 0,
  });
  if (page.isOk()) {
    return Result.ok(page.value);
  }
  let message = page.error.message;
  if (bytes === null) {
    message =
      response.body === null
        ? "Collection response has no body"
        : "Collection response exceeds the byte limit";
  }
  if (bytes !== null && kind === "pdf") {
    message = "Issue response is not a PDF";
  }
  return Result.err(
    await collectionPageError(page.error, issue, signal, message),
  );
};

const extractPages = async (
  bytes: Uint8Array,
  issueUrl: string,
): Promise<Result<readonly SkCollectionTextPage[], SkCollectionIssueError>> => {
  const { openDarklineDocument } =
    await import("@/api/lib/files/darkline-document");
  const unreadable = (cause: unknown) =>
    new SkCollectionIssueError({
      message: "Collection issue read failed",
      issueUrl,
      cause,
    });
  const opened = await openDarklineDocument(bytes);
  if (opened.isErr()) {
    return Result.err(unreadable(opened.error));
  }
  const pdf = opened.value;
  try {
    if (pdf.pageCount > PDF_MAX_PAGES) {
      return Result.err(
        new SkCollectionIssueError({
          message: "Collection issue exceeds the page limit",
          issueUrl,
        }),
      );
    }
    const pages: SkCollectionTextPage[] = [];
    for (let index = 0; index < pdf.pageCount; index++) {
      const lines = pdf.lines(index);
      if (lines.isErr()) {
        return Result.err(unreadable(lines.error));
      }
      pages.push({
        page: index + 1,
        lines: lines.value.map(({ text }) => text),
      });
    }
    return Result.ok(pages);
  } finally {
    pdf.close();
  }
};

type CachedIssueValidationOptions = {
  issue: SkCollectionIssue;
  cache: SkCollectionIssueCache;
  request: typeof requestIssue;
  headers: Headers;
  signal?: AbortSignal | undefined;
};

type CachedIssueValidation =
  | { status: "unchanged" }
  | { status: "changed" }
  | { status: "response"; response: Response };

const cachedIssueUnchanged = async ({
  issue,
  cache,
  request,
  headers,
  signal,
}: CachedIssueValidationOptions): Promise<
  Result<CachedIssueValidation, SkCollectionIssueError>
> => {
  if (cache.etag !== null) {
    headers.set("If-None-Match", cache.etag);
  } else if (cache.lastModified !== null) {
    headers.set("If-Modified-Since", cache.lastModified);
  }
  const head = await request({
    series: issue.series,
    url: issue.url,
    method: "HEAD",
    headers,
    signal,
  });
  const headStatus = outcomeHttpStatus(head);
  if (headStatus === 304) {
    return Result.ok({ status: "unchanged" });
  }
  if (headStatus === 405 || headStatus === 501) {
    const response = await request({
      series: issue.series,
      url: issue.url,
      method: "GET",
      headers,
      signal,
    });
    if (outcomeHttpStatus(response) === 304) {
      return Result.ok({ status: "unchanged" });
    }
    if (response.type !== "present") {
      return Result.err(
        new SkCollectionIssueError({
          message: `Issue request failed (${outcomeStatusLabel(response)})`,
          issueUrl: issue.url,
        }),
      );
    }
    return Result.ok({ status: "response", response: response.value });
  }
  if (head.type !== "present") {
    return Result.err(
      new SkCollectionIssueError({
        message: `Issue validation failed (${outcomeStatusLabel(head)})`,
        issueUrl: issue.url,
      }),
    );
  }
  const previous = cache.etag ?? cache.lastModified;
  const current = head.value.headers.get(
    cache.etag === null ? "last-modified" : "etag",
  );
  const validated = readPublisherTextPage({
    ...COLLECTION_PAGE_CONTEXT,
    headers: head.value.headers,
    httpStatus: head.value.status,
    body: "",
    emptyBody: "inspect",
    inspect: () =>
      current === null
        ? Result.err({
            type: "expected-content-missing",
            message: "Issue validation lost its publisher validator",
          })
        : Result.ok(current),
    isEmpty: () => false,
  });
  if (validated.isErr()) {
    return Result.err(
      await collectionPageError(validated.error, issue, signal),
    );
  }
  return Result.ok({
    status: current === previous ? "unchanged" : "changed",
  });
};

type RobotsPermissionOptions = {
  resource: CollectionResource;
  request: typeof requestIssue;
  headers: Headers;
  signal: AbortSignal | undefined;
};

/** Whether the site's rules let this reader request a path. */
type RobotsRules = (path: string) => boolean;

const readRobotsRules = async ({
  resource,
  request,
  headers,
  signal,
}: RobotsPermissionOptions): Promise<
  Result<RobotsRules, SkCollectionIssueError>
> => {
  const robots = await request({
    series: resource.series,
    url: `${PUBLISHERS[resource.series].origin}/robots.txt`,
    method: "GET",
    headers,
    signal,
  });
  if (robots.type === "present") {
    const body = await responseBytes({
      response: robots.value,
      maxBytes: ROBOTS_MAX_BYTES,
      issue: resource,
      kind: "robots",
      signal,
    });
    return body.map((bytes) => {
      const rules = new TextDecoder().decode(bytes);
      return (path) => robotsAllows(rules, path);
    });
  }
  return robots.type === "absent" && robots.evidence === "http-404"
    ? Result.ok(() => true)
    : Result.err(
        new SkCollectionIssueError({
          message: `Robots request failed (${outcomeStatusLabel(robots)})`,
          issueUrl: resource.url,
          cause: collectionReadError(robots),
        }),
      );
};

const readRobotsPermission = async (
  options: RobotsPermissionOptions,
): Promise<Result<"allowed" | "denied", SkCollectionIssueError>> =>
  (await readRobotsRules(options)).map((allows) =>
    allows(new URL(options.resource.url).pathname) ? "allowed" : "denied",
  );

type IndexPageOptions = {
  number: number;
  request: typeof requestIssue;
  headers: Headers;
  signal: AbortSignal | undefined;
};

const requestIndexPage = async ({
  number,
  request,
  headers,
  signal,
}: IndexPageOptions): Promise<
  Result<SkCourtIndexPage, SkCollectionIssueError>
> => {
  const failed = (message: string, cause?: AdapterFetchError) =>
    Result.err(
      new SkCollectionIssueError({
        message,
        issueUrl: INDEX_RESOURCE.url,
        cause,
      }),
    );
  const jsonHeaders = new Headers(headers);
  jsonHeaders.set("Content-Type", "application/json");
  jsonHeaders.set("Accept", "application/json");
  const response = await request({
    ...INDEX_RESOURCE,
    method: "POST",
    headers: jsonHeaders,
    signal,
    body: JSON.stringify({
      page: number,
      perPage: SK_COURT_INDEX_PAGE_SIZE,
      // Oldest first: a new decision lands behind the offsets already read.
      sort: "date_asc",
      filters: {},
      mode: "AND",
      items: [],
      includeTotal: true,
    }),
  });
  if (response.type !== "present") {
    return failed(
      `Index request failed (${outcomeStatusLabel(response)})`,
      collectionReadError(response),
    );
  }
  const bytes = await responseBytes({
    response: response.value,
    maxBytes: INDEX_MAX_BYTES,
    issue: INDEX_RESOURCE,
    kind: "index",
    signal,
  });
  if (bytes.isErr()) {
    return bytes;
  }
  const value = Result.try((): unknown => JSON.parse(decodeUtf8(bytes.value)));
  const page = value.isOk() ? readSkCourtIndexPage(value.value) : undefined;
  return page === undefined
    ? failed("Index response is not a search page")
    : Result.ok(page);
};

type ReadIndexPageOptions = {
  run: SkCourtIndexRun;
  signal?: AbortSignal | undefined;
};

type IndexRequests = {
  request: typeof requestIssue;
  /** Whether this reader has read a page before. */
  position: "first" | "later";
  now: () => number;
};

const readIndexPage = async ({
  run,
  signal,
  request,
  position,
  now,
}: ReadIndexPageOptions & IndexRequests): Promise<
  Result<SkCourtIndexReadOutcome, SkCollectionIssueError>
> => {
  if (run.version !== SK_COURT_INDEX_VERSION) {
    return Result.ok({ status: "version-differs", version: run.version });
  }
  const number = nextSkCourtIndexPage(run);
  if (number === null) {
    return Result.ok({ status: "advanced", run });
  }
  const headers = new Headers({ "User-Agent": USER_AGENT });
  const result = await Result.tryPromise({
    try: async (): Promise<
      Result<SkCourtIndexReadOutcome, SkCollectionIssueError>
    > => {
      // Asked at the start of each pass, and again when a saved run resumes,
      // rather than before every page.
      if (number === 1 || position === "first") {
        const robots = await readRobotsPermission({
          resource: INDEX_RESOURCE,
          request,
          headers,
          signal,
        });
        if (robots.isErr()) {
          return robots;
        }
        if (robots.value === "denied") {
          return Result.ok({ status: "robots-denied" });
        }
      }
      const page = await requestIndexPage({
        number,
        request,
        headers,
        signal,
      });
      return page.map((answer) => ({
        status: "advanced",
        run: advanceSkCourtIndexRun(run, answer, {
          readOn: Temporal.Instant.fromEpochMilliseconds(now())
            .toString()
            .slice(0, 10),
        }),
      }));
    },
    catch: (cause) =>
      cause instanceof SkCollectionIssueError
        ? cause
        : new SkCollectionIssueError({
            message: "Index page read failed",
            issueUrl: INDEX_RESOURCE.url,
            cause,
          }),
  });
  return result.andThen((outcome) => outcome);
};

type IndexReaderOptions = {
  status: "disabled" | "enabled";
  request: typeof requestIssue;
  now: () => number;
};

const createIndexReader = ({ status, request, now }: IndexReaderOptions) => {
  let position: IndexRequests["position"] = "first";
  return async (options: ReadIndexPageOptions) => {
    if (status === "disabled") {
      return Result.ok({ status } as const);
    }
    const read = await readIndexPage({
      ...options,
      request,
      position,
      now,
    });
    // A settled run answers without a request, so it asked nothing.
    if (
      read.isOk() &&
      read.value.status === "advanced" &&
      nextSkCourtIndexPage(options.run) !== null
    ) {
      position = "later";
    }
    return read;
  };
};

type PublisherRefusal = Extract<
  SkCourtIndexPdfOutcome,
  { status: "publisher-refused" }
>;

/**
 * The refusal a failed read carries: a 401, 403, 429 or 451 answer, a page
 * that states one, or a request the publisher's hold kept back. Only the
 * status is taken from it; a cause can name the signed link.
 */
const publisherRefusalOf = (failure: unknown): PublisherRefusal | null => {
  if (failure instanceof SkCollectionIssueError) {
    return publisherRefusalOf(failure.cause);
  }
  if (!(failure instanceof AdapterFetchError)) {
    return null;
  }
  const { cause, httpStatus, stopKind } = failure;
  return stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL ||
    httpStatus === 429 ||
    isReadRefusal(cause)
    ? { status: "publisher-refused", httpStatus: httpStatus ?? null }
    : null;
};

/**
 * Reads the PDF of one listed record. The index signs its document links for
 * a few hours, so a link is taken from the record's own index page when the
 * document is read, kept in memory for the page's other records, and never
 * stored, logged or put in an error.
 */
const createPdfReader = ({ status, request, now }: IndexReaderOptions) => {
  let held: {
    number: number;
    links: SkCourtIndexPdfLinks["links"];
    allows: RobotsRules;
  } | null = null;
  const headers = new Headers({ "User-Agent": USER_AGENT });

  const linkOf = async (
    number: number,
    ecli: string,
    signal: AbortSignal | undefined,
  ) => {
    const known = held?.number === number ? held.links.get(ecli) : undefined;
    if (
      held !== null &&
      (known === null ||
        (known !== undefined &&
          known.expiresAt - now() > INDEX_PDF_LINK_MARGIN_MS))
    ) {
      return Result.ok({
        status: "listed",
        link: known,
        allows: held.allows,
      } as const);
    }
    const robots = await readRobotsRules({
      resource: INDEX_RESOURCE,
      request,
      headers,
      signal,
    });
    if (robots.isErr()) {
      return robots;
    }
    const allows = robots.value;
    if (!allows(INDEX_PATH) || !allows(INDEX_PDF_PREFIX)) {
      return Result.ok({ status: "robots-denied" } as const);
    }
    const page = await requestIndexPage({ number, request, headers, signal });
    if (page.isErr()) {
      return page;
    }
    const { links, rejected } = readSkCourtIndexPdfLinks(page.value);
    held = { number, links, allows };
    const link = links.get(ecli);
    if (link === undefined && rejected > 0) {
      return Result.err(
        new SkCollectionIssueError({
          message: "Decision index page holds a record that cannot be read",
          issueUrl: INDEX_RESOURCE.url,
        }),
      );
    }
    return Result.ok(
      link === undefined
        ? ({ status: "not-listed" } as const)
        : ({ status: "listed", link, allows } as const),
    );
  };

  const readPdf: SkCollectionConnector["readDecisionPdf"] = async ({
    run,
    ecli,
    signal,
  }) => {
    if (status === "disabled") {
      return Result.ok({ status });
    }
    const number = skCourtIndexPageOf(run, ecli);
    if (number === null) {
      return Result.ok({ status: "not-listed" });
    }
    const listed = await linkOf(number, ecli, signal);
    if (listed.isErr()) {
      return listed;
    }
    if (listed.value.status !== "listed") {
      return Result.ok({ status: listed.value.status });
    }
    const { allows, link } = listed.value;
    if (link === null) {
      return Result.ok({ status: "no-document" });
    }
    if (!allows(new URL(link.url).pathname)) {
      return Result.ok({ status: "robots-denied" });
    }
    const response = await request({
      series: INDEX_RESOURCE.series,
      url: link.url,
      method: "GET",
      headers,
      signal,
    });
    if (response.type !== "present") {
      return Result.err(
        new SkCollectionIssueError({
          message: `Decision document request failed (${outcomeStatusLabel(response)})`,
          issueUrl: INDEX_RESOURCE.url,
          cause: collectionReadError(response),
        }),
      );
    }
    const bytes = await responseBytes({
      response: response.value,
      maxBytes: SK_COLLECTION_PDF_MAX_BYTES,
      issue: INDEX_RESOURCE,
      kind: "pdf",
      signal,
    });
    return bytes.map((value) => ({ status: "read", bytes: value }));
  };

  return async (
    options: Parameters<typeof readPdf>[0],
  ): ReturnType<typeof readPdf> => {
    const attempted = await Result.tryPromise({
      try: async () => await readPdf(options),
      catch: (cause) => cause,
    });
    options.signal?.throwIfAborted();
    const read = attempted.isErr()
      ? Result.err(attempted.error)
      : attempted.value;
    if (read.isOk()) {
      return Result.ok(read.value);
    }
    const refusal = publisherRefusalOf(read.error);
    // The cause can name the signed link; it stays behind.
    return refusal === null
      ? Result.err(
          new SkCollectionIssueError({
            message:
              read.error instanceof SkCollectionIssueError
                ? read.error.message
                : "Decision document read failed",
            issueUrl: INDEX_RESOURCE.url,
          }),
        )
      : Result.ok(refusal);
  };
};

type CollectionConnectorOptions = {
  status: "disabled" | "enabled";
  now?: (() => number) | undefined;
  request?: typeof requestIssue | undefined;
  extract?: typeof extractPages | undefined;
};

/**
 * One explicitly selected issue per call. No discovery sweep, decision insert,
 * PDF/raw envelope output or full-text persistence. The caller persists the
 * returned parsed snapshot before advancing its issue cursor.
 */
export const createSkCollectionConnector = ({
  status,
  now = () => Temporal.Now.instant().epochMilliseconds,
  request = requestIssue,
  extract = extractPages,
}: CollectionConnectorOptions) => ({
  status,
  join: joinSkCollectionRecords,
  readIndexPage: createIndexReader({ status, request, now }),
  readDecisionPdf: createPdfReader({ status, request, now }),
  readIssue: async ({
    issue,
    cache,
    signal,
  }: SkCollectionReadOptions): Promise<
    Result<SkCollectionReadOutcome, SkCollectionIssueError>
  > => {
    if (status === "disabled") {
      return Result.ok({ status: "disabled" });
    }
    const result = await Result.tryPromise({
      try: async (): Promise<
        Result<SkCollectionReadOutcome, SkCollectionIssueError>
      > => {
        const publisher = PUBLISHERS[issue.series];
        const target = restrictOutboundUrl({
          hostPolicy: { type: "exact-origin", origins: [publisher.origin] },
          pathPrefixes: [publisher.prefix],
          rawUrl: issue.url,
        });
        if (
          target === null ||
          !target.pathname.endsWith(".pdf") ||
          target.search !== "" ||
          !Number.isInteger(issue.year)
        ) {
          return Result.err(
            new SkCollectionIssueError({
              message: "Invalid collection issue descriptor",
              issueUrl: issue.url,
            }),
          );
        }
        if (
          cache !== null &&
          (cache.issue.url !== issue.url ||
            cache.issue.series !== issue.series ||
            cache.issue.year !== issue.year)
        ) {
          return Result.err(
            new SkCollectionIssueError({
              message: "Cached collection issue identity differs",
              issueUrl: issue.url,
            }),
          );
        }
        if (issue.year < 2010) {
          return Result.ok({
            status: "read",
            cache: {
              issue,
              parserVersion: SK_COLLECTION_PARSER_VERSION,
              etag: null,
              lastModified: null,
              outcome: { status: "needs-ocr", reason: "before-2010" },
            },
          });
        }
        const currentCache =
          cache?.parserVersion === SK_COLLECTION_PARSER_VERSION ? cache : null;
        // A publisher without validators is fetched once per immutable issue URL.
        if (currentCache?.etag === null && currentCache.lastModified === null) {
          return Result.ok({ status: "unchanged", cache: currentCache });
        }
        const headers = new Headers({ "User-Agent": USER_AGENT });
        const robots = await readRobotsPermission({
          resource: issue,
          request,
          headers,
          signal,
        });
        if (robots.isErr()) {
          return robots;
        }
        if (robots.value === "denied") {
          return Result.ok({ status: "robots-denied", issueUrl: issue.url });
        }
        const validation =
          currentCache === null
            ? Result.ok({ status: "changed" } as const)
            : await cachedIssueUnchanged({
                issue,
                cache: currentCache,
                request,
                headers,
                signal,
              });
        if (validation.isErr()) {
          return validation;
        }
        const validated = validation.value;
        if (validated.status === "unchanged" && currentCache !== null) {
          return Result.ok({ status: "unchanged", cache: currentCache });
        }
        let response: Response;
        if (validated.status === "response") {
          response = validated.response;
        } else {
          const fetched = await request({
            series: issue.series,
            url: issue.url,
            method: "GET",
            headers,
            signal,
          });
          if (fetched.type !== "present") {
            return Result.err(
              new SkCollectionIssueError({
                message: `Issue request failed (${outcomeStatusLabel(fetched)})`,
                issueUrl: issue.url,
              }),
            );
          }
          response = fetched.value;
        }
        const bytes = await responseBytes({
          response,
          maxBytes: SK_COLLECTION_PDF_MAX_BYTES,
          issue,
          kind: "pdf",
          signal,
        });
        if (bytes.isErr()) {
          return bytes;
        }
        const pages = await extract(bytes.value, issue.url);
        if (pages.isErr()) {
          return pages;
        }
        return Result.ok({
          status: "read",
          cache: {
            issue,
            parserVersion: SK_COLLECTION_PARSER_VERSION,
            etag: response.headers.get("etag"),
            lastModified: response.headers.get("last-modified"),
            outcome: parseSkCollectionPages(issue, pages.value),
          },
        });
      },
      catch: (cause) =>
        cause instanceof SkCollectionIssueError
          ? cause
          : new SkCollectionIssueError({
              message: "Collection issue read failed",
              issueUrl: issue.url,
              cause,
            }),
    });
    return result.andThen((outcome) => outcome);
  },
});

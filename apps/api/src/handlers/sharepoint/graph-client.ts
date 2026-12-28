/**
 * Delegated, read-only Microsoft Graph client for the SharePoint connection.
 *
 * Token acquisition and refresh live with the Microsoft 365 capability owner
 * (`@/api/lib/auth/microsoft365/graph-token`). This module maps Graph reads:
 * the connected account's label, and browsing followed or searched sites,
 * drives (the caller's own and a site's document libraries) and a folder's
 * children, each mapped from Graph's `@odata.nextLink` pagination into a
 * cursor page.
 *
 * A conditional item read serves the background check of synced links.
 * Writes live in `sync/graph-write-client.ts`.
 */
import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_ROOT_ITEM_ID,
  type SharepointItemKind,
} from "@stll/api-contract/sharepoint";
import { classifyFailure } from "@stll/errors";
import {
  BodyByteLimitError,
  readBodyJsonWithIdleDeadline,
  readBodyWithIdleDeadline,
} from "@stll/fetch/body-reader";

import { SHAREPOINT_CURSOR_MAX_CHARS } from "@/api/handlers/sharepoint/browse-input";
import {
  safeOutboundFetchBytes,
  safeOutboundFetchStreamWithHeadersTimeout,
} from "@/api/lib/auth/authorized-outbound-fetch";
import { graphResponseFailureReason } from "@/api/lib/auth/microsoft365/graph-response-failure";
import type { UsableSharepointToken } from "@/api/lib/auth/microsoft365/graph-token";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { Page } from "@/api/lib/pagination";
import {
  isOutboundResponseTooLarge,
  isRedirectStatus,
  OUTBOUND_URL_LENGTH,
  type SafeOutboundFetchError,
  type SafeOutboundStreamRedirectMode,
} from "@/api/lib/safe-outbound-fetch";

const GRAPH_FETCH_TIMEOUT_MS = 10_000;
const GRAPH_ACCOUNT_RESPONSE_MAX_BYTES = 64 * 1024;
const GRAPH_API_BASE_URL = "https://graph.microsoft.com/v1.0";
const ACCOUNT_LABEL_FAILED_SINK = failureSink({
  event: "sharepoint.account_label_lookup_failed",
  expected: [],
});

/**
 * The member's connection gives a request no token, or Graph refuses the
 * account behind it. Every later request of the call would end the same way,
 * so this ends the call, and `withSharepointGraph`, which alone unwraps it,
 * answers with `refusal` as it stands. A class of its own, so that code
 * handling one item or one write cannot take it for that item's failure.
 */
export class GraphAccessRefused extends TaggedError("GraphAccessRefused")<{
  message: string;
  refusal: HandlerError<403 | 404 | 409 | 500 | 502>;
}> {
  constructor(refusal: GraphAccessRefused["refusal"]) {
    super({ message: refusal.message, refusal });
  }
}

const accountRefused = (): GraphAccessRefused =>
  new GraphAccessRefused(
    new HandlerError({
      status: 403,
      code: SHAREPOINT_REFUSAL_CODE.accountRefused,
      message: "SharePoint does not accept this Microsoft account",
      hint: "Ask your Microsoft 365 administrator to check this account's SharePoint access and policies.",
    }),
  );

/**
 * What one delegated Graph file call needs: the authority to send requests,
 * and the person's token for each of them. `withSharepointGraph` hands both
 * to its caller; only `sendGraphRequest` asks for the token.
 */
export type GraphAccess = {
  permit: ThirdPartyOutboundPermit;
  /**
   * A token that is valid now. `refused` is one Graph refused: the grant is
   * then renewed instead of handing it out again.
   */
  acquireToken: (
    refused?: UsableSharepointToken,
  ) => Promise<Result<UsableSharepointToken, GraphAccessRefused>>;
};

type MicrosoftRequest = {
  permit: ThirdPartyOutboundPermit;
  url: URL;
  method: "GET" | "POST" | "PUT" | "DELETE";
  headers: Record<string, string>;
  body?: string | Uint8Array | undefined;
  redirect: SafeOutboundStreamRedirectMode;
  /** The most the caller reads of the answer. */
  maxBytes: number;
  signal?: AbortSignal | undefined;
  timeout: { type: "headers"; ms: number };
};

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/** One request through the outbound owner; an error when no answer came. */
const sendMicrosoftRequest = async (
  request: MicrosoftRequest,
): Promise<Result<Response, SafeOutboundFetchError>> => {
  const sent = await safeOutboundFetchStreamWithHeadersTimeout({
    ...request,
    // Signed links, next-page tokens and encoded file names run long.
    urlLength: OUTBOUND_URL_LENGTH.long,
  });
  if (Result.isError(sent)) {
    return sent;
  }
  const { body, headers, status } = sent.value;
  if (NULL_BODY_STATUSES.has(status)) {
    await Promise.allSettled([body.cancel()]);
    return Result.ok(new Response(null, { headers, status }));
  }
  return Result.ok(new Response(body, { headers, status }));
};

const GRAPH_ERROR_BODY_MAX_BYTES = 16 * 1024;
const GRAPH_ERROR_CODE_MAX_CHARS = 128;
const TOKEN_AUTH_FAILURE_CODES = new Set([
  "invalidauthenticationtoken",
  "expiredauthenticationtoken",
]);

const graphErrorBodySchema = v.looseObject({
  error: v.optional(
    v.looseObject({
      code: v.optional(
        v.pipe(v.string(), v.maxLength(GRAPH_ERROR_CODE_MAX_CHARS)),
      ),
    }),
  ),
});

type GraphErrorCodeRead =
  | { readonly type: "code"; readonly code: string }
  | { readonly type: "absent" }
  | { readonly type: "unreadable" };

const readGraphErrorCode = async (
  response: Response,
): Promise<GraphErrorCodeRead> => {
  const parsedBody = await Result.tryPromise({
    try: async () =>
      await readBodyJsonWithIdleDeadline(response, {
        idleMs: GRAPH_FETCH_TIMEOUT_MS,
        maxBytes: GRAPH_ERROR_BODY_MAX_BYTES,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(parsedBody)) {
    return { type: "unreadable" };
  }
  const parsed = v.safeParse(graphErrorBodySchema, parsedBody.value);
  if (!parsed.success) {
    return { type: "absent" };
  }
  const code = parsed.output.error?.code?.trim();
  return code ? { type: "code", code } : { type: "absent" };
};

const isTokenAuthFailureCode = (graphErrorCode: string | null): boolean =>
  graphErrorCode === null ||
  TOKEN_AUTH_FAILURE_CODES.has(graphErrorCode.toLowerCase());

const meResponseSchema = v.looseObject({
  userPrincipalName: v.optional(v.string()),
  displayName: v.optional(v.string()),
  mail: v.optional(v.string()),
});

/**
 * Best-effort display label for the connected Microsoft account, read once at
 * connect time. The callback decides whether a failed optional lookup blocks
 * its authorized token connection.
 */
export const fetchAccountLabel = async ({
  accessToken,
  fetchBytes = safeOutboundFetchBytes,
  permit,
  signal,
}: {
  accessToken: string;
  fetchBytes?: typeof safeOutboundFetchBytes;
  permit: ThirdPartyOutboundPermit;
  signal?: AbortSignal | undefined;
}) => {
  // The request never produced a Graph answer: Microsoft was unreachable.
  const mapError = (cause: unknown): HandlerError<502> =>
    classifyFailure(
      new HandlerError({
        status: 502,
        code: "internal_error",
        message: HandlerError.is(cause)
          ? cause.message
          : "Microsoft account lookup failed",
        cause,
      }),
      "upstream_unavailable",
    );
  const url = new URL(`${GRAPH_API_BASE_URL}/me`);
  url.searchParams.set("$select", "userPrincipalName,displayName,mail");
  const result = (
    await Result.tryPromise({
      try: async () =>
        await fetchBytes({
          url,
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json",
          },
          maxBytes: GRAPH_ACCOUNT_RESPONSE_MAX_BYTES,
          permit,
          signal,
          timeoutMs: GRAPH_FETCH_TIMEOUT_MS,
          redirect: "error",
        }),
      catch: mapError,
    })
  )
    .andThen((response) => response.mapError(mapError))
    .andThen((response) => {
      if (!response.ok) {
        return Result.err(
          classifyFailure(
            new HandlerError({
              status: 502,
              code: "internal_error",
              message: `Microsoft account lookup returned HTTP ${response.status}`,
            }),
            graphResponseFailureReason(response.status),
          ),
        );
      }
      const json = Result.try((): unknown =>
        JSON.parse(new TextDecoder().decode(response.body)),
      );
      const parsed = Result.isError(json)
        ? null
        : v.safeParse(meResponseSchema, json.value);
      if (!parsed?.success) {
        return Result.err(
          classifyFailure(
            new HandlerError({
              status: 502,
              code: "internal_error",
              message: "Invalid Microsoft account response",
            }),
            "response_invalid",
          ),
        );
      }
      return Result.ok(
        parsed.output.userPrincipalName ??
          parsed.output.mail ??
          parsed.output.displayName ??
          null,
      );
    });
  if (Result.isError(result)) {
    observeFailure(result.error, { sink: ACCOUNT_LABEL_FAILED_SINK });
  }
  return result;
};

// Browsing. Every read below is delegated: Microsoft evaluates the caller's
// own SharePoint and OneDrive permissions, so a listing never shows more than
// the person could open in Microsoft 365 themselves.

/** Largest JSON page body accepted from Graph (a 200-item page is ~200 KB). */
const GRAPH_JSON_MAX_BYTES = 4 * 1024 * 1024;
const RETRY_AFTER_DEFAULT_MS = 5000;
/** The longest wait a request answers with: a person is waiting on it. */
export const REQUEST_RETRY_AFTER_MAX_MS = 120_000;
/**
 * The longest wait a background check honours. It reschedules rather than
 * sleeps, so it can follow a long `Retry-After`; the cap keeps one answer
 * from pausing a member's checks for longer than an hour.
 */
export const BACKGROUND_RETRY_AFTER_MAX_MS = 60 * 60 * 1000;

/** One request's failure, which leaves the call's other requests as they are. */
export type GraphRequestError = HandlerError<
  400 | 403 | 404 | 409 | 413 | 429 | 502
>;

export type SharepointGraphError = GraphAccessRefused | GraphRequestError;

/**
 * Milliseconds a `Retry-After` header asks for. Graph sends delta-seconds; a
 * missing, zero or other value (an HTTP date included) yields the default, and
 * the result is clamped to `maxMs`, which the caller sets by how long it can
 * wait.
 */
export const parseRetryAfterMs = (
  header: string | null,
  maxMs: number,
): number => {
  const seconds = parseIntegerToken(header?.trim(), {
    sign: "unsigned",
    min: 1,
  }).unwrapOr(null);
  return seconds === null
    ? RETRY_AFTER_DEFAULT_MS
    : Math.min(seconds * 1000, maxMs);
};

const upstreamError = (message: string, cause?: unknown): HandlerError<502> =>
  new HandlerError({ status: 502, code: "internal_error", message, cause });

const invalidCursorError = () =>
  new HandlerError({
    status: 400,
    code: SHAREPOINT_REFUSAL_CODE.invalidCursor,
    message: "Microsoft Graph rejected the pagination cursor",
    hint: "Restart the listing without a cursor.",
  });

/**
 * One Graph refusal mapped to the client outcome it stands for. A 401 never
 * gets here: `sendGraphRequest` answers it.
 */
export const graphRefusal = ({
  status,
  retryAfter,
  retryAfterMaxMs,
  cursorSent,
}: {
  status: number;
  retryAfter: string | null;
  /** The longest `Retry-After` the caller follows. */
  retryAfterMaxMs: number;
  cursorSent: boolean;
}): GraphRequestError => {
  switch (status) {
    case 400:
      return cursorSent
        ? invalidCursorError()
        : upstreamError("Microsoft Graph rejected the request (HTTP 400)");
    case 403:
      return new HandlerError({
        status: 403,
        code: SHAREPOINT_REFUSAL_CODE.accessDenied,
        message: "Microsoft denied access to this SharePoint resource",
      });
    case 404:
    case 410:
      return new HandlerError({
        status: 404,
        code: SHAREPOINT_REFUSAL_CODE.notFound,
        message: "The SharePoint site, library or item was not found",
      });
    case 429:
    case 503:
      return new HandlerError({
        status: 429,
        code: SHAREPOINT_REFUSAL_CODE.throttled,
        message: "Microsoft Graph is throttling requests",
        retryable: true,
        retryAfterMs: parseRetryAfterMs(retryAfter, retryAfterMaxMs),
      });
    default:
      return upstreamError(`Microsoft Graph returned HTTP ${status}`);
  }
};

/**
 * The cursor for the page after this one: Graph's `@odata.nextLink` query
 * string without the parameters `replayQuery` sets again from the route's own
 * first-page query, as unpadded base64url. Only the query string travels,
 * never the URL, so a client-supplied cursor is replayed against a path and
 * host this API chose and cannot steer the request elsewhere; base64url keeps
 * it to its unreserved characters in the client's URL. A next link with no
 * continuation left would drop the remaining pages silently, and one longer
 * than the listing's cursor admits could not be sent back, so both are
 * upstream errors.
 */
export const cursorFromNextLink = (
  nextLink: string | undefined,
  replayed: Readonly<Record<string, string>>,
  maxChars: number,
): Result<string | null, HandlerError<502>> => {
  if (nextLink === undefined) {
    return Result.ok(null);
  }
  const url = URL.parse(nextLink);
  const continuation = new URLSearchParams(url?.search ?? "");
  for (const key of Object.keys(replayed)) {
    continuation.delete(key);
  }
  if (url === null || continuation.size === 0) {
    return Result.err(
      upstreamError("Microsoft Graph returned an unusable next-page link"),
    );
  }
  const cursor = Buffer.from(continuation.toString()).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
  return cursor.length > maxChars
    ? Result.err(
        upstreamError(
          "Microsoft Graph returned a next-page token longer than a page link carries",
        ),
      )
    : Result.ok(cursor);
};

/**
 * The query for one page. A cursor carries Graph's continuation token, but
 * the parameters this API chose for the first page (`$top`, `$select`, the
 * search) are set again over it, so a client cursor cannot raise the page
 * size past the validated limit or change what is selected. A cursor whose
 * bytes are not UTF-8 was not issued here and is refused like one Graph
 * rejects.
 */
export const replayQuery = (
  cursor: string | null,
  query: Readonly<Record<string, string>>,
): Result<URLSearchParams, HandlerError<400>> => {
  const continuation =
    cursor === null
      ? Result.ok("")
      : Result.try(() =>
          CURSOR_DECODER.decode(Buffer.from(cursor, "base64url")),
        );
  if (Result.isError(continuation)) {
    return Result.err(invalidCursorError());
  }
  const params = new URLSearchParams(continuation.value);
  for (const [key, value] of Object.entries(query)) {
    params.set(key, value);
  }
  return Result.ok(params);
};

const CURSOR_DECODER = new TextDecoder("utf-8", { fatal: true });

type GraphJsonRequest = {
  graphAccess: GraphAccess;
  /** Path below the Graph base URL, segments already encoded. */
  path: string;
  query: URLSearchParams;
  /** Whether the query is a client cursor, so a 400 can name it. */
  cursorSent: boolean;
  retryAfterMaxMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

const readGraphJson = async (
  response: Response,
): Promise<Result<unknown, HandlerError<502>>> =>
  await Result.tryPromise({
    try: async (): Promise<unknown> =>
      await readBodyJsonWithIdleDeadline(response, {
        idleMs: GRAPH_FETCH_TIMEOUT_MS,
        maxBytes: GRAPH_JSON_MAX_BYTES,
      }),
    catch: (cause) =>
      upstreamError("Microsoft Graph returned an unreadable body", cause),
  });

/** What a 401 from Graph refuses: a sign-in that can be renewed, or the account. */
const UNAUTHORIZED = {
  signIn: "sign_in",
  account: SHAREPOINT_REFUSAL_CODE.accountRefused,
} as const;

const readUnauthorized = async (
  response: Response,
  attempt: "first" | "repeated",
): Promise<(typeof UNAUTHORIZED)[keyof typeof UNAUTHORIZED]> => {
  const read = await readGraphErrorCode(response);
  const graphErrorCode = read.type === "code" ? read.code : null;
  const refusal = isTokenAuthFailureCode(graphErrorCode)
    ? UNAUTHORIZED.signIn
    : UNAUTHORIZED.account;
  logger.warn("sharepoint.graph_unauthorized", {
    status: response.status,
    ...(graphErrorCode === null ? {} : { graphErrorCode }),
    refusal,
    attempt,
  });
  return refusal;
};

type GraphRequest = Omit<MicrosoftRequest, "permit"> & {
  graphAccess: GraphAccess;
};

/**
 * One request to Graph with the member's token, as it is valid now: the work
 * before this request may have outlasted the token it started with. When Graph
 * refuses the token, which leaves the request undone, the grant is renewed and
 * the request repeated, once. Graph refusing the renewed token too refuses the
 * account, which leaves the connection unmarked: connecting it again would
 * change nothing.
 */
const sendGraphRequest = async ({
  graphAccess: { permit, acquireToken },
  headers,
  ...request
}: GraphRequest): Promise<Result<Response, SharepointGraphError>> => {
  const send = async ({ accessToken }: UsableSharepointToken) =>
    (
      await sendMicrosoftRequest({
        ...request,
        permit,
        headers: { ...headers, Authorization: `Bearer ${accessToken}` },
      })
    ).mapError((cause) =>
      upstreamError("Failed to reach Microsoft Graph", cause),
    );
  const token = await acquireToken();
  if (Result.isError(token)) {
    return token;
  }
  const answer = await send(token.value);
  if (Result.isError(answer) || answer.value.status !== 401) {
    return answer;
  }
  if (
    (await readUnauthorized(answer.value, "first")) === UNAUTHORIZED.account
  ) {
    return Result.err(accountRefused());
  }
  const renewed = await acquireToken(token.value);
  if (Result.isError(renewed)) {
    return renewed;
  }
  const repeated = await send(renewed.value);
  if (Result.isError(repeated) || repeated.value.status !== 401) {
    return repeated;
  }
  await readUnauthorized(repeated.value, "repeated");
  return Result.err(accountRefused());
};

type GraphGet = {
  graphAccess: GraphAccess;
  path: string;
  query: URLSearchParams;
  /** The ETag last seen, for a caller that reads a 304 as an answer. */
  ifNoneMatch?: string | undefined;
  signal?: AbortSignal | undefined;
};

const sendGraphGet = async ({
  graphAccess,
  path,
  query,
  ifNoneMatch,
  signal,
}: GraphGet): Promise<Result<Response, SharepointGraphError>> => {
  const url = new URL(`${GRAPH_API_BASE_URL}${path}`);
  url.search = query.toString();
  return await sendGraphRequest({
    graphAccess,
    url,
    method: "GET",
    headers: {
      ...(ifNoneMatch === undefined ? {} : { "If-None-Match": ifNoneMatch }),
      Accept: "application/json",
    },
    redirect: ifNoneMatch === undefined ? "error" : "not-modified",
    maxBytes: GRAPH_JSON_MAX_BYTES,
    signal,
    timeout: { type: "headers", ms: GRAPH_FETCH_TIMEOUT_MS },
  });
};

type GraphPost = {
  graphAccess: GraphAccess;
  path: string;
  headers: Record<string, string>;
  json: unknown;
  signal?: AbortSignal | undefined;
};

/** One delegated Graph POST with a JSON body; the caller reads the answer. */
export const sendGraphPost = async ({
  graphAccess,
  path,
  headers,
  json,
  signal,
}: GraphPost): Promise<Result<Response, SharepointGraphError>> =>
  await sendGraphRequest({
    graphAccess,
    url: new URL(`${GRAPH_API_BASE_URL}${path}`),
    method: "POST",
    headers: {
      ...headers,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(json),
    redirect: "error",
    maxBytes: GRAPH_JSON_MAX_BYTES,
    signal,
    timeout: { type: "headers", ms: GRAPH_FETCH_TIMEOUT_MS },
  });

const refusalFromGraphResponse = async (
  response: Response,
  {
    retryAfterMaxMs,
    cursorSent,
  }: {
    retryAfterMaxMs: number;
    cursorSent: boolean;
  },
): Promise<GraphRequestError> => {
  // The error body is not read: the status and Retry-After decide.
  await Promise.allSettled([response.body?.cancel()]);
  return graphRefusal({
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    retryAfterMaxMs,
    cursorSent,
  });
};

/** One delegated Graph GET whose JSON body the caller validates. */
const getGraphJson = async ({
  graphAccess,
  path,
  query,
  cursorSent,
  retryAfterMaxMs,
  signal,
}: GraphJsonRequest): Promise<Result<unknown, SharepointGraphError>> => {
  const response = await sendGraphGet({ graphAccess, path, query, signal });
  if (Result.isError(response)) {
    return response;
  }
  if (!response.value.ok) {
    return Result.err(
      await refusalFromGraphResponse(response.value, {
        retryAfterMaxMs: retryAfterMaxMs ?? REQUEST_RETRY_AFTER_MAX_MS,
        cursorSent,
      }),
    );
  }

  return await readGraphJson(response.value);
};

type GraphListRequest<TSchema extends v.GenericSchema> = {
  graphAccess: GraphAccess;
  /** Path below the Graph base URL, segments already encoded. */
  path: string;
  /** First-page query; a cursor replaces it whole. */
  query: Record<string, string>;
  cursor: string | null;
  /** Which listing, for the longest cursor its route admits. */
  listing: keyof typeof SHAREPOINT_CURSOR_MAX_CHARS;
  itemSchema: TSchema;
};

type GraphListPage<TItem> = { items: TItem[]; nextCursor: string | null };

const listGraphPage = async <TSchema extends v.GenericSchema>({
  graphAccess,
  path,
  query,
  cursor,
  listing,
  itemSchema,
}: GraphListRequest<TSchema>): Promise<
  Result<GraphListPage<v.InferOutput<TSchema>>, SharepointGraphError>
> => {
  const pageQuery = replayQuery(cursor, query);
  if (Result.isError(pageQuery)) {
    return pageQuery;
  }
  const body = await getGraphJson({
    graphAccess,
    path,
    query: pageQuery.value,
    cursorSent: cursor !== null,
  });
  if (Result.isError(body)) {
    return body;
  }

  const parsed = v.safeParse(
    v.looseObject({
      value: v.array(itemSchema),
      "@odata.nextLink": v.optional(v.string()),
    }),
    body.value,
  );
  if (!parsed.success) {
    return Result.err(
      upstreamError("Microsoft Graph returned an unexpected response"),
    );
  }

  const nextCursor = cursorFromNextLink(
    parsed.output["@odata.nextLink"],
    query,
    SHAREPOINT_CURSOR_MAX_CHARS[listing],
  );
  if (Result.isError(nextCursor)) {
    return nextCursor;
  }
  return Result.ok({
    items: parsed.output.value,
    nextCursor: nextCursor.value,
  });
};

const graphSiteSchema = v.looseObject({
  id: v.string(),
  name: v.optional(v.string()),
  displayName: v.optional(v.string()),
  webUrl: v.optional(v.string()),
});

type SharepointSite = {
  id: string;
  name: string;
  webUrl: string | null;
};

const toSharepointSite = (
  site: v.InferOutput<typeof graphSiteSchema>,
): SharepointSite => ({
  id: site.id,
  name: site.displayName ?? site.name ?? site.id,
  webUrl: site.webUrl ?? null,
});

type SitesRequest = {
  graphAccess: GraphAccess;
  /** Free-text site search; `null` lists the sites the caller follows. */
  search: string | null;
  cursor: string | null;
};

/**
 * Sites the caller follows, or the sites a search finds. Neither Graph
 * endpoint documents a page-size parameter, so Graph picks the page size.
 */
export const listSharepointSites = async ({
  graphAccess,
  search,
  cursor,
}: SitesRequest): Promise<
  Result<GraphListPage<SharepointSite>, SharepointGraphError>
> => {
  const page = await listGraphPage({
    listing: "sites",
    graphAccess,
    path: search === null ? "/me/followedSites" : "/sites",
    query: search === null ? {} : { search },
    cursor,
    itemSchema: graphSiteSchema,
  });
  return page.map(({ items, nextCursor }) => ({
    items: items.map(toSharepointSite),
    nextCursor,
  }));
};

const graphDriveSchema = v.looseObject({
  id: v.string(),
  name: v.optional(v.string()),
  driveType: v.optional(v.string()),
  webUrl: v.optional(v.string()),
});

type SharepointDrive = {
  id: string;
  name: string;
  /** Graph's `driveType`: `personal`, `business` or `documentLibrary`. */
  driveType: string | null;
  webUrl: string | null;
};

const toSharepointDrive = (
  drive: v.InferOutput<typeof graphDriveSchema>,
): SharepointDrive => ({
  id: drive.id,
  name: drive.name ?? drive.id,
  driveType: drive.driveType ?? null,
  webUrl: drive.webUrl ?? null,
});

type DrivesRequest = {
  graphAccess: GraphAccess;
  /** A site's document libraries; `null` lists the caller's own drives. */
  siteId: string | null;
  cursor: string | null;
  limit: number;
};

export const listSharepointDrives = async ({
  graphAccess,
  siteId,
  cursor,
  limit,
}: DrivesRequest): Promise<
  Result<Page<SharepointDrive>, SharepointGraphError>
> => {
  const page = await listGraphPage({
    listing: "drives",
    graphAccess,
    path:
      siteId === null
        ? "/me/drives"
        : `/sites/${encodeURIComponent(siteId)}/drives`,
    query: { $top: String(limit), $select: "id,name,driveType,webUrl" },
    cursor,
    itemSchema: graphDriveSchema,
  });
  return page.map(({ items, nextCursor }) => ({
    items: items.map(toSharepointDrive),
    nextCursor,
    limit,
  }));
};

const graphDriveItemSchema = v.looseObject({
  id: v.string(),
  name: v.optional(v.string()),
  webUrl: v.optional(v.string()),
  eTag: v.optional(v.string()),
  cTag: v.optional(v.string()),
  size: v.optional(v.number()),
  lastModifiedDateTime: v.optional(v.string()),
  folder: v.optional(v.looseObject({})),
  file: v.optional(v.looseObject({ mimeType: v.optional(v.string()) })),
  parentReference: v.optional(
    v.looseObject({
      driveId: v.optional(v.string()),
      id: v.optional(v.string()),
    }),
  ),
});

export type GraphDriveItem = v.InferOutput<typeof graphDriveItemSchema>;

export type SharepointDriveItem = {
  id: string;
  driveId: string;
  name: string;
  kind: SharepointItemKind;
  size: number | null;
  mimeType: string | null;
  lastModifiedAt: string | null;
  webUrl: string | null;
  eTag: string | null;
};

const itemKind = (item: GraphDriveItem): SharepointItemKind => {
  if (item.folder !== undefined) {
    return SHAREPOINT_ITEM_KIND.folder;
  }
  return item.file === undefined
    ? SHAREPOINT_ITEM_KIND.other
    : SHAREPOINT_ITEM_KIND.file;
};

/** `driveId` is the drive that was listed when Graph omits the parent. */
export const toSharepointDriveItem = (
  item: GraphDriveItem,
  driveId: string,
): SharepointDriveItem => ({
  id: item.id,
  driveId: item.parentReference?.driveId ?? driveId,
  name: item.name ?? item.id,
  kind: itemKind(item),
  size: item.size ?? null,
  mimeType: item.file?.mimeType ?? null,
  lastModifiedAt: item.lastModifiedDateTime ?? null,
  webUrl: item.webUrl ?? null,
  eTag: item.eTag ?? null,
});

const drivePathOf = (driveId: string): string =>
  `/drives/${encodeURIComponent(driveId)}`;

const DRIVE_ITEM_SELECT =
  "id,name,size,webUrl,eTag,lastModifiedDateTime,file,folder,package,parentReference";
/** One item's read adds the content tag, which a listing does not return. */
const DRIVE_FILE_SELECT = `${DRIVE_ITEM_SELECT},cTag`;

type ChildrenRequest = {
  graphAccess: GraphAccess;
  driveId: string;
  /** A folder's item id, or {@link SHAREPOINT_ROOT_ITEM_ID}. */
  itemId: string;
  cursor: string | null;
  limit: number;
};

export const listSharepointChildren = async ({
  graphAccess,
  driveId,
  itemId,
  cursor,
  limit,
}: ChildrenRequest): Promise<
  Result<Page<SharepointDriveItem>, SharepointGraphError>
> => {
  const drivePath = drivePathOf(driveId);
  const page = await listGraphPage({
    listing: "children",
    graphAccess,
    path:
      itemId === SHAREPOINT_ROOT_ITEM_ID
        ? `${drivePath}/root/children`
        : `${drivePath}/items/${encodeURIComponent(itemId)}/children`,
    query: { $top: String(limit), $select: DRIVE_ITEM_SELECT },
    cursor,
    itemSchema: graphDriveItemSchema,
  });
  return page.map(({ items, nextCursor }) => ({
    items: items.map((item) => toSharepointDriveItem(item, driveId)),
    nextCursor,
    limit,
  }));
};

type DriveItemRequest = {
  graphAccess: GraphAccess;
  driveId: string;
  itemId: string;
};

/**
 * One drive item, with the tag that changes only with its content and the
 * folder holding it (null for a drive's root).
 */
export type SharepointDriveFile = SharepointDriveItem & {
  cTag: string | null;
  parentItemId: string | null;
};

const parseDriveFile = (
  body: unknown,
  driveId: string,
): Result<SharepointDriveFile, HandlerError<502>> => {
  const parsed = v.safeParse(graphDriveItemSchema, body);
  if (!parsed.success) {
    return Result.err(
      upstreamError("Microsoft Graph returned an unexpected drive item"),
    );
  }
  return Result.ok({
    ...toSharepointDriveItem(parsed.output, driveId),
    cTag: parsed.output.cTag ?? null,
    parentItemId: parsed.output.parentReference?.id ?? null,
  });
};

/** Path of one drive item below the Graph base URL. */
export const driveItemPathOf = ({
  driveId,
  itemId,
}: {
  driveId: string;
  itemId: string;
}): string => `${drivePathOf(driveId)}/items/${encodeURIComponent(itemId)}`;

export type DriveChild = {
  driveId: string;
  /** A folder's item id, or {@link SHAREPOINT_ROOT_ITEM_ID}. */
  parentItemId: string;
  /** A name `checkSharepointFileName` accepts. */
  fileName: string;
};

/**
 * Path of the item named `fileName` in a folder, below the Graph base URL;
 * Graph closes such a path with `:` before a further segment.
 */
export const driveChildPathOf = ({
  driveId,
  parentItemId,
  fileName,
}: DriveChild): string =>
  `${
    parentItemId === SHAREPOINT_ROOT_ITEM_ID
      ? `${drivePathOf(driveId)}/root`
      : driveItemPathOf({ driveId, itemId: parentItemId })
  }:/${encodeURIComponent(fileName)}:`;

/** The item named `fileName` in a folder, if there is one. */
export const getSharepointChildByName = async ({
  graphAccess,
  ...child
}: DriveChild & { graphAccess: GraphAccess }): Promise<
  Result<SharepointDriveFile, SharepointGraphError>
> => {
  const body = await getGraphJson({
    graphAccess,
    path: driveChildPathOf(child),
    query: new URLSearchParams({ $select: DRIVE_FILE_SELECT }),
    cursorSent: false,
  });
  return body.andThen((value) => parseDriveFile(value, child.driveId));
};

/**
 * Failures that end a batch of item reads rather than one item, because they
 * apply to every further request: the access is gone, or Graph throttles.
 */
export const endsSharepointBatch = (
  error: SharepointGraphError,
): error is GraphAccessRefused | HandlerError<429> =>
  GraphAccessRefused.is(error) || error.status === 429;

/** One drive item's current metadata, as the caller may see it. */
export const getSharepointDriveItem = async (
  request: DriveItemRequest & {
    retryAfterMaxMs?: number | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<Result<SharepointDriveFile, SharepointGraphError>> => {
  const body = await getGraphJson({
    graphAccess: request.graphAccess,
    path: driveItemPathOf(request),
    query: new URLSearchParams({ $select: DRIVE_FILE_SELECT }),
    cursorSent: false,
    retryAfterMaxMs: request.retryAfterMaxMs,
    signal: request.signal,
  });
  return body.andThen((value) => parseDriveFile(value, request.driveId));
};

export const DRIVE_ITEM_READ = {
  notModified: "not_modified",
  current: "current",
} as const;

/** What a conditional read of one drive item found. */
export type ConditionalDriveItemRead =
  | { type: typeof DRIVE_ITEM_READ.notModified }
  | { type: typeof DRIVE_ITEM_READ.current; item: SharepointDriveFile };

type ConditionalDriveItemRequest = DriveItemRequest & {
  /** The ETag last seen; Graph answers 304 while the item still carries it. */
  ifNoneMatch: string | null;
  retryAfterMaxMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

/**
 * One drive item, read only if it changed since `ifNoneMatch`. For the
 * background check, which reschedules on throttling instead of waiting, so
 * a refusal carries Graph's `Retry-After` up to
 * {@link BACKGROUND_RETRY_AFTER_MAX_MS}.
 */
export const getSharepointDriveItemIfChanged = async ({
  ifNoneMatch,
  signal,
  ...request
}: ConditionalDriveItemRequest): Promise<
  Result<ConditionalDriveItemRead, SharepointGraphError>
> => {
  const response = await sendGraphGet({
    graphAccess: request.graphAccess,
    path: driveItemPathOf(request),
    query: new URLSearchParams({ $select: DRIVE_FILE_SELECT }),
    ifNoneMatch: ifNoneMatch ?? undefined,
    signal,
  });
  if (Result.isError(response)) {
    return response;
  }
  if (response.value.status === 304) {
    await Promise.allSettled([response.value.body?.cancel()]);
    return Result.ok({ type: DRIVE_ITEM_READ.notModified });
  }
  if (!response.value.ok) {
    return Result.err(
      await refusalFromGraphResponse(response.value, {
        retryAfterMaxMs:
          request.retryAfterMaxMs ?? BACKGROUND_RETRY_AFTER_MAX_MS,
        cursorSent: false,
      }),
    );
  }
  const body = await readGraphJson(response.value);
  return body
    .andThen((value) => parseDriveFile(value, request.driveId))
    .map((item) => ({ type: DRIVE_ITEM_READ.current, item }));
};

const GRAPH_DOWNLOAD_TIMEOUT_MS = 30_000;

/**
 * Hosts Microsoft serves pre-authenticated drive downloads and upload
 * sessions from: SharePoint and OneDrive for work or school, and personal
 * OneDrive.
 */
const FILE_HOST_SUFFIXES = [".sharepoint.com", ".1drv.com"] as const;

/**
 * A pre-authenticated Graph link this API follows, a download redirect or an
 * upload session: HTTPS on a Microsoft file host, without credentials.
 */
export const isSharepointFileHostUrl = (url: URL): boolean =>
  url.protocol === "https:" &&
  url.port === "" &&
  url.username === "" &&
  url.password === "" &&
  FILE_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix));

type FileHostRequest = {
  permit: ThirdPartyOutboundPermit;
  method: "GET" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  /** The most the caller reads of the answer. */
  maxBytes: number;
  body?: Uint8Array;
  signal?: AbortSignal | undefined;
  timeout: { type: "headers"; ms: number };
};

/**
 * One request to a pre-authenticated link Graph handed out. The link carries
 * the grant, so the bearer token is never sent; redirects are refused. A
 * failure to reach the host comes back as its cause.
 */
export const fetchSharepointFileHost = async (
  url: URL,
  { headers = {}, ...request }: FileHostRequest,
): Promise<Result<Response, unknown>> => {
  if (!isSharepointFileHostUrl(url)) {
    return panic(
      "A pre-authenticated SharePoint link must be HTTPS on a Microsoft file host",
    );
  }
  return await sendMicrosoftRequest({
    ...request,
    url,
    headers,
    redirect: "error",
  });
};

type DownloadRequest = DriveItemRequest & {
  /** The largest file accepted; a longer body fails rather than truncates. */
  maxBytes: number;
  retryAfterMaxMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

/**
 * A drive item's bytes. Graph answers `/content` with a redirect to a
 * short-lived pre-authenticated URL on a Microsoft file host; it is followed
 * by hand, only to such a host and without the bearer token, so the token
 * never leaves Graph's own host.
 */
export const downloadSharepointFile = async ({
  graphAccess,
  driveId,
  itemId,
  maxBytes,
  retryAfterMaxMs,
  signal,
}: DownloadRequest): Promise<Result<Uint8Array, SharepointGraphError>> => {
  const contentUrl = new URL(
    `${GRAPH_API_BASE_URL}${drivePathOf(driveId)}/items/${encodeURIComponent(itemId)}/content`,
  );
  const first = await sendGraphRequest({
    graphAccess,
    url: contentUrl,
    method: "GET",
    headers: {},
    redirect: "manual",
    maxBytes,
    signal,
    timeout: { type: "headers", ms: GRAPH_DOWNLOAD_TIMEOUT_MS },
  });
  if (Result.isError(first)) {
    return first;
  }

  let response = first.value;
  let redirected = false;
  if (isRedirectStatus(response.status)) {
    await Promise.allSettled([response.body?.cancel()]);
    const location = URL.parse(response.headers.get("location") ?? "");
    if (location === null || !isSharepointFileHostUrl(location)) {
      return Result.err(
        upstreamError("Microsoft Graph returned an unusable download link"),
      );
    }
    const downloaded = (
      await fetchSharepointFileHost(location, {
        permit: graphAccess.permit,
        method: "GET",
        maxBytes,
        signal,
        timeout: { type: "headers", ms: GRAPH_DOWNLOAD_TIMEOUT_MS },
      })
    ).mapError((cause) =>
      upstreamError("Failed to download the SharePoint file", cause),
    );
    if (Result.isError(downloaded)) {
      return downloaded;
    }
    response = downloaded.value;
    redirected = true;
  }

  if (!response.ok) {
    // The file host answers for a short-lived pre-authenticated link, not
    // for the stored grant: its refusal fails this file, never the grant.
    if (redirected && (response.status === 401 || response.status === 403)) {
      await Promise.allSettled([response.body?.cancel()]);
      return Result.err(
        upstreamError(
          `The SharePoint download link was refused (HTTP ${response.status})`,
        ),
      );
    }
    return Result.err(
      await refusalFromGraphResponse(response, {
        retryAfterMaxMs: retryAfterMaxMs ?? REQUEST_RETRY_AFTER_MAX_MS,
        cursorSent: false,
      }),
    );
  }
  return await Result.tryPromise({
    try: async () =>
      await readBodyWithIdleDeadline(response, {
        idleMs: GRAPH_DOWNLOAD_TIMEOUT_MS,
        maxBytes,
      }),
    catch: (cause) =>
      BodyByteLimitError.is(cause) || isOutboundResponseTooLarge(cause)
        ? new HandlerError({
            status: 413,
            code: SHAREPOINT_REFUSAL_CODE.fileTooLarge,
            message: "The file exceeds the document size limit",
          })
        : upstreamError("Failed to read the SharePoint file", cause),
  });
};

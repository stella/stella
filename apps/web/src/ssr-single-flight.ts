import { panic } from "better-result";
import { isbot } from "isbot";

import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";

import { isAnonymousRequest } from "@/anonymous-request";
import { pageReaderBudgetOf } from "@/lib/account/page-reader.logic";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";
import { ANONYMOUS_DOCUMENT_CACHE_CONTROL } from "@/route-response-policy";
import { coalesceSsrRefusalLog, refusedRenderResponse } from "@/ssr-admission";
import { SSR_BUSY_CAUSE } from "@/ssr-busy";
import { isSsrDocumentRequest } from "@/ssr-request";
import { runSharedRender } from "@/ssr-shared-render.server";
import type { SharedRender } from "@/ssr-shared-render.server";

/**
 * One render for a burst of identical anonymous public documents.
 *
 * A client may ask for the same public page several times at once, from
 * places a shared cache cannot collapse. Each request would render the whole
 * document again. Requests that carry no credentials and name the same
 * document share one render (a "flight"): the first request leads it, the
 * others wait for its bytes, and for a few seconds after it completes a
 * request for the same document is answered from them.
 *
 * A request joins only when it has no cookie and no authorization header, is
 * a GET for a document on a public path, and matches the flight's host,
 * address, language and render variant. A response reaches a waiter only
 * when it has no `Set-Cookie` and no `Vary` on anything the key leaves out,
 * and is one of two kinds:
 *
 * - A complete 200 with the anonymous shared-cache policy: what a shared
 *   cache may already store. Its waiters receive it, and it answers the same
 *   request for a few seconds. Any other 2xx, a private or no-store 200
 *   included, is never shared.
 * - A redirect or client error that depends only on the address (301, 302,
 *   303, 307, 308, 400, 404, 410). Only this render's concurrent waiters
 *   receive it, and it is never kept. The server marks every answer that is
 *   not a 2xx private and no-store; that is about edge caching, not about the
 *   viewer, so it does not stop these from reaching the waiters.
 *
 * Otherwise the waiters are answered 503 with Retry-After at once: a render
 * that failed, was cut short, ran over the byte cap or answered something
 * else would answer the same way again, and repeating it for every waiter is
 * what overload must never do. A request that arrives after the flight ended
 * leads a new one.
 *
 * One answer is the leader's alone, whatever its status: the API refused one of
 * its reads because that reader is over their own limit, so the page fails or
 * lacks a part. No shared cache may store it: a page that one could store is
 * complete before it is sent. Every waiter of the same reader is refused with
 * 429 at once. The other readers share one more render, led by the first of
 * them; after `MAX_REFUSED_LEADERS` readers over their limits the rest are
 * answered 503.
 */

export type SingleFlightLimits = {
  /** The most bytes a flight keeps for its waiters. */
  maxBufferBytes: number;
  /** How long a completed document answers the same request. */
  tailMs: number;
  /** The most bytes completed documents keep together. */
  maxTailBytes: number;
  /** The most requests that wait on one flight. */
  maxWaiters: number;
};

export const DEFAULT_SINGLE_FLIGHT_LIMITS: SingleFlightLimits = {
  maxBufferBytes: 16 * 1024 * 1024,
  tailMs: 5000,
  maxTailBytes: 32 * 1024 * 1024,
  maxWaiters: 64,
};

// The request inputs an anonymous document's render reads, and the ones a
// shared cache keys it by (`Vary: Accept-Language, Cookie`; no cookie here).
const SHARED_VARY: readonly string[] = ["accept-language", "cookie"];

/** The flight a request may share, or null when it must render on its own. */
const shareKeyFor = (request: Request): string | null => {
  if (request.method !== "GET" || !isAnonymousRequest(request)) {
    return null;
  }
  const url = new URL(request.url);
  if (!isPublicSsrPath(url.pathname) || !isSsrDocumentRequest(request)) {
    return null;
  }
  return JSON.stringify([
    request.headers.get("host") ?? url.host,
    url.host,
    `${url.pathname}${url.search}`,
    "document",
    request.headers.get("accept-language") ?? "",
    isbot(request.headers.get("user-agent")) ? "bot" : "viewer",
  ]);
};

/**
 * How a response may reach other viewers of its key: `keep` (a complete
 * shared-cacheable 200, which its waiters receive and which answers the same
 * request for a few seconds), `waiters` (an allowlisted redirect or client
 * error, which only the waiters of this render receive), or `none`.
 */
type ResponseSharing = "keep" | "waiters" | "none";

// The answers that depend only on the address, never on the request's own
// conditions or on how busy anything is: permanent and temporary redirects,
// a malformed address, a missing or removed document. A 304, 206, 412 or 416
// answers the request's conditional or range headers, a 429 is a refusal
// that a waiter did not earn, and a 499 is about the leader's connection;
// none of them, nor any status not listed, is shared.
const WAITER_STATUSES: readonly number[] = [
  301, 302, 303, 307, 308, 400, 404, 410,
];

const responseSharing = (response: Response): ResponseSharing => {
  const vary = response.headers.get("vary");
  const varies =
    vary
      ?.split(",")
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== "")
      .some((name) => !SHARED_VARY.includes(name)) ?? false;
  if (response.headers.has("set-cookie") || varies) {
    return "none";
  }
  if (
    response.status === 200 &&
    response.body !== null &&
    response.headers.get("cache-control") === ANONYMOUS_DOCUMENT_CACHE_CONTROL
  ) {
    return "keep";
  }
  return WAITER_STATUSES.includes(response.status) ? "waiters" : "none";
};

type SharedDocument = {
  /** When the document stops answering new requests (on `now`). */
  expiresAt: number;
  status: number;
  statusText: string;
  headers: Headers;
  bytes: Uint8Array<ArrayBuffer>;
};

type FlightOutcome =
  | { type: "shared"; document: SharedDocument; keep: boolean }
  | { type: "refused" }
  /** Only the leader's own limit was reached; other readers try again. */
  | { type: "leader-refused"; readers: RefusedReaders };

/** The leaders refused for their own limit, with the `Retry-After` of each. */
type RefusedReaders = ReadonlyMap<string | null, string>;

/** So many readers over their limits end the attempts for the others too. */
const MAX_REFUSED_LEADERS = 3;

type Flight = {
  waiters: number;
  outcome: Promise<FlightOutcome>;
};

type SingleFlightState = {
  flights: number;
  waiters: number;
  tailDocuments: number;
  tailBytes: number;
};

export type SingleFlight = {
  state: () => SingleFlightState;
  /**
   * Answers `request`, sharing a render with identical requests where it
   * may. `render` renders one request through the admission. A request that
   * cannot share renders through it on its own; one that waited on a flight
   * whose response cannot be shared is refused.
   */
  serve: (
    request: Request,
    render: (request: Request) => Promise<Response>,
  ) => Promise<Response>;
};

type CreateSingleFlightOptions = {
  limits?: SingleFlightLimits | undefined;
  /** Milliseconds on a monotonic clock. */
  now: () => number;
  onRefused?: (reason: SharedRenderRefusal) => void;
  /** Whose limit a page's reads count against; `null` for the web server's. */
  readerOf?: (request: Request) => string | null;
};

/** What a request brings into a flight, and the leaders refused before it. */
type Joining = {
  key: string;
  request: Request;
  render: (request: Request) => Promise<Response>;
  earlier: RefusedReaders;
};

const SHARED_RENDER_REFUSAL = {
  OUTCOME_UNSHAREABLE: "outcome-unshareable",
  READER_LIMIT: "reader-limit",
  WAITER_LIMIT: "waiter-limit",
} as const;
type SharedRenderRefusal =
  (typeof SHARED_RENDER_REFUSAL)[keyof typeof SHARED_RENDER_REFUSAL];

type SharedRenderRefusalLogOptions = {
  intervalMs: number;
  schedule: ScheduleTimeout;
  writeDiagnostic: (line: string) => void;
};

/** Counts refusals without retaining request keys or viewer information. */
export const createSharedRenderRefusalLog = ({
  intervalMs,
  schedule,
  writeDiagnostic,
}: SharedRenderRefusalLogOptions) => {
  let unshareableOutcomes = 0;
  let readerLimit = 0;
  let waiterLimit = 0;
  const record = coalesceSsrRefusalLog({
    intervalMs,
    schedule,
    flush: () => {
      const refused = unshareableOutcomes + readerLimit + waiterLimit;
      if (refused === 0) {
        return false;
      }
      writeDiagnostic(
        `${JSON.stringify({
          severity: "WARNING",
          message: "ssr.shared_render_refused",
          cause: SSR_BUSY_CAUSE.SHARED_RENDER,
          refused,
          unshareableOutcomes,
          readerLimit,
          waiterLimit,
        })}\n`,
      );
      unshareableOutcomes = 0;
      readerLimit = 0;
      waiterLimit = 0;
      return true;
    },
  });
  return (reason: SharedRenderRefusal) => {
    switch (reason) {
      case SHARED_RENDER_REFUSAL.OUTCOME_UNSHAREABLE:
        unshareableOutcomes += 1;
        break;
      case SHARED_RENDER_REFUSAL.READER_LIMIT:
        readerLimit += 1;
        break;
      case SHARED_RENDER_REFUSAL.WAITER_LIMIT:
        waiterLimit += 1;
        break;
      default:
        reason satisfies never;
        panic(`Unhandled shared render refusal: ${String(reason)}`);
    }
    record();
  };
};

const responseFrom = (
  document: SharedDocument,
  ageSeconds: number,
): Response => {
  const headers = new Headers(document.headers);
  if (ageSeconds > 0) {
    headers.set("Age", String(ageSeconds));
  }
  return new Response(document.bytes, {
    status: document.status,
    statusText: document.statusText,
    headers,
  });
};

const READER_LIMIT_STATUS = 429;

/** The page as its refused leader sees it: a failed one says whose limit. */
const refusedLeaderAnswer = (
  response: Response,
  retryAfter: string,
): Response => {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  if (response.status < 500) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  headers.set("Retry-After", retryAfter);
  return new Response(response.body, { status: READER_LIMIT_STATUS, headers });
};

/** The answer to a request whose reader's own limit was just reached. */
const refusedReaderResponse = (retryAfter: string): Response =>
  new Response("Too many requests, retry later.\n", {
    status: READER_LIMIT_STATUS,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "Retry-After": retryAfter,
    },
  });

// A redirect may have no body; its waiters receive the same empty one.
const emptyBody = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });

const joinChunks = (chunks: readonly Uint8Array[], size: number) => {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

// Complete shareable documents by key, for the few seconds they answer the
// same request. They expire on read and on every new entry, so no timer
// outlives the request that stored one; the oldest go first past the cap.
const createCompletedDocuments = (
  limits: SingleFlightLimits,
  now: () => number,
) => {
  const documents = new Map<string, SharedDocument>();
  let total = 0;
  const forget = (key: string, document: SharedDocument) => {
    if (documents.get(key) === document) {
      documents.delete(key);
      total -= document.bytes.byteLength;
    }
  };
  const sweep = () => {
    const at = now();
    for (const [key, document] of documents) {
      if (document.expiresAt <= at) {
        forget(key, document);
      }
    }
  };
  return {
    size: () => documents.size,
    bytes: () => total,
    get: (key: string) => {
      sweep();
      return documents.get(key);
    },
    keep: (key: string, document: SharedDocument) => {
      const size = document.bytes.byteLength;
      if (size > limits.maxTailBytes) {
        return;
      }
      sweep();
      const previous = documents.get(key);
      if (previous !== undefined) {
        forget(key, previous);
      }
      // Oldest first: a Map iterates in insertion order.
      for (const [oldKey, oldDocument] of documents) {
        if (total + size <= limits.maxTailBytes) {
          break;
        }
        forget(oldKey, oldDocument);
      }
      documents.set(key, document);
      total += size;
    },
  };
};

// Reads the flight's copy of the body for its waiters, up to the cap; a
// document over it is never handed out in part.
const createCollector =
  (limits: SingleFlightLimits, now: () => number) =>
  async (
    body: ReadableStream<Uint8Array> | null,
    response: Response,
    keepIt: boolean,
  ): Promise<FlightOutcome> => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of body ?? emptyBody()) {
      size += chunk.byteLength;
      if (size > limits.maxBufferBytes) {
        // Leaving the loop cancels this copy; the leader's copy goes on.
        return { type: "refused" };
      }
      chunks.push(chunk);
    }
    return {
      type: "shared",
      keep: keepIt,
      document: {
        expiresAt: now() + limits.tailMs,
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
        bytes: joinChunks(chunks, size),
      },
    };
  };

export const createSingleFlight = ({
  limits = DEFAULT_SINGLE_FLIGHT_LIMITS,
  now,
  onRefused,
  readerOf = ({ headers }) => pageReaderBudgetOf(headers),
}: CreateSingleFlightOptions): SingleFlight => {
  const flights = new Map<string, Flight>();
  // Each flight's check that ends its render once nobody is left.
  const flightControls = new WeakMap<Flight, () => void>();
  const tail = createCompletedDocuments(limits, now);
  const collect = createCollector(limits, now);
  const refuse = (reason: SharedRenderRefusal) => {
    onRefused?.(reason);
    return refusedRenderResponse(SSR_BUSY_CAUSE.SHARED_RENDER);
  };

  const lead = async ({
    key,
    request,
    render,
    earlier,
  }: Joining): Promise<Response> => {
    // The render belongs to the flight, not to the first viewer: it stops
    // only when every viewer of the flight has left.
    const controller = new AbortController();
    const outcome = Promise.withResolvers<FlightOutcome>();
    const flight: Flight = { waiters: 0, outcome: outcome.promise };
    flights.set(key, flight);
    let leaderPresent = true;
    let settled = false;
    const reads: SharedRender = { leaderRetryAfter: null };
    const settle = (rendersTo: FlightOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      // Whatever a render shows without what its leader was refused, a page
      // with a part missing included, is the leader's alone.
      const value: FlightOutcome =
        reads.leaderRetryAfter === null
          ? rendersTo
          : {
              type: "leader-refused",
              readers: new Map([
                ...earlier,
                [readerOf(request), reads.leaderRetryAfter],
              ]),
            };
      if (flights.get(key) === flight) {
        flights.delete(key);
      }
      if (value.type === "shared" && value.keep) {
        tail.keep(key, value.document);
      }
      outcome.resolve(value);
    };
    const abandonIfEmpty = () => {
      if (!leaderPresent && flight.waiters === 0) {
        // An abandoned render is ending; a request that arrives now leads a
        // new one instead of joining it.
        if (flights.get(key) === flight) {
          flights.delete(key);
        }
        controller.abort(request.signal.reason);
      }
    };
    flightControls.set(flight, abandonIfEmpty);
    const onLeaderGone = () => {
      leaderPresent = false;
      abandonIfEmpty();
    };
    request.signal.addEventListener("abort", onLeaderGone, { once: true });
    if (request.signal.aborted) {
      onLeaderGone();
    }

    const shared = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      signal: controller.signal,
    });
    const rendering = runSharedRender(reads, async () => await render(shared));
    // A render that fails refuses its waiters; the leader still receives the
    // failure by awaiting it below.
    rendering.catch((_renderError: unknown) => {
      settle({ type: "refused" });
    });
    const rendered = await rendering;
    if (reads.leaderRetryAfter !== null) {
      settle({ type: "refused" });
      return refusedLeaderAnswer(rendered, reads.leaderRetryAfter);
    }
    const sharing = responseSharing(rendered);
    if (sharing === "none") {
      // This response is the leader's alone.
      settle({ type: "refused" });
      return rendered;
    }
    if (rendered.body === null) {
      // An answer without a body (a redirect): its waiters receive the same.
      collect(null, rendered, false)
        .then(settle)
        .catch((_collectError: unknown) => {
          settle({ type: "refused" });
        });
      return rendered;
    }
    const [own, copy] = rendered.body.tee();
    collect(copy, rendered, sharing === "keep")
      .then(settle)
      .catch((_collectError: unknown) => {
        // The render ended early (aborted or failed): nothing to share.
        settle({ type: "refused" });
      });
    return new Response(own, {
      status: rendered.status,
      statusText: rendered.statusText,
      headers: rendered.headers,
    });
  };

  const wait = async (flight: Flight, joining: Joining): Promise<Response> => {
    const { request } = joining;
    // A viewer gone before it joined never counts as present.
    if (request.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    flight.waiters += 1;
    let present = true;
    const isPresent = () => present;
    const leave = () => {
      if (!present) {
        return;
      }
      present = false;
      flight.waiters -= 1;
      flightControls.get(flight)?.();
    };
    request.signal.addEventListener("abort", leave, { once: true });
    const outcome = await flight.outcome;
    request.signal.removeEventListener("abort", leave);
    if (!isPresent()) {
      // The viewer left while waiting; nobody reads this answer.
      return new Response(null, { status: 499 });
    }
    leave();
    switch (outcome.type) {
      case "shared":
        return responseFrom(outcome.document, 0);
      case "refused":
        return refuse(SHARED_RENDER_REFUSAL.OUTCOME_UNSHAREABLE);
      case "leader-refused":
        return await joinAfterRefusal(joining, outcome.readers);
      default:
        outcome satisfies never;
        return panic(`Unhandled flight outcome: ${String(outcome)}`);
    }
  };

  // Leads the key's flight, or waits on the one there is.
  const join = async (joining: Joining): Promise<Response> => {
    const flight = flights.get(joining.key);
    if (flight === undefined) {
      return await lead(joining);
    }
    if (flight.waiters >= limits.maxWaiters) {
      return refuse(SHARED_RENDER_REFUSAL.WAITER_LIMIT);
    }
    return await wait(flight, joining);
  };

  // A waiter whose leader was over their own limit. A refused reader is
  // refused here too, so the next leader is always another reader.
  const joinAfterRefusal = async (
    { earlier, ...joining }: Joining,
    readers: RefusedReaders,
  ): Promise<Response> => {
    const refused = new Map([...earlier, ...readers]);
    const retryAfter = refused.get(readerOf(joining.request));
    if (retryAfter !== undefined) {
      onRefused?.(SHARED_RENDER_REFUSAL.READER_LIMIT);
      return refusedReaderResponse(retryAfter);
    }
    return refused.size >= MAX_REFUSED_LEADERS
      ? refuse(SHARED_RENDER_REFUSAL.OUTCOME_UNSHAREABLE)
      : await join({ ...joining, earlier: refused });
  };

  return {
    state: () => ({
      flights: flights.size,
      waiters: [...flights.values()].reduce(
        (sum, flight) => sum + flight.waiters,
        0,
      ),
      tailDocuments: tail.size(),
      tailBytes: tail.bytes(),
    }),
    serve: async (request, render) => {
      const key = shareKeyFor(request);
      if (key === null) {
        return await render(request);
      }
      const completed = tail.get(key);
      if (completed !== undefined) {
        const completedAt = completed.expiresAt - limits.tailMs;
        return responseFrom(
          completed,
          Math.floor(Math.max(0, now() - completedAt) / 1000),
        );
      }
      return await join({ key, request, render, earlier: new Map() });
    },
  };
};

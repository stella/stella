import { isbot } from "isbot";

import { isAnonymousRequest } from "@/anonymous-request";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";
import { ANONYMOUS_DOCUMENT_CACHE_CONTROL } from "@/route-response-policy";
import { refusedRenderResponse } from "@/ssr-admission";
import { isSsrDocumentRequest } from "@/ssr-request";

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
 * Only what a shared cache may already store is shared. A request joins only
 * when it has no cookie and no authorization header, is a GET for a document
 * on a public path, and matches the flight's host, address, language and
 * render variant; a response reaches a waiter only when it is a complete 200
 * with the anonymous shared-cache policy, no `Set-Cookie` and no `Vary` on
 * anything the key leaves out. Otherwise the waiters are answered 503 with
 * Retry-After at once: a render that failed, was cut short or ran over the
 * byte cap would fail the same way again, and repeating it for every waiter
 * is what overload must never do. A request that arrives after the flight
 * ended leads a new one.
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
const SHARED_VARY = new Set(["accept-language", "cookie"]);

/** The flight a request may share, or null when it must render on its own. */
export const shareKeyFor = (request: Request): string | null => {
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

/** Whether every viewer of the key may receive this response as it is. */
export const isShareableResponse = (response: Response): boolean => {
  if (
    response.status !== 200 ||
    response.body === null ||
    response.headers.has("set-cookie") ||
    response.headers.get("cache-control") !== ANONYMOUS_DOCUMENT_CACHE_CONTROL
  ) {
    return false;
  }
  const vary = response.headers.get("vary");
  return (
    vary === null ||
    vary
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== "")
      .every((name) => SHARED_VARY.has(name))
  );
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
  { type: "shared"; document: SharedDocument } | { type: "refused" };

type Flight = {
  waiters: number;
  outcome: Promise<FlightOutcome>;
};

export type SingleFlightState = {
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

const joinChunks = (chunks: readonly Uint8Array[], size: number) => {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

export const createSingleFlight = ({
  limits = DEFAULT_SINGLE_FLIGHT_LIMITS,
  now,
}: CreateSingleFlightOptions): SingleFlight => {
  const flights = new Map<string, Flight>();
  // Each flight's check that ends its render once nobody is left.
  const flightControls = new WeakMap<Flight, () => void>();
  const tail = new Map<string, SharedDocument>();
  let tailBytes = 0;

  const forget = (key: string, document: SharedDocument) => {
    if (tail.get(key) === document) {
      tail.delete(key);
      tailBytes -= document.bytes.byteLength;
    }
  };

  const keep = (key: string, document: SharedDocument) => {
    const size = document.bytes.byteLength;
    if (size > limits.maxTailBytes) {
      return;
    }
    sweep();
    const previous = tail.get(key);
    if (previous !== undefined) {
      forget(key, previous);
    }
    // Oldest first: a Map iterates in insertion order.
    for (const [oldKey, oldDocument] of tail) {
      if (tailBytes + size <= limits.maxTailBytes) {
        break;
      }
      forget(oldKey, oldDocument);
    }
    tail.set(key, document);
    tailBytes += size;
  };

  // Completed documents expire on read and on every new entry, so no timer
  // outlives the request that stored one.
  const sweep = () => {
    const at = now();
    for (const [key, document] of tail) {
      if (document.expiresAt <= at) {
        forget(key, document);
      }
    }
  };

  // Reads the flight's copy of the body for its waiters, up to the cap; a
  // document over it is never handed out in part.
  const collect = async (
    body: ReadableStream<Uint8Array>,
    response: Response,
  ): Promise<FlightOutcome> => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > limits.maxBufferBytes) {
        // Leaving the loop cancels this copy; the leader's copy goes on.
        return { type: "refused" };
      }
      chunks.push(chunk);
    }
    return {
      type: "shared",
      document: {
        expiresAt: now() + limits.tailMs,
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
        bytes: joinChunks(chunks, size),
      },
    };
  };

  const lead = async (
    key: string,
    request: Request,
    render: (request: Request) => Promise<Response>,
  ): Promise<Response> => {
    // The render belongs to the flight, not to the first viewer: it stops
    // only when every viewer of the flight has left.
    const controller = new AbortController();
    const outcome = Promise.withResolvers<FlightOutcome>();
    const flight: Flight = { waiters: 0, outcome: outcome.promise };
    flights.set(key, flight);
    let leaderPresent = true;
    let settled = false;
    const settle = (value: FlightOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      if (flights.get(key) === flight) {
        flights.delete(key);
      }
      if (value.type === "shared") {
        keep(key, value.document);
      }
      outcome.resolve(value);
    };
    const abandonIfEmpty = () => {
      if (!leaderPresent && flight.waiters === 0) {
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
    const rendering = render(shared);
    // A render that fails refuses its waiters; the leader still receives the
    // failure by awaiting it below.
    rendering.catch((_renderError: unknown) => {
      settle({ type: "refused" });
    });
    const rendered = await rendering;
    if (!isShareableResponse(rendered) || rendered.body === null) {
      // This response is the leader's alone; its waiters are refused.
      settle({ type: "refused" });
      return rendered;
    }
    const [own, copy] = rendered.body.tee();
    collect(copy, rendered)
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

  const wait = async (flight: Flight, request: Request): Promise<Response> => {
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
    return outcome.type === "shared"
      ? responseFrom(outcome.document, 0)
      : refusedRenderResponse();
  };

  return {
    state: () => ({
      flights: flights.size,
      waiters: [...flights.values()].reduce(
        (sum, flight) => sum + flight.waiters,
        0,
      ),
      tailDocuments: tail.size,
      tailBytes,
    }),
    serve: async (request, render) => {
      const key = shareKeyFor(request);
      if (key === null) {
        return await render(request);
      }
      sweep();
      const completed = tail.get(key);
      if (completed !== undefined) {
        const completedAt = completed.expiresAt - limits.tailMs;
        return responseFrom(
          completed,
          Math.floor(Math.max(0, now() - completedAt) / 1000),
        );
      }
      const flight = flights.get(key);
      if (flight === undefined) {
        return await lead(key, request, render);
      }
      if (flight.waiters >= limits.maxWaiters) {
        return refusedRenderResponse();
      }
      return await wait(flight, request);
    },
  };
};

import { QueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";

import { ssrRequestSignal } from "@/lib/account/ssr-api-headers";
import { detached } from "@/lib/detached";

// The request's end as a plain abort: however the request ended (the viewer
// left, the render passed its deadline), a read cut off by it is typed as
// aborted, so it is never retried and never read as an outage.
const endedRequests = new WeakMap<AbortSignal, AbortSignal>();
const requestEnded = (requestSignal: AbortSignal): AbortSignal => {
  const known = endedRequests.get(requestSignal);
  if (known !== undefined) {
    return known;
  }
  const ended = new AbortController();
  const end = () => {
    ended.abort(new DOMException("The request ended", "AbortError"));
  };
  if (requestSignal.aborted) {
    end();
  } else {
    requestSignal.addEventListener("abort", end, { once: true });
  }
  endedRequests.set(requestSignal, ended.signal);
  return ended.signal;
};

const isReadMethod = (method: string | undefined) =>
  method === undefined ||
  method.toUpperCase() === "GET" ||
  method.toUpperCase() === "HEAD";

/**
 * The signal a server read runs under: its own, joined with the request's.
 * Only GET and HEAD are tied here; a write the server makes for its viewer
 * finishes whether or not the viewer is still there. Reads sent as POST
 * (searches) run inside queries, which `endReadsWithRequest` ends.
 */
export const readSignalFor = (
  method: string | undefined,
  signal: AbortSignal | undefined,
  requestSignal?: AbortSignal,
): AbortSignal | undefined => {
  if (!isReadMethod(method)) {
    return signal;
  }
  const request = requestSignal ?? ssrRequestSignal();
  if (request === undefined) {
    return signal;
  }
  const ended = requestEnded(request);
  return signal === undefined ? ended : AbortSignal.any([signal, ended]);
};

/**
 * Ends a server request's reads with the request. The router stops waiting
 * for its loaders once the request aborts, but nothing stopped the reads
 * behind them: each kept its connection, its parsed body and its retries
 * (several attempts, each after a backoff or a delay the API named) after
 * the page had already been answered. Once `signal` aborts, every query of
 * the client is cancelled, which aborts its transport and any retry waiting
 * for its backoff, and every query that starts afterwards, whatever its
 * method, is cancelled before its request is sent. The web API client also
 * runs every server GET under `readSignalFor`, so a read made outside a
 * query ends with the request too, typed as aborted.
 *
 * Every server query client is per request, so this binds the client's whole
 * life; in the browser there is no request and it does nothing.
 */
export const endReadsWithRequest = (
  queryClient: QueryClient,
  signal: AbortSignal | undefined = ssrRequestSignal(),
): void => {
  if (signal === undefined) {
    return;
  }
  const end = () => {
    detached(
      queryClient.cancelQueries(undefined, { revert: false }),
      "server-read-lifetime.cancel-queries",
    );
    // A query dispatches `fetch` just before it creates the attempt that
    // calls its function; cancelling on the next microtask reaches that
    // attempt, whose function has not sent anything yet.
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "fetch") {
        return;
      }
      const { query } = event;
      queueMicrotask(() => {
        detached(
          query.cancel({ revert: false }),
          "server-read-lifetime.cancel-late-query",
        );
      });
    });
  };
  if (signal.aborted) {
    end();
    return;
  }
  signal.addEventListener("abort", end, { once: true });
};

/**
 * Ends the reads of `router`'s query client when `signal` aborts: the server
 * entry passes the renderer's signal, so reads a component starts while the
 * document streams stop at the render deadline too.
 */
export const endRouterReadsWith = (
  router: AnyRouter,
  signal: AbortSignal,
): void => {
  const context: unknown = router.options.context;
  if (
    typeof context === "object" &&
    context !== null &&
    "queryClient" in context &&
    context.queryClient instanceof QueryClient
  ) {
    endReadsWithRequest(context.queryClient, signal);
  }
};

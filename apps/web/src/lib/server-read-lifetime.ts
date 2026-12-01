import { QueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";

import { ssrRequestSignal } from "@/lib/account/ssr-api-headers";
import { detached } from "@/lib/detached";

/**
 * The signal a server read runs under: its own, joined with the request's.
 * Only reads (GET and HEAD) end with the request; a write the server makes
 * for its viewer finishes whether or not the viewer is still there.
 */
export const readSignalFor = (
  method: string | undefined,
  signal: AbortSignal | undefined,
  requestSignal: AbortSignal | undefined = ssrRequestSignal(),
): AbortSignal | undefined => {
  const isRead =
    method === undefined ||
    method.toUpperCase() === "GET" ||
    method.toUpperCase() === "HEAD";
  if (!isRead || requestSignal === undefined) {
    return signal;
  }
  return signal === undefined
    ? requestSignal
    : AbortSignal.any([signal, requestSignal]);
};

/**
 * Ends a server request's reads with the request. The router stops waiting
 * for its loaders once the request aborts, but nothing stopped the reads
 * behind them: each kept its connection, its parsed body and its retries
 * (several attempts, each after a backoff or a delay the API named) after
 * the page had already been answered. The web API client runs every server
 * read under `readSignalFor`, so a read in flight is aborted and a read that
 * starts afterwards fails at once, and an aborted read is never retried;
 * once `signal` aborts this also cancels every query of the client, which
 * ends a retry still waiting for its backoff.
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
  const cancelAll = () => {
    detached(
      queryClient.cancelQueries(undefined, { revert: false }),
      "server-read-lifetime.cancel-queries",
    );
  };
  if (signal.aborted) {
    cancelAll();
    return;
  }
  signal.addEventListener("abort", cancelAll, { once: true });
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

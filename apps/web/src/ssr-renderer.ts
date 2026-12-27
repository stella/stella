import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";

import type { AnyRouter } from "@tanstack/react-router";
import {
  createSsrStreamResponse,
  getSsrStatus,
  transformReadableStreamWithRouter,
  waitForRequest,
} from "@tanstack/react-router/ssr/server";
import { Result } from "better-result";
import { isbot } from "isbot";

import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";

import { loadFailedPageViews } from "@/ssr-failed-page-views";

type SsrRenderOptions = {
  request: Request;
  rendererSignal: AbortSignal;
  router: AnyRouter;
  responseHeaders: Headers;
  children: ReactNode;
  reportError: (error: unknown) => void;
  /** Starts the timer for a failed page's loading views. */
  scheduleTimeout?: ScheduleTimeout | undefined;
};

export const renderSsrResponse = async ({
  request,
  rendererSignal,
  router,
  responseHeaders,
  children,
  reportError,
  scheduleTimeout,
}: SsrRenderOptions) => {
  const result = await Result.tryPromise({
    try: async () => {
      const views = await loadFailedPageViews(router, { scheduleTimeout });
      if (views.isErr()) {
        reportError(views.error);
      }
      request.signal.throwIfAborted();
      const stream = await renderToReadableStream(children, {
        signal: rendererSignal,
        nonce: router.options.ssr?.nonce,
        progressiveChunkSize: Number.POSITIVE_INFINITY,
        onError: reportError,
      });
      const responseStream = transformReadableStreamWithRouter(router, stream, {
        // A rendering deadline leaves the transform alive to forward React's
        // client-render instructions; a disconnected caller cancels both.
        signal: request.signal,
        rendererSafePoint: "script-close",
      });
      if (isbot(request.headers.get("User-Agent"))) {
        await waitForRequest(stream.allReady, rendererSignal);
      }
      return createSsrStreamResponse(
        router,
        new Response(responseStream, {
          status: getSsrStatus(router),
          headers: responseHeaders,
        }),
      );
    },
    catch: (error) => error,
  });
  if (result.isErr()) {
    router.serverSsr?.cleanup();
  }
  return result;
};

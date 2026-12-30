import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequest, getRequestHeader } from "@tanstack/react-start/server";
import { Result } from "better-result";

import { isAnonymousRequest } from "@/anonymous-request";
import { pageReaderHeadersOf } from "@/lib/account/page-reader.server";
import { noteSharedRenderAnswer } from "@/ssr-shared-render.server";

// Forward only the browser's cookies to the configured first-party API.
// Never retain credentials in a module or forward arbitrary proxy headers.
export const ssrApiHeaders = createIsomorphicFn()
  .server(() => {
    const cookie = getRequestHeader("cookie");
    return cookie === undefined ? {} : { cookie };
  })
  .client(() => ({}));

// Whose page an API read is made for, sealed for the API. None in the browser,
// and none outside a request.
export const ssrPageReaderHeaders = createIsomorphicFn()
  .server((): Record<string, string> => {
    const request = Result.try(() => getRequest());
    return request.isOk() ? pageReaderHeadersOf(request.value) : {};
  })
  .client((): Record<string, string> => ({}));

// What the API answered to a read of a render that several readers wait for.
export const noteSsrReadAnswer = createIsomorphicFn()
  .server((answer: Parameters<typeof noteSharedRenderAnswer>[0]): void =>
    noteSharedRenderAnswer(answer),
  )
  .client((): void => undefined);

/** What a server render may know of its request to bound itself. */
export type SsrRequestShape = {
  /** Whether the request carries no credentials (see `isAnonymousRequest`). */
  anonymous: boolean;
  pathname: string;
};

// Whether the request the server is answering is anonymous, and its path:
// a render's own bounds depend on them, and no header value leaves here.
// None in the browser, and none outside a request.
export const ssrRequestShape = createIsomorphicFn()
  .server((): SsrRequestShape | undefined => {
    const request = Result.try(() => getRequest());
    return request.isOk()
      ? {
          anonymous: isAnonymousRequest(request.value),
          pathname: new URL(request.value.url).pathname,
        }
      : undefined;
  })
  .client((): SsrRequestShape | undefined => undefined);

// The signal of the request the server is answering: it aborts when the
// viewer disconnects and when the render passes its startup deadline. None in
// the browser, and none outside a request. `ssr-read-lifetime.ts` ends
// the request's reads with it.
export const ssrRequestSignal = createIsomorphicFn()
  .server((): AbortSignal | undefined => {
    const request = Result.try(() => getRequest());
    return request.isOk() ? request.value.signal : undefined;
  })
  .client((): AbortSignal | undefined => undefined);

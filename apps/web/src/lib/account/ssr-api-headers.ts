import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequest, getRequestHeader } from "@tanstack/react-start/server";
import { Result } from "better-result";

// Forward only the browser's cookies to the configured first-party API.
// Never retain credentials in a module or forward arbitrary proxy headers.
export const ssrApiHeaders = createIsomorphicFn()
  .server(() => {
    const cookie = getRequestHeader("cookie");
    return cookie === undefined ? {} : { cookie };
  })
  .client(() => ({}));

// The signal of the request the server is answering: it aborts when the
// viewer disconnects and when the render passes its startup deadline. None in
// the browser, and none outside a request. `lib/server-read-lifetime.ts` ends
// the request's reads with it.
export const ssrRequestSignal = createIsomorphicFn()
  .server((): AbortSignal | undefined => {
    const request = Result.try(() => getRequest());
    return request.isOk() ? request.value.signal : undefined;
  })
  .client((): AbortSignal | undefined => undefined);

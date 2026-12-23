/**
 * A fetch stand-in for code that sends through the outbound owner. The owner
 * opens its own connections, so replacing the global `fetch` alone does not
 * reach it: here its streamed requests answer from the replacement too, after
 * the owner's own target checks. DNS is the only part answered for them.
 */
import { panic, Result } from "better-result";
import { spyOn } from "bun:test";
import * as v from "valibot";

import type { GraphAccess } from "@/api/handlers/sharepoint/graph-client";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  isRefusedRedirect,
  outboundRequests,
  responseBodyToReadableStream,
  SafeOutboundFetchError,
  validateOutboundFetchTarget,
} from "@/api/lib/safe-outbound-fetch";
import { secretSchema } from "@/api/lib/secret-brands";
import {
  withTestFetch,
  withTestFetchInterceptor,
} from "@/api/tests/helpers/test-fetch";

const PUBLIC_ADDRESS = { address: "93.184.215.14", family: 4 } as const;

/** The answer's chunks as the owner reads them off a connection. */
const chunksOf = (body: ReadableStream<Uint8Array>) => ({
  async *[Symbol.asyncIterator]() {
    yield* body;
  },
  destroy: () => undefined,
});

const streamFromTestFetch: typeof outboundRequests.stream = async ({
  body,
  headers,
  maxBytes,
  method = "GET",
  network,
  redirect = "error",
  signal,
  url,
  urlMaxChars,
}) => {
  const target = await validateOutboundFetchTarget(url, {
    network,
    resolveAddresses: async () =>
      await Promise.resolve(Result.ok([PUBLIC_ADDRESS])),
    urlMaxChars,
  });
  if (Result.isError(target)) {
    return target;
  }
  const answer = await Result.tryPromise({
    try: async () =>
      await globalThis.fetch(target.value.url, {
        ...(body === undefined ? {} : { body }),
        headers: new Headers(headers),
        method,
        redirect: redirect === "error" ? "error" : "manual",
        ...(signal === undefined ? {} : { signal }),
      }),
    catch: (cause) =>
      new SafeOutboundFetchError({ message: "Outbound request failed", cause }),
  });
  return answer.andThen((response) =>
    isRefusedRedirect(response.status, redirect)
      ? Result.err(
          new SafeOutboundFetchError({ message: "Redirects are not allowed" }),
        )
      : Result.ok({
          body: responseBodyToReadableStream({
            maxBytes,
            request: { destroy: () => undefined },
            response: chunksOf(response.body ?? new Blob([]).stream()),
          }),
          headers: response.headers,
          ok: response.ok,
          status: response.status,
        }),
  );
};

// Scopes overlap where a test holds one request open while it sends another,
// so the owner is restored when the last of them ends.
let openScopes = 0;
let routed: { mockRestore: () => void } | undefined;

const withOutboundRouted = async <T>(run: () => Promise<T>): Promise<T> => {
  if (openScopes === 0) {
    routed = spyOn(outboundRequests, "stream").mockImplementation(
      streamFromTestFetch,
    );
  }
  openScopes += 1;
  try {
    return await run();
  } finally {
    openScopes -= 1;
    if (openScopes === 0) {
      (routed ?? panic("An open scope routes the owner")).mockRestore();
      routed = undefined;
    }
  }
};

/** `withTestFetch`, also for requests the outbound owner streams. */
export const withOutboundTestFetch = async <T>(
  replacement: typeof fetch,
  operation: () => Promise<T>,
): Promise<T> =>
  await withOutboundRouted(
    async () => await withTestFetch(replacement, operation),
  );

/** `withTestFetchInterceptor`, also for requests the outbound owner streams. */
export const withOutboundTestFetchInterceptor = async <T>(
  intercept: Parameters<typeof withTestFetchInterceptor>[0],
  operation: () => Promise<T>,
): Promise<T> =>
  await withOutboundRouted(
    async () => await withTestFetchInterceptor(intercept, operation),
  );

/** What `withSharepointGraph` hands its caller, for a test that calls below it. */
export const testGraphAccess = (token: string): GraphAccess => ({
  accessToken: v.parse(secretSchema, token),
  permit: grantThirdPartyOutboundPermit(),
});

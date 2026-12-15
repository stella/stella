import { panic } from "better-result";

import {
  type ProviderAttempt,
  type ProviderRequestScope,
  withProviderRequest,
} from "@/api/lib/errors/provider-request";

/**
 * A request scope nothing records an unsent end for, in no generation: for
 * tests of sends and retries, whose sends carry their own hooks.
 */
export const unrecordedRequestScope = (
  abortSignal?: AbortSignal,
): ProviderRequestScope => ({
  abortSignal,
  onOpen: undefined,
  onUnsentEnd: undefined,
  generation: undefined,
});

/** How a hand-driven request ends: its run returns, or throws `error`. */
type TestRequestEnd = { type: "returned" } | { type: "threw"; error: unknown };

type TestSend = {
  /** The request's one send, for the middleware under test. */
  attempt: ProviderAttempt;
  /** Ends the request as its scope would, and waits for it to settle. */
  end: (end: TestRequestEnd) => Promise<void>;
};

/**
 * One send of a request a test drives by hand, its hooks called directly:
 * the send is open, and the request stays open, so it records no end,
 * until `end` settles it.
 */
export const openTestSend = (abortSignal?: AbortSignal): TestSend => {
  const ending = Promise.withResolvers<TestRequestEnd>();
  let attempt: ProviderAttempt | undefined;
  const driven = withProviderRequest(
    unrecordedRequestScope(abortSignal),
    async (request) => {
      const send = request.send();
      send.dispatch();
      attempt = send.attempt;
      const end = await ending.promise;
      switch (end.type) {
        case "returned":
          return;
        case "threw":
          throw end.error;
        default:
          end satisfies never;
          panic("Unhandled test request end");
      }
    },
  );
  // `end` waits for the request to settle; a thrown end is the outcome a
  // test asks for, not a failure of the wait.
  const settled = Promise.allSettled([driven]).then(() => undefined);
  return {
    attempt: attempt ?? panic("The request scope opens its send at once"),
    end: async (end) => {
      ending.resolve(end);
      await settled;
    },
  };
};

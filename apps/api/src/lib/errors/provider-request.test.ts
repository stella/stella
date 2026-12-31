import { TaggedError } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  type ProviderAttemptVerdict,
  streamProviderRequest,
  withProviderRequest,
} from "@/api/lib/errors/provider-request";
import { unrecordedRequestScope } from "@/api/tests/helpers/provider-send";

class StreamFailedError extends TaggedError("StreamFailedError")<{
  message: string;
}> {}

class ReaderInterruptError extends TaggedError("ReaderInterruptError")<{
  message: string;
}> {}

/**
 * A streamed request with one send, whose verdicts are kept: the request's
 * end is the one verdict its send receives.
 */
const observedRequest = <T>(open: () => AsyncIterable<T>) => {
  const verdicts: ProviderAttemptVerdict[] = [];
  const stream = streamProviderRequest(unrecordedRequestScope(), (request) => {
    const send = request.send();
    send.dispatch();
    send.attempt.onVerdict((verdict) => {
      verdicts.push(verdict);
    });
    return open();
  });
  return { iterator: stream[Symbol.asyncIterator](), verdicts };
};

describe("a streamed model request ends once, however its stream ends", () => {
  test("a stream that fails while it opens ends the request failed", async () => {
    const failure = new StreamFailedError({ message: "could not open" });
    const { iterator, verdicts } = observedRequest((): AsyncIterable<never> => {
      throw failure;
    });

    expect(await rejectionOf(iterator.next())).toBe(failure);
    expect(verdicts).toEqual([
      { type: "final", end: { type: "threw", error: failure } },
    ]);
  });

  test("a stream whose cleanup fails when its reader stops ends the request failed", async () => {
    const failure = new StreamFailedError({ message: "cleanup failed" });
    const cleanUp = async () => {
      await Promise.resolve();
      throw failure;
    };
    const { iterator, verdicts } = observedRequest(async function* () {
      try {
        yield 1;
        yield 2;
      } finally {
        await cleanUp();
      }
    });

    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    expect(await rejectionOf(iterator.return(undefined))).toBe(failure);
    expect(verdicts).toEqual([
      { type: "final", end: { type: "threw", error: failure } },
    ]);
  });

  test("a reader's throw() reaches the stream, which may recover and go on", async () => {
    const recovered: unknown[] = [];
    const { iterator, verdicts } = observedRequest(async function* () {
      try {
        yield 1;
      } catch (error) {
        recovered.push(error);
      }
      yield 2;
    });
    const interrupt = new ReaderInterruptError({ message: "look again" });

    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    expect(await iterator.throw(interrupt)).toEqual({ done: false, value: 2 });
    expect(recovered).toEqual([interrupt]);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(verdicts).toEqual([{ type: "final", end: { type: "returned" } }]);
  });

  test("a reader's return() reaches the stream's cleanup, and closes the request", async () => {
    const cleaned: string[] = [];
    const { iterator, verdicts } = observedRequest(async function* () {
      try {
        yield 1;
        yield 2;
      } finally {
        cleaned.push("stream");
      }
    });

    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    expect(await iterator.return("stopped")).toEqual({
      done: true,
      value: "stopped",
    });
    expect(cleaned).toEqual(["stream"]);
    expect(verdicts).toEqual([{ type: "final", end: { type: "closed" } }]);
  });
});

describe("the model that answered belongs to one call", () => {
  test("a later call of the same send does not inherit it", async () => {
    await withProviderRequest(unrecordedRequestScope(), async (request) => {
      const { attempt, dispatch, answeredBy } = request.send();
      dispatch();
      answeredBy("model-a");
      expect(attempt.answeredModelId()).toBe("model-a");
      dispatch();
      expect(attempt.answeredModelId()).toBeUndefined();
    });
  });

  test.each([{ toString: null }, 7, null])(
    "a name that is no text is not kept (%p)",
    async (malformed) => {
      await withProviderRequest(unrecordedRequestScope(), async (request) => {
        const { attempt, dispatch, answeredBy } = request.send();
        dispatch();
        answeredBy(malformed);
        expect(attempt.answeredModelId()).toBeUndefined();
      });
    },
  );
});

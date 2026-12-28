import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { FINALIZE_CLAIM_TIMEOUT_MS } from "@stll/api-contract";

import { toAPIError } from "@/lib/errors/api";

import {
  completeEntityVersionUpload,
  FINALIZE_RETRY_DELAYS_MS,
} from "./upload-entity-version.logic";

// What the API client answers when the connection breaks.
const lostReply = () =>
  toAPIError({
    kind: "network",
    status: 0,
    value: null,
    cause: new TypeError("lost"),
  });
const refusal = (status: number, message: string) =>
  toAPIError({ status, value: { message } });

/** Stores the file once, then answers finalize with each given failure. */
const finalizeAfter = (failures: readonly Error[]) => {
  const events: string[] = [];
  const waits: number[] = [];
  const remaining = [...failures];
  const saved = completeEntityVersionUpload({
    abort: async () => {
      events.push("abort");
    },
    finalize: async () => {
      events.push("finalize");
      const failure = remaining.shift();
      if (failure !== undefined) {
        throw failure;
      }
      return "version-a";
    },
    put: async () => {
      events.push("put");
      return new Response(null, { status: 200 });
    },
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });
  return { events, saved, waits };
};

describe("entity version upload completion", () => {
  test("finalizes only after storage accepts the file", async () => {
    const events: string[] = [];
    const savedVersion = {
      entityVersionId: "version-a",
      fileId: "file-saved-a",
      type: "entity_version",
    };
    const result = await completeEntityVersionUpload({
      abort: async () => {
        events.push("abort");
      },
      finalize: async () => {
        events.push("finalize");
        return savedVersion;
      },
      put: async () => {
        events.push("put");
        return new Response(null, { status: 200 });
      },
      wait: async () => panic("An accepted finalize never waits"),
    });

    expect(events).toEqual(["put", "finalize"]);
    expect(Result.isOk(result) ? result.value : null).toBe(savedVersion);
  });

  test("aborts a rejected storage upload and never finalizes", async () => {
    const events: string[] = [];
    const result = await completeEntityVersionUpload({
      abort: async () => {
        events.push("abort");
      },
      finalize: async () => {
        events.push("finalize");
      },
      put: async () => {
        events.push("put");
        return new Response(null, { status: 503 });
      },
      wait: async () => panic("A rejected storage upload never waits"),
    });

    expect(Result.isError(result) ? result.error : null).toHaveProperty(
      "message",
      expect.stringContaining("S3 rejected upload (503)"),
    );
    expect(events).toEqual(["put", "abort"]);
  });

  test("aborts a failed storage request and preserves its error", async () => {
    const events: string[] = [];
    const result = await completeEntityVersionUpload({
      abort: async () => {
        events.push("abort");
      },
      finalize: async () => {
        events.push("finalize");
      },
      put: async () => {
        events.push("put");
        throw new TypeError("network unavailable");
      },
      wait: async () => panic("A failed storage request never waits"),
    });

    expect(Result.isError(result) ? result.error : null).toHaveProperty(
      "message",
      expect.stringContaining("network unavailable"),
    );
    expect(events).toEqual(["put", "abort"]);
  });

  test("an unanswered finalize repeats on the stored bytes and is never aborted", async () => {
    const inProgress = refusal(409, "in progress");
    for (const count of FINALIZE_RETRY_DELAYS_MS.keys()) {
      const failures = Array.from({ length: count + 1 }, (_, index) =>
        index === 0 ? lostReply() : inProgress,
      );
      const { events, saved, waits } = finalizeAfter(failures);
      const outcome = await saved;
      expect(Result.isOk(outcome) ? outcome.value : null).toBe("version-a");
      expect(events).toEqual([
        "put",
        ...failures.map(() => "finalize"),
        "finalize",
      ]);
      expect(waits).toEqual(FINALIZE_RETRY_DELAYS_MS.slice(0, count + 1));
    }
  });

  test("the last attempt comes after an abandoned claim can be taken over", () => {
    expect(
      FINALIZE_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0),
    ).toBeGreaterThan(FINALIZE_CLAIM_TIMEOUT_MS);
  });

  test("finalize attempts end, and the last failure is reported", async () => {
    const attempts = FINALIZE_RETRY_DELAYS_MS.length + 1;
    const failures = Array.from({ length: attempts }, lostReply);
    const { events, saved } = finalizeAfter(failures);
    const outcome = await saved;
    expect(Result.isError(outcome) ? outcome.error : null).toBe(
      failures.at(-1),
    );
    expect(events).toEqual([
      "put",
      ...Array.from({ length: attempts }, () => "finalize"),
    ]);
  });

  test("a refused finalize is not repeated", async () => {
    const refused = refusal(422, "refused");
    const { events, saved, waits } = finalizeAfter([refused]);
    const outcome = await saved;
    expect(Result.isError(outcome) ? outcome.error : null).toBe(refused);
    expect(events).toEqual(["put", "finalize"]);
    expect(waits).toEqual([]);
  });

  test("a cancel ends the upload in every state after the bytes are stored", async () => {
    const cancelled = new DOMException("Aborted", "AbortError");
    const abortedRequest = toAPIError({
      kind: "aborted",
      status: 0,
      value: null,
    });
    const duringFinalize = finalizeAfter([abortedRequest]);
    const finalizeOutcome = await duringFinalize.saved;
    expect(Result.isError(finalizeOutcome) ? finalizeOutcome.error : null).toBe(
      abortedRequest,
    );
    expect(duringFinalize.events).toEqual(["put", "finalize"]);

    const events: string[] = [];
    const duringWait = await completeEntityVersionUpload({
      abort: async () => {
        events.push("abort");
      },
      finalize: async () => {
        events.push("finalize");
        throw lostReply();
      },
      put: async () => new Response(null, { status: 200 }),
      wait: async () => {
        throw cancelled;
      },
    });
    expect(Result.isError(duringWait) ? duringWait.error : null).toBe(
      cancelled,
    );
    expect(events).toEqual(["finalize"]);
  });

  test("a cancelled storage upload does not wait for its cleanup", async () => {
    const cancelled = new DOMException("Aborted", "AbortError");
    const outcome = await completeEntityVersionUpload({
      abort: async () => await Promise.withResolvers<undefined>().promise,
      finalize: async () => panic("Nothing was stored"),
      put: async () => {
        throw cancelled;
      },
      wait: async () => panic("Nothing was stored"),
    });
    expect(Result.isError(outcome) ? outcome.error : null).toBe(cancelled);
  });
});

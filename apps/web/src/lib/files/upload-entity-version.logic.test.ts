import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { APIError } from "@/lib/errors/api";

import {
  completeEntityVersionUpload,
  FINALIZE_RETRY_DELAYS_MS,
} from "./upload-entity-version.logic";

const lostReply = () =>
  new APIError({ status: 503, transportKind: "network", message: "lost" });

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
    expect(result).toBe(savedVersion);
  });

  test("aborts a rejected storage upload and never finalizes", async () => {
    const events: string[] = [];
    const operation = completeEntityVersionUpload({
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

    expect(await rejectionOf(operation)).toHaveProperty(
      "message",
      expect.stringContaining("S3 rejected upload (503)"),
    );
    // swallow-ok: drains the upload after the named storage-rejection assertion above
    await operation.catch(() => undefined);
    expect(events).toEqual(["put", "abort"]);
  });

  test("aborts a failed storage request and preserves its error", async () => {
    const events: string[] = [];
    const operation = completeEntityVersionUpload({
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

    expect(await rejectionOf(operation)).toHaveProperty(
      "message",
      expect.stringContaining("network unavailable"),
    );
    // swallow-ok: drains the upload after the named network-error assertion above
    await operation.catch(() => undefined);
    expect(events).toEqual(["put", "abort"]);
  });

  test("an unanswered finalize repeats on the stored bytes and is never aborted", async () => {
    const inProgress = new APIError({ status: 409, message: "in progress" });
    for (const count of FINALIZE_RETRY_DELAYS_MS.keys()) {
      const failures = Array.from({ length: count + 1 }, (_, index) =>
        index === 0 ? lostReply() : inProgress,
      );
      const { events, saved, waits } = finalizeAfter(failures);
      expect(await saved).toBe("version-a");
      expect(events).toEqual([
        "put",
        ...failures.map(() => "finalize"),
        "finalize",
      ]);
      expect(waits).toEqual(FINALIZE_RETRY_DELAYS_MS.slice(0, count + 1));
    }
  });

  test("finalize attempts end, and the last failure is reported", async () => {
    const attempts = FINALIZE_RETRY_DELAYS_MS.length + 1;
    const { events, saved } = finalizeAfter(
      Array.from({ length: attempts }, lostReply),
    );
    expect(await rejectionOf(saved)).toHaveProperty(
      "message",
      expect.stringContaining("lost"),
    );
    expect(events).toEqual([
      "put",
      ...Array.from({ length: attempts }, () => "finalize"),
    ]);
  });

  test("a refused finalize is not repeated", async () => {
    const { events, saved, waits } = finalizeAfter([
      new APIError({ status: 422, message: "refused" }),
    ]);
    expect(await rejectionOf(saved)).toHaveProperty(
      "message",
      expect.stringContaining("refused"),
    );
    expect(events).toEqual(["put", "finalize"]);
    expect(waits).toEqual([]);
  });
});

/**
 * A reader's request may be lost; it may never cost the read. What is checked
 * here is that a write which hangs or fails stays out of the caller's way and
 * that many requests stay one connection.
 */

import { describe, expect, spyOn, test } from "bun:test";

import * as coalescedDrain from "@stll/concurrency/coalesced-drain";

import {
  createDocumentDemand,
  DEMAND_WRITE_TIMEOUT_MS,
  demandTransactionTimeouts,
  isDeferredDocumentFetchable,
  WAITING_DOCUMENT_REQUESTS_MAX,
} from "@/api/handlers/case-law/decisions/document-demand";
import * as captureModule from "@/api/lib/analytics/capture";
import { createSafeId } from "@/api/lib/branded-types";
import type { DocumentFetchRequest } from "@/api/lib/legal-search/deferred-document-state";
import * as observeFailureModule from "@/api/lib/observability/observe-failure";

const requestFor = (
  decisionId = createSafeId<"caseLawDecision">(),
  textRevisionFingerprint = "revision-1",
): DocumentFetchRequest => ({
  decisionId,
  textRevisionFingerprint,
  documentUrl: "https://example.test/decision.pdf",
});

/** A writer whose every write waits for `release`. */
const heldWriter = () => {
  const written: DocumentFetchRequest[] = [];
  const held: (() => void)[] = [];
  let open = false;
  let active = 0;
  let mostActive = 0;
  return {
    written,
    mostActive: () => mostActive,
    release: () => {
      open = true;
      for (const resolve of held.splice(0)) {
        resolve();
      }
    },
    write: async (request: DocumentFetchRequest) => {
      written.push(request);
      active += 1;
      mostActive = Math.max(mostActive, active);
      if (!open) {
        await new Promise<void>((resolve) => {
          held.push(resolve);
        });
      }
      active -= 1;
    },
  };
};

/**
 * Lets every detached request and settled write run. They are promise
 * reactions only, at most a few per waiting request.
 */
const settle = async () => {
  for (let turn = 0; turn < WAITING_DOCUMENT_REQUESTS_MAX * 20; turn += 1) {
    await Promise.resolve();
  }
};

describe("a reader's request for a missing document", () => {
  test("returns before the write starts, and a hung write holds nobody", async () => {
    const writer = heldWriter();
    const requestDocument = createDocumentDemand(writer.write);

    requestDocument(requestFor());
    expect(writer.written).toEqual([]);
    await settle();
    expect(writer.written).toHaveLength(1);

    // The first write still hangs; a second reader is not made to wait for it.
    requestDocument(requestFor());
    await settle();
    expect(writer.written).toHaveLength(1);

    writer.release();
    await settle();
    expect(writer.written).toHaveLength(2);
  });

  test("a failed write neither throws nor stops the next one", async () => {
    const written: DocumentFetchRequest[] = [];
    const requestDocument = createDocumentDemand(async (request) => {
      written.push(request);
      await Promise.reject(new TypeError("Synthetic write failure"));
    });

    const first = requestFor();
    const second = requestFor();
    requestDocument(first);
    requestDocument(second);
    await settle();

    expect(written).toEqual([first, second]);
  });

  test("a batch takes one connection, and each decision is written once at its latest revision", async () => {
    const writer = heldWriter();
    const requestDocument = createDocumentDemand(writer.write);
    const repeated = createSafeId<"caseLawDecision">();
    const first = requestFor();
    const other = requestFor();

    requestDocument(first);
    await settle();
    requestDocument(requestFor(repeated, "revision-1"));
    requestDocument(other);
    requestDocument(requestFor(repeated, "revision-2"));
    await settle();
    writer.release();
    await settle();

    expect(writer.written).toEqual([
      first,
      requestFor(repeated, "revision-2"),
      other,
    ]);
    expect(writer.mostActive()).toBe(1);
  });

  test("reads during a busy drain leave their request and wait on nothing", async () => {
    const real = coalescedDrain.createCoalescedDrain;
    let waiters = 0;
    // Every reaction attached to a drain's completion goes through `then`.
    const drainSpy = spyOn(
      coalescedDrain,
      "createCoalescedDrain",
    ).mockImplementation((run, options) => {
      const drain = real(run, options);
      return () => {
        const { completion } = drain();
        return {
          completion: new Proxy(completion, {
            // `catch` and `finally` reach `then` through the proxy as well.
            get: (target, key) => {
              if (key !== "then") {
                const value: unknown = Reflect.get(target, key, target);
                return value;
              }
              waiters += 1;
              return target.then.bind(target);
            },
          }),
        };
      };
    });
    try {
      const writer = heldWriter();
      const requestDocument = createDocumentDemand(writer.write);
      requestDocument(requestFor());
      await settle();
      for (let index = 0; index < WAITING_DOCUMENT_REQUESTS_MAX; index += 1) {
        requestDocument(requestFor());
      }
      await settle();
      writer.release();
      await settle();

      expect(writer.written).toHaveLength(WAITING_DOCUMENT_REQUESTS_MAX + 1);
      expect(waiters).toBe(0);
    } finally {
      drainSpy.mockRestore();
    }
  });

  test("an unexpected drain failure is reported once per drain, not once per reader", async () => {
    const drainFailures: unknown[] = [];
    const readerFailures: unknown[] = [];
    const real = coalescedDrain.createCoalescedDrain;
    let drains = 0;
    const drainSpy = spyOn(
      coalescedDrain,
      "createCoalescedDrain",
    ).mockImplementation((run, options) =>
      real(async () => {
        drains += 1;
        await run();
      }, options),
    );
    const observeSpy = spyOn(observeFailureModule, "observeFailure");
    observeSpy.mockImplementation((error, options) => {
      if (options.sink.event === "case_law.document_demand.drain_failed") {
        drainFailures.push(error);
      }
    });
    // Each reader's detached work, with its rejection kept for the count.
    const detachedSpy = spyOn(captureModule, "detached").mockImplementation(
      (work) => {
        Promise.try(work).catch((error: unknown) => {
          readerFailures.push(error);
        });
      },
    );
    try {
      const writer = heldWriter();
      const requestDocument = createDocumentDemand(writer.write);
      requestDocument(requestFor());
      await settle();

      // A request the run cannot read stands in for any failure outside a
      // write: the reader stores it, and the drain's next read of it throws.
      const unreadable = requestFor();
      let reads = 0;
      Object.defineProperty(unreadable, "decisionId", {
        get: () => {
          reads += 1;
          if (reads > 1) {
            throw new TypeError("Synthetic drain failure");
          }
          return createSafeId<"caseLawDecision">();
        },
      });
      requestDocument(unreadable);
      for (let index = 0; index < 5; index += 1) {
        requestDocument(requestFor());
      }
      await settle();
      writer.release();
      await settle();

      // The busy drain and its one coalesced rerun both meet the request.
      expect(drains).toBe(2);
      expect(drainFailures).toHaveLength(drains);
      expect(readerFailures).toEqual([]);
    } finally {
      drainSpy.mockRestore();
      detachedSpy.mockRestore();
      observeSpy.mockRestore();
    }
  });

  test("a stalled writer holds a bounded number of requests and recovers", async () => {
    const writer = heldWriter();
    const requestDocument = createDocumentDemand(writer.write);

    requestDocument(requestFor());
    await settle();
    for (let index = 0; index < WAITING_DOCUMENT_REQUESTS_MAX + 5; index += 1) {
      requestDocument(requestFor());
    }
    await settle();
    writer.release();
    await settle();
    expect(writer.written).toHaveLength(WAITING_DOCUMENT_REQUESTS_MAX + 1);

    const later = requestFor();
    requestDocument(later);
    await settle();
    expect(writer.written.at(-1)).toEqual(later);
  });
});

describe("which decisions a request is worth leaving for", () => {
  const missing = {
    adapterKey: "sk-courts",
    documentUrl: "https://example.test/decision.pdf",
    documentPending: true,
    documentReadFailed: false,
  };

  test("a deferred document nothing has fetched", () => {
    expect(isDeferredDocumentFetchable(missing)).toBe(true);
  });

  test.each([
    { why: "stored already", change: { documentPending: false } },
    { why: "held but unreadable", change: { documentReadFailed: true } },
    { why: "without a publisher document", change: { documentUrl: null } },
    { why: "of a source that defers none", change: { adapterKey: "cz-ns" } },
  ])("never one $why", ({ change }) => {
    expect(isDeferredDocumentFetchable({ ...missing, ...change })).toBe(false);
  });
});

describe("the bounds of a request's transaction", () => {
  test("a write that waited for its connection ends by its deadline", () => {
    for (
      let waitedMs = 0;
      waitedMs <= DEMAND_WRITE_TIMEOUT_MS + 1000;
      waitedMs += 250
    ) {
      const { lockTimeoutMs, statementTimeoutMs } =
        demandTransactionTimeouts(waitedMs);
      const leftMs = Math.max(1, DEMAND_WRITE_TIMEOUT_MS - waitedMs);
      // Zero would switch the database's bound off.
      expect(Math.min(lockTimeoutMs, statementTimeoutMs)).toBeGreaterThan(0);
      expect(Math.max(lockTimeoutMs, statementTimeoutMs)).toBeLessThanOrEqual(
        leftMs,
      );
    }
  });
});

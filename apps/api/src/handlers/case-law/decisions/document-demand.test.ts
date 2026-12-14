/**
 * A reader's request may be lost; it may never cost the read. What is checked
 * here is that a write which hangs or fails stays out of the caller's way and
 * that many requests stay one connection.
 */

import { describe, expect, test } from "bun:test";

import {
  createDocumentDemand,
  isDeferredDocumentFetchable,
  WAITING_DOCUMENT_REQUESTS_MAX,
} from "@/api/handlers/case-law/decisions/document-demand";
import { createSafeId } from "@/api/lib/branded-types";
import type { DocumentFetchRequest } from "@/api/lib/legal-search/deferred-document-state";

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

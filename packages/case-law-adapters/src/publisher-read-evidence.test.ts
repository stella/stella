import { expect, test } from "bun:test";

import {
  type PublisherFailureEvidence,
  publisherFailureEvidenceOf,
  publisherThrownEvidence,
} from "@stll/case-law-ingestion-core/publisher-failure-evidence";
import { readPresent } from "@stll/case-law-ingestion-core/read-outcome";

import {
  readBodyBytes,
  readGatedResponse,
  unreadPublisherError,
  type UnreadPublisherOutcome,
} from "./publisher-read";

const publisherFailure = (outcome: UnreadPublisherOutcome) =>
  unreadPublisherError({
    outcome,
    message: "listing read failed",
    adapterKey: "fixture",
    cursor: null,
  });

type ObservedEvidence = Omit<PublisherFailureEvidence, "transportError"> & {
  transportError: string;
};

const evidenceOf = (outcome: UnreadPublisherOutcome): ObservedEvidence =>
  publisherFailureEvidenceOf(publisherFailure(outcome));

test("a rejected response records its HTTP evidence without reading its body", async () => {
  const outcome = await readGatedResponse({
    request: async () =>
      new Response("publisher error", {
        status: 503,
        headers: { "content-type": "Text/HTML; charset=utf-8" },
      }),
    signal: undefined,
    refusalScope: "source",
  });
  expect(outcome).toMatchObject({ type: "unavailable" });
  if (outcome.type !== "present") {
    expect(evidenceOf(outcome)).toEqual({
      status: 503,
      contentType: "text/html",
      bytesRead: 0,
      transportError: "unknown",
    });
  }
});

test("a failed body records only the bytes read before the transport error", async () => {
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls === 1) {
        controller.enqueue(new Uint8Array([0x61, 0x62, 0x63]));
      } else {
        controller.error(new DOMException("body stalled", "TimeoutError"));
      }
    },
  });
  const outcome = await readBodyBytes(
    readPresent(
      new Response(stream, {
        headers: { "content-type": "application/json" },
      }),
    ),
    undefined,
  );
  expect(outcome).toMatchObject({ type: "unavailable" });
  if (outcome.type !== "present") {
    expect(evidenceOf(outcome)).toEqual({
      status: 200,
      contentType: "application/json",
      bytesRead: 3,
      transportError: "TimeoutError",
    });
  }
  expect(pulls).toBe(2);
});

test("a failed request before headers records an explicit unknown for each unread field", async () => {
  const outcome = await readGatedResponse({
    request: async () => {
      throw new TypeError("network disconnected");
    },
    signal: undefined,
    refusalScope: "source",
  });
  expect(outcome).toMatchObject({ type: "unavailable" });
  if (outcome.type !== "present") {
    expect(evidenceOf(outcome)).toEqual({
      status: "unknown",
      contentType: "unknown",
      bytesRead: "unknown",
      transportError: "TypeError",
    });
  }
});

test("typed adapter wrappers retain an inner HTTP receipt or transport name", async () => {
  const outcome = await readGatedResponse({
    request: async () =>
      new Response("publisher error", {
        status: 503,
        headers: { "content-type": "text/plain" },
      }),
    signal: undefined,
    refusalScope: "source",
  });
  const reply =
    outcome.type === "unavailable" ? publisherFailure(outcome) : null;
  expect(reply).not.toBeNull();
  const wrapped = publisherFailure({
    type: "unavailable",
    cause: {
      kind: "thrown",
      error: new Error("retry finished", { cause: reply }),
    },
  });
  expect(publisherFailureEvidenceOf(wrapped)).toEqual({
    status: 503,
    contentType: "text/plain",
    bytesRead: 0,
    transportError: "unknown",
  });
  const network = publisherFailure({
    type: "unavailable",
    cause: { kind: "thrown", error: new TypeError("disconnected") },
  });
  expect<string>(publisherFailureEvidenceOf(network).transportError).toBe(
    "TypeError",
  );
});

test("observation does not invoke error accessors or fail on a revoked proxy", () => {
  const error = new Error("transport failed");
  let nameReads = 0;
  let causeReads = 0;
  Object.defineProperties(error, {
    name: { get: () => (++nameReads === 1 ? "TypeError" : "private value") },
    cause: {
      get: () => {
        causeReads += 1;
        throw new Error("unreadable cause");
      },
    },
  });
  expect(publisherThrownEvidence(error).transportError).toBe("unknown");
  const { proxy, revoke } = Proxy.revocable(error, {});
  revoke();
  expect(publisherThrownEvidence(proxy).transportError).toBe("unknown");
  expect(nameReads).toBe(0);
  expect(causeReads).toBe(0);
});

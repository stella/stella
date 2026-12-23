import { Result } from "better-result";
import { expect, test } from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import {
  type PublisherFailureEvidence,
  publisherFailureEvidenceOf,
  publisherThrownEvidence,
} from "@stll/case-law-ingestion-core/publisher-failure-evidence";
import { registerPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { readPresent } from "@stll/case-law-ingestion-core/read-outcome";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";

import {
  readBodyBytes,
  readCheckedDocumentText,
  readGatedResponse,
  unreadPublisherError,
  type UnreadPublisherOutcome,
} from "./publisher-read";

registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);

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
  let pulls = 0;
  const outcome = await readGatedResponse({
    request: async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull: () => {
              pulls += 1;
            },
          },
          { highWaterMark: 0 },
        ),
        {
          status: 503,
          headers: { "content-type": "Text/HTML; charset=utf-8" },
        },
      ),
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
  expect(pulls).toBe(0);
});

test.each([
  {
    label: "a named error",
    rejection: new DOMException("body stalled", "TimeoutError"),
    transportError: "TimeoutError",
  },
  {
    label: "a non-error value",
    rejection: "body stalled",
    transportError: "unknown",
  },
])(
  "a failed body records only the bytes read before the transport error ($label)",
  async ({ rejection, transportError }) => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array([0x61, 0x62, 0x63]));
        } else {
          controller.error(rejection);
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
        transportError,
      });
    }
    expect(pulls).toBe(2);
  },
);

test("a rejected text page records the bytes its reader received", async () => {
  const standIn =
    "<html><head><title>Usługa niedostępna</title></head><body><p>Spróbuj ponownie.</p></body></html>";
  const outcome = await readCheckedDocumentText(
    readPresent(
      new Response(standIn, {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    ),
    {
      adapterKey: ADAPTER_KEYS.CZ_NSS,
      inspect: () => Result.err({ type: "expected-content-missing" }),
    },
  );
  expect(outcome).toMatchObject({ type: "unavailable" });
  expect(Buffer.byteLength(standIn)).toBeGreaterThan(standIn.length);
  if (outcome.type !== "present") {
    expect(evidenceOf(outcome)).toEqual({
      status: 200,
      contentType: "text/html",
      bytesRead: Buffer.byteLength(standIn),
      transportError: "unknown",
    });
  }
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

import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { plTkSessionCooldown } from "@stll/case-law-adapters/pl-tk";
import {
  PublisherPageError,
  readPublisherTextPage,
} from "@stll/case-law-adapters/publisher-page";
import { publisherReadStatusError } from "@stll/case-law-adapters/publisher-read";
import { relayAdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { FetchBoundaryError } from "@stll/errors";
import type { FailureGrade, FailureReason } from "@stll/errors";
import {
  INGESTION_STOP_KIND,
  type IngestionStopKind,
} from "@stll/legal-atlas/ingestion-cycle";

import { failureSink, gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/lib/rate-limit/publisher-request-gate";
import {
  publisherRefusalFixture,
  readPublisherFixture,
} from "@/api/tests/helpers/publisher-read";

import {
  AdapterFetchError,
  ingestionStopKindOf,
  TimeoutError,
} from "./tagged-errors";

registerSharedPublisherGate();

const adapterError = (cause: unknown) =>
  new AdapterFetchError({
    adapterKey: "pl-tk",
    cursor: "merits:1,0,0",
    message: "Page failed",
    cause,
  });

const EXPECTED_GRADING = {
  source_unreachable: { grade: "transient", reason: "upstream_unavailable" },
  publisher_refusal: { grade: "anticipated", reason: "publisher_refused" },
  adapter_error: { grade: "defect", reason: "tagged_failure" },
  deadline: { grade: "defect", reason: "timeout_unbounded" },
  internal_error: { grade: "defect", reason: "tagged_failure" },
} as const satisfies Record<
  AdapterFetchError["stopKind"],
  { grade: FailureGrade; reason: FailureReason }
>;

const failedGate = async () =>
  await withPublisherGateFixture(
    {
      redis: () => {
        throw new Error("Gate operation failed");
      },
      sleep: async () => undefined,
    },
    async () => await plTkSessionCooldown.read("merits:1,0,0"),
  );

const expectGrading = (error: AdapterFetchError) => {
  expect(
    gradeFailure(
      readEvidence(error),
      failureSink({ event: "ingestion.test", expected: [] }),
    ),
  ).toMatchObject(EXPECTED_GRADING[error.stopKind]);
};

// Exported so the compiler keeps checking constructions nothing calls.
export const cannotConstructClassification = () => {
  const context = { adapterKey: "pl-tk", cursor: null, message: "Page read" };
  const generic = new AdapterFetchError({
    ...context,
    // @ts-expect-error The generic constructor accepts transport facts, not a kind.
    stopKind: "publisher_refusal",
  });
  // @ts-expect-error Only the publisher-page classifier can construct this error.
  const page = new PublisherPageError(Symbol("test classification"), {
    ...context,
    reason: "interstitial",
  });
  return [generic, page];
};

describe("ingestion failure kinds", () => {
  test("a plain cause cannot choose a kind and a subclass cannot overwrite it", async () => {
    const forged = {
      type: "refused",
      status: 403,
      httpStatus: 429,
      scope: "source",
      cause: { kind: "http-status", retryAfter: null },
    };
    expect(adapterError(forged).stopKind).toBe("adapter_error");
    expect(
      adapterError(
        await readPublisherFixture({ adapterKey: "pl-tk", status: 403 }),
      ).stopKind,
    ).toBe("publisher_refusal");
    class AttemptedOverrideError extends AdapterFetchError {
      override readonly name = "AttemptedOverrideError";
      override readonly stopKind = INGESTION_STOP_KIND.PUBLISHER_REFUSAL;
    }
    expect(
      () =>
        new AttemptedOverrideError({
          adapterKey: "pl-tk",
          cursor: null,
          message: "Page failed",
        }),
    ).toThrow(TypeError);
    const checked = readPublisherTextPage({
      adapterKey: "pl-tk",
      cursor: null,
      body: "",
      headers: new Headers({ "Retry-After": "30" }),
      isEmpty: () => false,
      inspect: () => Result.err({ type: "expected-content-missing" }),
    });
    expect(checked.isErr() && checked.error.stopKind).toBe("publisher_refusal");
  });

  test("a failed publisher gate operation is internal", async () => {
    const gate = await failedGate();
    const error = gate.isErr() ? gate.error : panic("Expected a gate failure");
    expect(error.stopKind).toBe("internal_error");
    expectGrading(error);
  });

  const examples = {
    source_unreachable: adapterError(
      new DOMException("Timeout", "TimeoutError"),
    ),
    adapter_error: adapterError(new SyntaxError("Invalid source row")),
    deadline: adapterError(new DOMException("Canceled", "AbortError")),
  } satisfies Record<
    Exclude<
      AdapterFetchError["stopKind"],
      "internal_error" | "publisher_refusal"
    >,
    AdapterFetchError
  >;

  for (const stopKind of [
    "source_unreachable",
    "adapter_error",
    "deadline",
  ] as const satisfies readonly (keyof typeof examples)[]) {
    const error = examples[stopKind];
    test(`grades declared ${stopKind} outcomes through the real grader`, () => {
      expect(error.stopKind).toBe(stopKind);
      expectGrading(error);
    });
  }

  test("grades a transport refusal through the real grader", async () => {
    const refusal = await publisherRefusalFixture({ adapterKey: "pl-tk" });
    expect(refusal.stopKind).toBe("publisher_refusal");
    expectGrading(refusal);
  });

  for (const httpStatus of [
    401, 403, 429, 408, 500, 502, 503, 504, 200, 400, 404,
  ]) {
    test(`classifies HTTP ${httpStatus} at the ingestion boundary`, () => {
      let expected: IngestionStopKind = "adapter_error";
      if (httpStatus >= 500 || httpStatus === 408 || httpStatus < 300) {
        expected = "source_unreachable";
      }
      const error = new AdapterFetchError({
        adapterKey: "pl-tk",
        cursor: null,
        message: "Publisher response",
        httpStatus,
      });
      expect(error.stopKind).toBe(expected);
      expectGrading(error);
      expect(ingestionStopKindOf(new Error("Wrapped", { cause: error }))).toBe(
        expected,
      );
      expect(
        adapterError(
          new FetchBoundaryError({
            url: "https://example.com",
            status: httpStatus,
            message: "Response failed",
          }),
        ).stopKind,
      ).toBe("adapter_error");
    });
  }

  test.each([
    {
      shape: "statusless retry failure",
      cause: new FetchBoundaryError({
        url: "https://example.com",
        message: "Fetch failed after retries",
      }),
    },
    {
      shape: "empty reply after TLS",
      cause: Object.assign(new TypeError("Empty reply from server"), {
        code: "ECONNRESET",
      }),
    },
    {
      shape: "TLS close during body read",
      cause: Object.assign(new TypeError("message omitted"), {
        code: "ERR_TLS_CONNECTION_CLOSED",
      }),
    },
  ])("classifies $shape through every adapter wrapper", ({ cause }) => {
    expectGrading(adapterError(cause));
    expectGrading(adapterError(new Error("Retry failed", { cause })));
    expect(adapterError(cause).stopKind).toBe("source_unreachable");
    expect(adapterError(new Error("Retry failed", { cause })).stopKind).toBe(
      "source_unreachable",
    );
    expect(ingestionStopKindOf(cause, "adapter")).toBe("source_unreachable");
    expect(ingestionStopKindOf(cause)).toBe("internal_error");
  });

  test("transport grading keeps the observed status if diagnostic fields change", async () => {
    const response = await readPublisherFixture({
      adapterKey: "pl-tk",
      status: 503,
    });
    if (response.type !== "unavailable" || response.cause.kind !== "status") {
      panic("Expected a status read from transport");
    }
    const error = publisherReadStatusError(
      Object.assign(response.cause, { status: 429 }),
      "https://example.com",
      "Response unavailable",
    );
    expect(error.status).toBe(503);
    Object.assign(error, { status: 429 });
    expect(adapterError(error).stopKind).toBe("source_unreachable");
  });

  test("a body-read connection reset is a source failure", () => {
    const cause = Object.assign(new TypeError("message omitted"), {
      code: "ConnectionClosed",
    });
    expect(adapterError(cause).stopKind).toBe("source_unreachable");
    expect(ingestionStopKindOf(cause, "adapter")).toBe("source_unreachable");
    expect(ingestionStopKindOf(cause)).toBe("internal_error");
  });

  test("request timeouts are outages while caller aborts remain deadlines", () => {
    const requestTimeout = new DOMException(
      "The operation timed out",
      "TimeoutError",
    );
    expect(adapterError(requestTimeout).stopKind).toBe("source_unreachable");
    expect(ingestionStopKindOf(requestTimeout)).toBe("source_unreachable");
    const callerAbort = new DOMException("Unable to connect", "AbortError");
    expect(adapterError(callerAbort).stopKind).toBe("deadline");
    expect(ingestionStopKindOf(callerAbort)).toBe("deadline");
    expect(
      adapterError(
        new FetchBoundaryError({
          url: "https://example.com",
          message: "Request failed",
          cause: callerAbort,
        }),
      ).stopKind,
    ).toBe("deadline");
    const connectTimeout = Object.assign(new TypeError("message omitted"), {
      code: "ETIMEDOUT",
    });
    expect(adapterError(connectTimeout).stopKind).toBe("source_unreachable");
  });

  test("internal write and database failures do not become adapter defects", () => {
    const databaseTimeout = new TimeoutError({
      message: "Database budget exceeded",
      label: "write",
      timeoutMs: 1, // timeout under test
    });
    expect(ingestionStopKindOf(databaseTimeout)).toBe("internal_error");
    expect(adapterError(databaseTimeout).stopKind).toBe("internal_error");
    expect(ingestionStopKindOf(new Error("Storage unavailable"))).toBe(
      "internal_error",
    );
    expect(adapterError(new SyntaxError("Invalid source row")).stopKind).toBe(
      "adapter_error",
    );
  });

  test("relays a typed cause through the CJEU SPARQL request context", async () => {
    const gated = await failedGate();
    const cause = gated.isErr()
      ? gated.error
      : panic("Expected a gate failure");
    const relayed = relayAdapterFetchError(cause, {
      cursor: "2026-06-11",
      message: `CJEU SPARQL error: ${cause.message}`,
    });
    expect(relayed.cause).toBe(cause);
    expect(relayed.cursor).toBe("2026-06-11");
    expect(relayed.stopKind).toBe("internal_error");
  });
});

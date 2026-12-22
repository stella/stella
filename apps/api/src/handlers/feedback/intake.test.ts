import { Result } from "better-result";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { FEEDBACK_LIMITS } from "@stll/api-contract/feedback";
import type { FeedbackSubmitResponse } from "@stll/api-contract/feedback";

import {
  MAX_RAW_FEEDBACK_BODY_CHARS,
  PUBLIC_FEEDBACK_GLOBAL_RATE_LIMIT_PER_HOUR,
  receivePublicFeedback,
} from "@/api/handlers/feedback/intake";
import { createFeedbackIntakeGuards } from "@/api/handlers/feedback/intake-guards";
import { feedbackPublicRoute } from "@/api/handlers/feedback/routes";
import { FeedbackStoreError } from "@/api/handlers/feedback/submit";
import type { submitFeedbackReport } from "@/api/handlers/feedback/submit";
import { createHttpApp } from "@/api/http/app";
import { createResponseSet } from "@/api/http/context";
import { toResponse } from "@/api/http/respond";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { serveForTest } from "@/api/tests/helpers/test-server";

beforeEach(() => {
  submitMock.mockClear();
});

const SUBMIT_RESPONSE: FeedbackSubmitResponse = {
  receipt: "FB-7K2M-9QXZ",
  redactions: 0,
  deduplicated: false,
  deliveries: [{ channel: "email", status: "delivered" }],
  stored: true,
};

const submitMock = mock<typeof submitFeedbackReport>(async () =>
  Result.ok(SUBMIT_RESPONSE),
);

const receiveForTest = async ({
  deps,
  ...input
}: Parameters<typeof receivePublicFeedback>[0]) =>
  toResponse(
    await receivePublicFeedback({
      ...input,
      deps: { submit: submitMock, ...deps },
    }),
    createResponseSet(),
  );

// In-memory-only guards: force the Redis path to throw so every call falls back
// to the deterministic in-process counters.
const memoryGuards = () =>
  createFeedbackIntakeGuards({
    createRedis: () => ({
      send: async () => {
        throw new Error("no redis in test");
      },
    }),
    onRedisError: () => undefined,
  });

const raw = (overrides?: Record<string, unknown>): string =>
  JSON.stringify({
    kind: "bug",
    area: "documents",
    title: "read_document returns empty",
    whatHappened: "Called read_document on a large PDF; the body was empty.",
    ...overrides,
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const readErrorCode = async (
  response: Response,
): Promise<string | undefined> => {
  const payload: unknown = await response.json();
  if (!isRecord(payload) || !isRecord(payload["error"])) {
    return undefined;
  }
  const code = payload["error"]["code"];
  return typeof code === "string" ? code : undefined;
};

describe("public feedback intake", () => {
  beforeEach(() => {
    submitMock.mockClear();
  });

  test("answers with the submit response and passes an intake reporter", async () => {
    const response = await receiveForTest({
      rawBody: raw({ instance: "self-hosted" }),
      clientIp: "203.0.113.5",
      deps: { guards: memoryGuards() },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(SUBMIT_RESPONSE);
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(submitMock.mock.calls.at(0)?.[0]).toMatchObject({
      reporter: { via: "intake" },
      instance: "self-hosted",
    });
  });

  test("keeps `instance` out of the report the service stores", async () => {
    await receiveForTest({
      rawBody: raw({ instance: "self-hosted" }),
      clientIp: "203.0.113.16",
      deps: { guards: memoryGuards() },
    });

    const input = submitMock.mock.calls.at(0)?.[0].input;
    expect(input).not.toHaveProperty("instance");
  });

  test("rate-limits after 5 submissions from one IP", async () => {
    const deps = { guards: memoryGuards() };
    const ip = "203.0.113.8";

    for (let index = 0; index < 5; index += 1) {
      const ok = await receiveForTest({
        rawBody: raw({ title: `report ${index}` }),
        clientIp: ip,
        deps,
      });
      expect(ok.status).toBe(200);
    }

    const blocked = await receiveForTest({
      rawBody: raw({ title: "report 6" }),
      clientIp: ip,
      deps,
    });

    expect(blocked.status).toBe(429);
    expect(await readErrorCode(blocked)).toBe("rate_limited");
    // The refusal happens before the service is reached.
    expect(submitMock).toHaveBeenCalledTimes(5);
  });

  test("shares the feedback budget across one IPv6 /64 and separates adjacent networks", async () => {
    const deps = { guards: memoryGuards() };
    for (let index = 1; index <= 5; index += 1) {
      const response = await receiveForTest({
        rawBody: raw({ title: `report ${index}` }),
        clientIp: `2001:db8:abcd:1234::${index}`,
        deps,
      });
      expect(response.status).toBe(200);
    }
    const blocked = await receiveForTest({
      rawBody: raw({ title: "report 6" }),
      clientIp: "2001:0DB8:ABCD:1234:ffff:ffff:ffff:ffff",
      deps,
    });
    expect(blocked.status).toBe(429);
    expect(await readErrorCode(blocked)).toBe("rate_limited");
    expect(submitMock).toHaveBeenCalledTimes(5);

    const otherNetwork = await receiveForTest({
      rawBody: raw({ title: "other network" }),
      clientIp: "2001:db8:abcd:1235::1",
      deps,
    });
    expect(otherNetwork.status).toBe(200);
    expect(submitMock).toHaveBeenCalledTimes(6);
  });

  test("caps delivery across rotating client addresses", async () => {
    const deps = { guards: memoryGuards() };
    for (
      let index = 0;
      index < PUBLIC_FEEDBACK_GLOBAL_RATE_LIMIT_PER_HOUR;
      index += 1
    ) {
      const response = await receiveForTest({
        rawBody: raw({ title: `distributed report ${index}` }),
        clientIp: `198.51.100.${index}`,
        deps,
      });
      expect(response.status).toBe(200);
    }

    const blocked = await receiveForTest({
      rawBody: raw({ title: "distributed report over budget" }),
      clientIp: "203.0.113.250",
      deps,
    });

    expect(blocked.status).toBe(429);
    expect(await readErrorCode(blocked)).toBe("rate_limited");
    expect(submitMock).toHaveBeenCalledTimes(
      PUBLIC_FEEDBACK_GLOBAL_RATE_LIMIT_PER_HOUR,
    );
  });

  test("answers 503 when the report could not be stored", async () => {
    const failing = mock<typeof submitFeedbackReport>(async () =>
      Result.err(new FeedbackStoreError({ message: "nope" })),
    );

    const response = await receiveForTest({
      rawBody: raw(),
      clientIp: "203.0.113.14",
      deps: { guards: memoryGuards(), submit: failing },
    });

    expect(response.status).toBe(503);
    expect(await readErrorCode(response)).toBe("internal_error");
  });

  test("schema rejects an oversized whatHappened (422)", async () => {
    const response = await receiveForTest({
      rawBody: raw({ whatHappened: "x".repeat(4001) }),
      clientIp: "203.0.113.10",
      deps: { guards: memoryGuards() },
    });

    expect(response.status).toBe(422);
    expect(await readErrorCode(response)).toBe("validation_error");
    expect(submitMock).not.toHaveBeenCalled();
  });

  test("schema rejects unknown keys (422)", async () => {
    const response = await receiveForTest({
      rawBody: raw({ severity: "high" }),
      clientIp: "203.0.113.11",
      deps: { guards: memoryGuards() },
    });

    expect(response.status).toBe(422);
    expect(await readErrorCode(response)).toBe("validation_error");
  });

  test("schema rejects an unknown key inside context (422)", async () => {
    const response = await receiveForTest({
      rawBody: raw({ context: { client: "web", tenant: "acme" } }),
      clientIp: "203.0.113.18",
      deps: { guards: memoryGuards() },
    });

    expect(response.status).toBe(422);
    expect(await readErrorCode(response)).toBe("validation_error");
  });

  test("rejects a malformed JSON body (400)", async () => {
    const response = await receiveForTest({
      rawBody: "{not json",
      clientIp: "203.0.113.12",
      deps: { guards: memoryGuards() },
    });

    expect(response.status).toBe(400);
    expect(await readErrorCode(response)).toBe("validation_error");
  });

  // End-to-end through the served route table and its `bodyMode: "text"`, to
  // prove the route wires to the handler and the strict contract survives the
  // HTTP layer. The unknown-key rejection (422) is deterministic and proves the
  // strict Valibot contract runs on the raw payload rather than on a parsed
  // JSON object.
  test("route wiring: POST /public/feedback reaches the handler", async () => {
    await using app = serveForTest(
      createHttpApp({
        routes: feedbackPublicRoute,
        middleware: [errorBoundary],
      }),
    );

    const unknownKey = await app.fetch(
      new Request("http://api.test/public/feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw({ junk: 1 }),
      }),
    );

    expect(unknownKey.status).toBe(422);
    expect(unknownKey.headers.get("content-type")).toBe("application/json");
    expect(await readErrorCode(unknownKey)).toBe("validation_error");
  });

  test("the raw cap admits the worst-case report the schema accepts", () => {
    // Every cap filled with the character JSON escapes most expensively, so
    // the route's coarse byte bound can never refuse a payload the field caps
    // admit. Built from FEEDBACK_LIMITS, so raising a cap re-measures this.
    const worst = (max: number) => "\u0000".repeat(max);
    const escapedRaw = JSON.stringify({
      kind: "bug",
      area: "documents",
      title: worst(FEEDBACK_LIMITS.title),
      whatHappened: worst(FEEDBACK_LIMITS.whatHappened),
      expected: worst(FEEDBACK_LIMITS.expected),
      steps: worst(FEEDBACK_LIMITS.steps),
      evidence: worst(FEEDBACK_LIMITS.evidence),
      instance: worst(FEEDBACK_LIMITS.contextField),
      context: {
        client: "web",
        clientVersion: worst(FEEDBACK_LIMITS.contextField),
        requestId: "r".repeat(64),
        route: worst(FEEDBACK_LIMITS.contextField),
        errorReference: worst(FEEDBACK_LIMITS.contextField),
      },
    });

    expect(escapedRaw.length).toBeLessThanOrEqual(MAX_RAW_FEEDBACK_BODY_CHARS);
  });
});

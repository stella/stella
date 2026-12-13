import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";

import {
  outboundRequests,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";
import { previewVisual } from "@/api/lib/visual-preview";

import { sendSignedAwsRequest } from "./sigv4";
import type { AwsRequestRuntime } from "./sigv4";

const CREDENTIALS = {
  accessKeyId: "fixture-access-key",
  secretAccessKey: "fixture-secret-key",
};
const START_MS = Date.parse("2026-10-01T12:00:00Z");

type Received = { authorization: string; amzDate: string; token: string };

/** A service on a real socket that gives its answers in order, then 200. */
const startService = (...answers: (() => Response | Promise<Response>)[]) => {
  const received: Received[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      received.push({
        authorization: request.headers.get("authorization") ?? "",
        amzDate: request.headers.get("x-amz-date") ?? "",
        token: request.headers.get("x-amz-security-token") ?? "",
      });
      await request.arrayBuffer();
      const answer = answers[received.length - 1];
      return answer === undefined
        ? Response.json({ ok: true })
        : await answer();
    },
  });
  return {
    server,
    received,
    [Symbol.asyncDispose]: async () => await server.stop(true),
  };
};

type FixtureRuntimeOptions = {
  port: number;
  env?: Record<string, string>;
  sleep?: AwsRequestRuntime["sleep"];
  /** How far one attempt moves the fixture's clock. */
  attemptMs?: number;
};

/**
 * The production transport, connected to the fixture's port instead of AWS.
 * Waits only advance the fixture's clock.
 */
const fixtureRuntime = ({
  port,
  env = {},
  sleep,
  attemptMs = 0,
}: FixtureRuntimeOptions) => {
  const delays: number[] = [];
  let now = START_MS;
  const runtime: AwsRequestRuntime = {
    env: () => env,
    now: () => now,
    random: () => 0.5,
    sleep:
      sleep ??
      (async (milliseconds) => {
        delays.push(milliseconds);
        now += 1000;
        await Promise.resolve();
      }),
    send: async ({ url, timeout, redirect, ...request }) => {
      const { pathname, search } = new URL(url);
      now += attemptMs;
      return await outboundRequests.resolvedBytes({
        ...request,
        addresses: [{ address: "127.0.0.1", family: 4 }],
        url: new URL(`http://127.0.0.1:${port}${pathname}${search}`),
        timeoutMs: timeout.ms, // timeout: the request's own remaining budget
        timeoutPolicy: timeout.type,
        redirect,
      });
    },
  };
  return { runtime, delays };
};

const request = {
  method: "POST",
  url: "https://sqs.eu-central-1.amazonaws.com/",
  region: "eu-central-1",
  service: "sqs",
  body: "{}",
  maxBytes: 1024,
  timeoutMs: 10_000,
  credentials: CREDENTIALS,
} as const;

const failure =
  (status: number, body: unknown = {}) =>
  () =>
    Response.json(body, { status });

describe("a request with the transient retry policy", () => {
  test.each([429, 500, 502, 503, 504])(
    "is repeated after HTTP %i",
    async (status) => {
      await using service = startService(failure(status));
      const { runtime } = fixtureRuntime({ port: service.server.port ?? 0 });

      const sent = await sendSignedAwsRequest(
        { ...request, retry: "transient" },
        runtime,
      );

      expect(sent.isOk()).toBe(true);
      expect(service.received).toHaveLength(2);
    },
  );

  test("is repeated after a throttling code on HTTP 400, with a longer backoff", async () => {
    const throttled = failure(400, {
      __type: "com.amazonaws.sqs#ThrottlingException",
    });
    await using service = startService(throttled, throttled);
    const { runtime, delays } = fixtureRuntime({
      port: service.server.port ?? 0,
    });

    const sent = await sendSignedAwsRequest(
      { ...request, retry: "transient" },
      runtime,
    );

    expect(sent.isOk()).toBe(true);
    expect(delays).toEqual([250, 500]);
  });

  test.each([
    [400, { __type: "com.amazonaws.sqs#InvalidParameterValue" }],
    [400, {}],
    [403, { __type: "AccessDeniedException" }],
    [403, { __type: "ThrottlingException" }],
    [404, {}],
    [501, {}],
  ])("is not repeated after HTTP %i %j", async (status, body) => {
    await using service = startService(failure(status, body));
    const { runtime, delays } = fixtureRuntime({
      port: service.server.port ?? 0,
    });

    const sent = await sendSignedAwsRequest(
      { ...request, retry: "transient" },
      runtime,
    );

    expect(sent.isErr() && sent.error).toMatchObject({
      reason: "http-error",
      status,
    });
    expect(service.received).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  test("stops after three attempts and returns the last failure", async () => {
    await using service = startService(
      failure(500),
      failure(502),
      failure(503),
    );
    const { runtime, delays } = fixtureRuntime({
      port: service.server.port ?? 0,
    });

    const sent = await sendSignedAwsRequest(
      { ...request, retry: "transient" },
      runtime,
    );

    expect(sent.isErr() && sent.error.status).toBe(503);
    expect(service.received).toHaveLength(3);
    expect(delays).toEqual([50, 100]);
  });

  test("is repeated after the connection breaks without an answer", async () => {
    let connections = 0;
    const server = createServer((socket) => {
      connections += 1;
      socket.on("error", () => undefined);
      socket.on("data", () => {
        socket.resetAndDestroy();
      });
    });
    const { promise: listening, resolve } = Promise.withResolvers<undefined>();
    server.listen(0, "127.0.0.1", () => resolve(undefined));
    await listening;
    const address = server.address();
    const port = typeof address === "object" ? (address?.port ?? 0) : 0;
    const { runtime } = fixtureRuntime({ port });

    const sent = await sendSignedAwsRequest(
      { ...request, retry: "transient" },
      runtime,
    );
    server.close();

    expect(sent.isErr() && sent.error.reason).toBe("transport");
    expect(connections).toBe(3);
  });

  test("is not repeated when the client refuses the answer", async () => {
    await using service = startService(() => new Response("x".repeat(2048)));
    const { runtime } = fixtureRuntime({ port: service.server.port ?? 0 });

    const sent = await sendSignedAwsRequest(
      { ...request, retry: "transient" },
      runtime,
    );

    expect(sent.isErr() && sent.error.cause).toBeInstanceOf(
      SafeOutboundFetchError,
    );
    expect(service.received).toHaveLength(1);
  });

  test("signs every attempt with the current time and the current credentials", async () => {
    let issued = 0;
    using credentials = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        issued += 1;
        return Response.json({
          AccessKeyId: `role-key-${issued}`,
          SecretAccessKey: `role-secret-${issued}`,
          Token: `role-token-${issued}`,
        });
      },
    });
    await using service = startService(failure(500));
    const { runtime } = fixtureRuntime({
      port: service.server.port ?? 0,
      env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: credentials.url.href },
    });

    const sent = await sendSignedAwsRequest(
      { ...request, credentials: undefined, retry: "transient" },
      runtime,
    );

    expect(sent.isOk()).toBe(true);
    expect(
      service.received.map(({ amzDate, token }) => [amzDate, token]),
    ).toEqual([
      ["20261001T120000Z", "role-token-1"],
      ["20261001T120001Z", "role-token-2"],
    ]);
    const [first, second] = service.received.map(
      ({ authorization }) => authorization,
    );
    expect(first).toContain("Credential=role-key-1/");
    expect(second).toContain("Credential=role-key-2/");
    const signature = (header: string | undefined) =>
      header?.split("Signature=").at(1);
    expect(signature(first)).toMatch(/^[0-9a-f]{64}$/u);
    expect(signature(second)).not.toBe(signature(first));
  });

  test("reads container credentials again after a failed read", async () => {
    let reads = 0;
    using credentials = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        reads += 1;
        return reads === 1
          ? new Response(null, { status: 500 })
          : Response.json({
              AccessKeyId: "role-key",
              SecretAccessKey: "role-secret",
              Token: "role-token",
            });
      },
    });
    await using service = startService();
    const { runtime } = fixtureRuntime({
      port: service.server.port ?? 0,
      env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: credentials.url.href },
    });

    const sent = await sendSignedAwsRequest(
      { ...request, credentials: undefined, retry: "transient" },
      runtime,
    );

    expect(sent.isOk()).toBe(true);
    expect(reads).toBe(2);
    expect(service.received).toHaveLength(1);
  });
});

describe("the caller's budget", () => {
  test("an abort during an attempt is not followed by another", async () => {
    const controller = new AbortController();
    await using service = startService(() => {
      controller.abort();
      return Response.json({}, { status: 500 });
    });
    const { runtime, delays } = fixtureRuntime({
      port: service.server.port ?? 0,
    });

    const sent = await sendSignedAwsRequest(
      { ...request, retry: "transient", signal: controller.signal },
      runtime,
    );

    expect(sent.isErr()).toBe(true);
    expect(service.received).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  test("an abort during the wait ends the call without another attempt", async () => {
    const controller = new AbortController();
    await using service = startService(failure(500));
    const { runtime } = fixtureRuntime({
      port: service.server.port ?? 0,
      // Ends on the signal alone, as a wait longer than the test would.
      sleep: async (_milliseconds, signal) => {
        const { promise, resolve } = Promise.withResolvers<undefined>();
        signal.addEventListener("abort", () => resolve(undefined), {
          once: true,
        });
        controller.abort();
        await promise;
      },
    });

    const sent = await sendSignedAwsRequest(
      { ...request, retry: "transient", signal: controller.signal },
      runtime,
    );

    expect(sent.isErr() && sent.error.status).toBe(500);
    expect(service.received).toHaveLength(1);
  });

  test("a wait that would outlast the budget is not started", async () => {
    await using service = startService(failure(429));
    const { runtime, delays } = fixtureRuntime({
      port: service.server.port ?? 0,
      // Leaves 200 ms, and the first throttling wait here is 250 ms.
      attemptMs: request.timeoutMs - 200,
    });

    const sent = await sendSignedAwsRequest(
      { ...request, retry: "transient" },
      runtime,
    );

    expect(sent.isErr() && sent.error.status).toBe(429);
    expect(service.received).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  test("an answer that stalls ends at the budget and is not requested again", async () => {
    await using service = startService(
      () =>
        new Response(
          new ReadableStream({
            start: (controller) => {
              controller.enqueue(new TextEncoder().encode("{"));
            },
          }),
        ),
    );
    const { runtime } = fixtureRuntime({ port: service.server.port ?? 0 });

    const sent = await sendSignedAwsRequest(
      {
        ...request,
        retry: "transient",
        timeoutMs: 1000, // timeout under test
      },
      runtime,
    );

    expect(sent.isErr() && sent.error.reason).toBe("transport");
    expect(service.received).toHaveLength(1);
  });
});

describe("the service's error code", () => {
  test.each([
    [
      { __type: "com.amazonaws.sqs#QueueDoesNotExist" },
      {},
      "QueueDoesNotExist",
    ],
    [{ Code: "AccessDenied" }, {}, "AccessDenied"],
    [
      { message: "denied" },
      { "x-amzn-errortype": "AccessDeniedException:http://internal.amazon/" },
      "AccessDeniedException",
    ],
    // Anything that is not a bounded token is dropped, not shortened.
    [{ __type: "x".repeat(65) }, {}, "http-error"],
    [{ __type: "Denied for anna@example.test" }, {}, "http-error"],
    [{ message: "AccessDenied" }, {}, "http-error"],
    [["AccessDenied"], {}, "http-error"],
  ])("of %j %j is kept as %s", async (body, headers, code) => {
    await using service = startService(() =>
      Response.json(body, { status: 403, headers }),
    );
    const { runtime } = fixtureRuntime({ port: service.server.port ?? 0 });

    const sent = await sendSignedAwsRequest(
      { ...request, retry: "none" },
      runtime,
    );

    expect(sent.isErr() && sent.error.code).toBe(code);
    expect(sent.isErr() && sent.error.message).toBe(
      "AWS sqs request failed with HTTP 403",
    );
  });
});

test("a visual preview is invoked once, whatever the failure", async () => {
  await using service = startService(failure(503));
  const { runtime, delays } = fixtureRuntime({
    port: service.server.port ?? 0,
    env: {
      AWS_ACCESS_KEY_ID: CREDENTIALS.accessKeyId,
      AWS_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey,
    },
  });

  const preview = await previewVisual({
    document: "<body>Quarterly figures</body>",
    functionArn:
      "arn:aws:lambda:eu-central-1:123456789012:function:visual-preview",
    requestRuntime: runtime,
  });

  expect(Result.isError(preview)).toBe(true);
  expect(service.received).toHaveLength(1);
  expect(delays).toEqual([]);
});

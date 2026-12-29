import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createServer } from "node:http";
import type { RequestListener, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { deferred, settledWithin, waitFor } from "@stll/test-kit";

import {
  fetchStreamWithResolvedAddress,
  fetchWithResolvedAddress,
} from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { fetchStreamFollowingRedirects } from "@/api/lib/redirect-fetch";
import {
  isOutboundResponseTooLarge,
  OUTBOUND_IPV6_POLICY,
  OUTBOUND_URL_LENGTH,
  OUTBOUND_USER_AGENT,
  parseSafeOutboundUrl,
  responseBodyToReadableStream,
  validateOutboundFetchTarget,
} from "@/api/lib/safe-outbound-fetch";
import { outboundPermitContract } from "@/api/lib/safe-outbound-fetch.type-test";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const fetchMetadataAt = async ({
  port,
  totalTimeoutMs = HAPPY_PATH_TIMEOUT_MS,
  signal,
}: {
  port: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
}) =>
  await fetchWithResolvedAddress({
    permit: grantThirdPartyOutboundPermit(),
    addresses: [{ address: "127.0.0.1", family: 4 }],
    transfer: { type: "bounded-metadata", totalTimeoutMs },
    signal,
    url: new URL(`http://metadata.example.test:${port}/metadata`),
  });

const REQUESTS = [
  { answer: "bytes", send: fetchWithResolvedAddress },
  { answer: "a stream", send: fetchStreamWithResolvedAddress },
] as const;

/** A second loopback address every machine of its kind has: a Linux container
 *  may lack IPv6, and macOS answers on 127.0.0.1 alone of the IPv4 ones. */
const SECOND_LOOPBACK =
  process.platform === "linux"
    ? ({ address: "127.0.0.2", family: 4 } as const)
    : ({ address: "::1", family: 6 } as const);

/** Two servers that differ in their address alone. */
const NAMESAKES = [
  { address: "127.0.0.1", family: 4, name: "first" },
  { ...SECOND_LOOPBACK, name: "second" },
] as const;

/** A server that answers with its name; null where the port is in use. */
const startNamesake = async (
  { address, name }: (typeof NAMESAKES)[number],
  port: number,
) => {
  let connections = 0;
  const server = createServer((_request, response) => {
    response.end(name);
  });
  server.on("connection", () => {
    connections += 1;
  });
  const listening = Promise.withResolvers<boolean>();
  server.once("error", () => {
    listening.resolve(false);
  });
  server.listen(port, address, () => {
    listening.resolve(true);
  });
  if (!(await listening.promise)) {
    return null;
  }
  const bound = server.address();
  if (bound === null || typeof bound === "string") {
    return panic("Expected a TCP server address");
  }
  return {
    port: bound.port,
    connections: () => connections,
    stop: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
};

const NAMESAKE_PORT_ATTEMPTS = 5;

type NamesakeServer = NonNullable<Awaited<ReturnType<typeof startNamesake>>>;

/** Starts both servers at one port, looking for one that is free for both. */
const startNamesakes = async (
  attemptsLeft = NAMESAKE_PORT_ATTEMPTS,
): Promise<{ first: NamesakeServer; second: NamesakeServer }> => {
  const first =
    (await startNamesake(NAMESAKES[0], 0)) ?? panic("No port is free");
  const second = await startNamesake(NAMESAKES[1], first.port);
  if (second === null) {
    await first.stop();
    return attemptsLeft === 0
      ? panic("No port is free at both addresses")
      : await startNamesakes(attemptsLeft - 1);
  }
  return { first, second };
};

// Runs `scenario` and fails if anything throws into the process meanwhile: a
// late body event written into a closed stream would surface here. The test
// runner fails a test on an unhandled rejection by itself; waiting one turn
// before returning keeps one raised by the scenario inside the test that
// caused it.
const withoutUncaughtErrors = async (scenario: () => Promise<void>) => {
  const uncaught: unknown[] = [];
  const recordUncaught = (error: unknown) => {
    uncaught.push(error);
  };
  process.on("uncaughtException", recordUncaught);
  try {
    await scenario();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  } finally {
    process.off("uncaughtException", recordUncaught);
  }
  expect(uncaught).toEqual([]);
};

describe("bounded metadata transfers", () => {
  test("a progressing slow-drip body still expires at the total deadline", async () => {
    let chunks = 0;
    const completeAfter = 40;
    let dripTarget: { write: (chunk: string) => void; end: () => void } | null =
      null;
    await withHttpServer(
      (_request, response) => {
        response.writeHead(200);
        response.write("start");
        chunks++;
        dripTarget = response;
        response.on("close", () => {
          dripTarget = null;
        });
      },
      async (port) => {
        let settled:
          { value: Awaited<ReturnType<typeof fetchMetadataAt>> } | undefined;
        const pending = fetchMetadataAt({ port, totalTimeoutMs: 200 }).then(
          (value) => {
            settled = { value };
            return value;
          },
        );
        // Each re-check drips one more byte while the transfer is admitted,
        // so the body keeps progressing until the total deadline ends it.
        const { value: result } = await waitFor(
          () => {
            if (settled === undefined && dripTarget !== null) {
              chunks++;
              dripTarget.write(".");
              if (chunks === completeAfter) {
                dripTarget.end();
              }
            }
            return settled;
          },
          {
            description: "the slow-drip transfer to settle",
            intervalMs: 10,
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          },
        );
        await pending;
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
          expect(result.error.message).toBe("Request timed out");
        }
        expect(chunks).toBeGreaterThan(1);
        expect(chunks).toBeLessThan(completeAfter);
      },
    );
  });

  test("the fixed 64 KiB cap rejects even one extra byte", async () => {
    await withHttpServer(
      (_request, response) => {
        response.end("x".repeat(64 * 1024 + 1));
      },
      async (port) => {
        const result = await fetchMetadataAt({ port });
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
          expect(result.error.message).toBe(
            "Response body exceeded size limit",
          );
          expect(isOutboundResponseTooLarge(result.error)).toBe(true);
        }
      },
    );
  });

  test("redirects are refused without following a new destination", async () => {
    let requests = 0;
    let host: string | undefined;
    const closed = Promise.withResolvers<boolean>();
    await withHttpServer(
      (request, response) => {
        requests++;
        host = request.headers.host;
        response.writeHead(302, {
          Location: "https://elsewhere.example/target",
        });
        // The body stays open, so only the client can end the connection.
        response.write("redirect body");
        response.on("close", () => {
          closed.resolve(true);
        });
      },
      async (port) => {
        const result = await fetchMetadataAt({ port, totalTimeoutMs: 200 });
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
          expect(result.error.message).toBe("Redirects are not allowed");
        }
        const observedClosed = await settledWithin(closed.promise, {
          description: "the refused redirect's connection to close",
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
        });
        expect(observedClosed).toBe(true);
        expect(requests).toBe(1);
        expect(host).toBe(`metadata.example.test:${port}`);
      },
    );
  });

  test("caller abort ends an admitted body and preserves its reason", async () => {
    const controller = new AbortController();
    const reason = new Error("metadata caller stopped");
    let admitted = false;
    await withHttpServer(
      (_request, response) => {
        admitted = true;
        response.writeHead(200);
        response.write("partial");
        controller.abort(reason);
      },
      async (port) => {
        const result = await fetchMetadataAt({
          port,
          totalTimeoutMs: 200,
          signal: controller.signal,
        });
        expect(admitted).toBe(true);
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
          expect(result.error.cause).toBe(reason);
        }
      },
    );
  });
});

describe("fetchWithResolvedAddress", () => {
  test("connects to the pre-resolved address while preserving the URL host", async () => {
    await withHttpServer(
      (request, response) => {
        response.end(request.headers.host ?? "");
      },
      async (port) => {
        const result = await fetchWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 1024,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/probe`),
        });

        expect(Result.isOk(result)).toBe(true);
        if (Result.isError(result)) {
          throw result.error;
        }

        expect(new TextDecoder().decode(result.value.body)).toBe(
          `example.test:${port}`,
        );
      },
    );
  });

  test("names stella as the User-Agent unless the caller names one", async () => {
    await withHttpServer(
      (request, response) => {
        response.end(request.headers["user-agent"] ?? "(none)");
      },
      async (port) => {
        const userAgentSent = async (headers?: Record<string, string>) => {
          const result = await fetchWithResolvedAddress({
            permit: grantThirdPartyOutboundPermit(),
            addresses: [{ address: "127.0.0.1", family: 4 }],
            maxBytes: 1024,
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            url: new URL(`http://example.test:${port}/probe`),
            ...(headers === undefined ? {} : { headers }),
          });
          if (Result.isError(result)) {
            throw result.error;
          }
          return new TextDecoder().decode(result.value.body);
        };

        expect(await userAgentSent()).toBe(OUTBOUND_USER_AGENT);
        expect(OUTBOUND_USER_AGENT).toStartWith("stella-api/");
        expect(await userAgentSent({ "User-Agent": "stella-ingestion" })).toBe(
          "stella-ingestion",
        );
      },
    );
  });

  test("asks for an uncompressed answer unless the caller names a coding", async () => {
    await withHttpServer(
      (request, response) => {
        response.end(request.headers["accept-encoding"] ?? "(none)");
      },
      async (port) => {
        const options = {
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 1024,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/probe`),
        } as const;
        const codings = async (headers?: Record<string, string>) => {
          const request =
            headers === undefined ? options : { ...options, headers };
          const bytes = (await fetchWithResolvedAddress(request)).unwrap();
          const stream = (
            await fetchStreamWithResolvedAddress(request)
          ).unwrap();
          return [
            new TextDecoder().decode(bytes.body),
            await new Response(stream.body).text(),
          ];
        };

        expect(await codings()).toEqual(["identity", "identity"]);
        expect(await codings({ "accept-encoding": "gzip" })).toEqual([
          "gzip",
          "gzip",
        ]);
      },
    );
  });

  test("streams name stella as the User-Agent too", async () => {
    await withHttpServer(
      (request, response) => {
        response.end(request.headers["user-agent"] ?? "(none)");
      },
      async (port) => {
        const result = await fetchStreamWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 1024,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/probe`),
        });
        if (Result.isError(result)) {
          throw result.error;
        }

        expect(await new Response(result.value.body).text()).toBe(
          OUTBOUND_USER_AGENT,
        );
      },
    );
  });

  test("falls back when the first resolved address is unreachable", async () => {
    await withHttpServer(
      (_request, response) => {
        response.end("ready");
      },
      async (port) => {
        const result = await fetchWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [
            { address: "::1", family: 6 },
            { address: "127.0.0.1", family: 4 },
          ],
          maxBytes: 1024,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/probe`),
        });

        expect(Result.isOk(result)).toBe(true);
        if (Result.isError(result)) {
          throw result.error;
        }
        expect(new TextDecoder().decode(result.value.body)).toBe("ready");
      },
    );
  });

  test("stops reading when the response exceeds the byte cap", async () => {
    await withHttpServer(
      (_request, response) => {
        response.end("0123456789");
      },
      async (port) => {
        const result = await fetchWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 4,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/large`),
        });

        expect(Result.isError(result)).toBe(true);
      },
    );
  });

  test.each([
    { body: "bytes", send: fetchWithResolvedAddress },
    { body: "a stream", send: fetchStreamWithResolvedAddress },
  ] as const)(
    "a request for $body refuses a redirect by default and closes its connection",
    async ({ send }) => {
      const closed = Promise.withResolvers<boolean>();
      await withHttpServer(
        (_request, response) => {
          response.writeHead(302, { Location: "/target" });
          // The body stays open, so only the client can end the connection.
          response.write("redirect body");
          response.on("close", () => {
            closed.resolve(true);
          });
        },
        async (port) => {
          const result = await send({
            permit: grantThirdPartyOutboundPermit(),
            addresses: [{ address: "127.0.0.1", family: 4 }],
            maxBytes: 1024,
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            url: new URL(`http://example.test:${port}/redirect`),
          });

          expect(result.isErr() && result.error.message).toBe(
            "Redirects are not allowed",
          );
          expect(
            await settledWithin(closed.promise, {
              description: "the refused redirect's connection to close",
              timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            }),
          ).toBe(true);
        },
      );
    },
  );

  test("can return redirects for callers that revalidate each hop", async () => {
    await withHttpServer(
      (_request, response) => {
        response.writeHead(302, { Location: "/target" });
        response.end();
      },
      async (port) => {
        const result = await fetchWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 1024,
          redirect: "manual",
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/redirect`),
        });

        expect(Result.isOk(result)).toBe(true);
        if (Result.isError(result)) {
          throw result.error;
        }

        expect(result.value.status).toBe(302);
        expect(result.value.headers.get("location")).toBe("/target");
      },
    );
  });

  test("header timeout permits a byte body to finish after headers arrive", async () => {
    await withHttpServer(
      (_request, response) => {
        response.writeHead(200);
        response.write("partial");
        setImmediate(() => {
          response.end("complete");
        });
      },
      async (port) => {
        const result = await fetchWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 1024,
          signal: AbortSignal.timeout(1000),
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          timeoutPolicy: "headers",
          url: new URL(`http://example.test:${port}/slow-body`),
        });
        expect(Result.isOk(result)).toBe(true);
        if (Result.isError(result)) {
          throw result.error;
        }
        expect(new TextDecoder().decode(result.value.body)).toBe(
          "partialcomplete",
        );
      },
    );
  });

  test("aborts a byte response that stops sending its body", async () => {
    const partialWritten = deferred<undefined>();
    await withHttpServer(
      (_request, response) => {
        response.writeHead(200);
        response.write("partial", () => {
          partialWritten.resolve(undefined);
        });
      },
      async (port) => {
        const controller = new AbortController();
        const pending = fetchWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 1024,
          signal: controller.signal,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/stalled`),
        });
        await partialWritten.promise;
        controller.abort();
        const result = await pending;
        expect(Result.isError(result)).toBe(true);
      },
    );
  });

  test.each(REQUESTS)(
    "a request for $answer goes to the address given for it",
    async ({ send }) => {
      const servers = await startNamesakes();
      try {
        for (const { address, family, name } of NAMESAKES) {
          const answer = await send({
            permit: grantThirdPartyOutboundPermit(),
            addresses: [{ address, family }],
            maxBytes: 1024,
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            url: new URL(`http://example.test:${servers.first.port}/name`),
          });
          expect(await new Response(answer.unwrap().body).text()).toBe(name);
        }
      } finally {
        await servers.first.stop();
        await servers.second.stop();
      }
    },
  );

  test.each(REQUESTS)(
    "a request for $answer that is aborted beforehand opens no connection",
    async ({ send }) => {
      const servers = await startNamesakes();
      const [first, second] = NAMESAKES;
      const options = {
        permit: grantThirdPartyOutboundPermit(),
        maxBytes: 1024,
        timeoutMs: HAPPY_PATH_TIMEOUT_MS,
        url: new URL(`http://example.test:${servers.first.port}/name`),
      };
      try {
        const aborted = await send({
          ...options,
          addresses: [first],
          signal: AbortSignal.abort(new Error("aborted beforehand")),
        });
        expect(aborted.isErr()).toBe(true);
        const answered = await send({ ...options, addresses: [first] });
        expect(await new Response(answered.unwrap().body).text()).toBe(
          first.name,
        );
        expect(servers.first.connections()).toBe(1);

        await servers.first.stop();
        const next = await send({ ...options, addresses: [second] });
        expect(await new Response(next.unwrap().body).text()).toBe(second.name);
      } finally {
        await servers.first.stop();
        await servers.second.stop();
      }
    },
  );

  test("rejects pre-aborted byte and stream requests without an unhandled error", async () => {
    await withHttpServer(
      (_request, response) => {
        response.end("unexpected");
      },
      async (port) => {
        const controller = new AbortController();
        const abortReason = new Error("pre-aborted");
        controller.abort(abortReason);
        for (const fetch of [
          fetchWithResolvedAddress,
          fetchStreamWithResolvedAddress,
        ]) {
          const result = await fetch({
            permit: grantThirdPartyOutboundPermit(),
            addresses: [{ address: "127.0.0.1", family: 4 }],
            maxBytes: 1024,
            signal: controller.signal,
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            url: new URL(`http://example.test:${port}/pre-aborted`),
          });
          expect(result.isErr()).toBe(true);
          if (result.isErr()) {
            expect(result.error.cause).toBe(abortReason);
          }
        }
      },
    );
  });

  test("stream redirects remain refused unless manual handling is requested", async () => {
    await withHttpServer(
      (_request, response) => {
        response.writeHead(302, { Location: "/target" });
        response.end();
      },
      async (port) => {
        const options = {
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 1024,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/redirect`),
        } as const;
        const refused = await fetchStreamWithResolvedAddress(options);
        expect(refused.isErr()).toBe(true);
        if (refused.isErr()) {
          expect(refused.error.message).toBe("Redirects are not allowed");
        }
        const manual = await fetchStreamWithResolvedAddress({
          ...options,
          redirect: "manual",
        });
        const response = manual.unwrap();
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("/target");
        await response.body.cancel();
      },
    );
  });

  const answeringStatus = async (
    status: number,
    run: (options: {
      permit: ReturnType<typeof grantThirdPartyOutboundPermit>;
      addresses: [{ address: string; family: 4 }];
      maxBytes: number;
      timeoutMs: number;
      url: URL;
    }) => Promise<void>,
  ) => {
    await withHttpServer(
      (_request, response) => {
        response.writeHead(status, { Location: "/elsewhere" });
        response.end(status === 304 ? undefined : '{"access_token":"x"}');
      },
      async (port) => {
        await run({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 1024,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/item`),
        });
      },
    );
  };

  test.each([300, 301, 302, 303, 304, 305, 306, 307, 308])(
    "a %i is refused unless the caller asks for it",
    async (status) => {
      await answeringStatus(status, async (options) => {
        for (const redirect of [undefined, "error"] as const) {
          const streamed = await fetchStreamWithResolvedAddress({
            ...options,
            redirect,
          });
          expect(streamed.isErr() && streamed.error.message).toBe(
            "Redirects are not allowed",
          );
          const read = await fetchWithResolvedAddress({ ...options, redirect });
          expect(read.isErr() && read.error.message).toBe(
            "Redirects are not allowed",
          );
        }
      });
    },
  );

  test.each([300, 301, 302, 303, 305, 306, 307, 308])(
    "a conditional read is refused a %i",
    async (status) => {
      await answeringStatus(status, async (options) => {
        const streamed = await fetchStreamWithResolvedAddress({
          ...options,
          redirect: "not-modified",
        });
        expect(streamed.isErr() && streamed.error.message).toBe(
          "Redirects are not allowed",
        );
      });
    },
  );

  test("a conditional read gets its 304, with nothing in it", async () => {
    await answeringStatus(304, async (options) => {
      const streamed = (
        await fetchStreamWithResolvedAddress({
          ...options,
          redirect: "not-modified",
        })
      ).unwrap();
      expect(streamed).toMatchObject({ ok: false, status: 304 });
      expect(await new Response(streamed.body).text()).toBe("");
    });
  });

  test("a streamed request sends a PUT's bytes whole", async () => {
    const sent = new Uint8Array(200_000).map((_, index) => index % 251);
    const received: Uint8Array[] = [];
    await withHttpServer(
      (request, response) => {
        request.on("data", (chunk: Uint8Array) => {
          received.push(chunk);
        });
        request.on("end", () => {
          response.writeHead(202, {
            "x-method": request.method,
            "x-length": request.headers["content-length"],
            "x-range": request.headers["content-range"],
          });
          response.end();
        });
      },
      async (port) => {
        const answered = (
          await fetchStreamWithResolvedAddress({
            permit: grantThirdPartyOutboundPermit(),
            addresses: [{ address: "127.0.0.1", family: 4 }],
            body: sent.subarray(100, 150_100),
            headers: { "Content-Range": "bytes 100-150099/200000" },
            maxBytes: 1024,
            method: "PUT",
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            url: new URL(`http://example.test:${port}/upload`),
          })
        ).unwrap();
        expect(answered.status).toBe(202);
        expect(answered.headers.get("x-method")).toBe("PUT");
        expect(answered.headers.get("x-length")).toBe("150000");
        expect(answered.headers.get("x-range")).toBe("bytes 100-150099/200000");
        expect(Buffer.concat(received)).toEqual(
          Buffer.from(sent.subarray(100, 150_100)),
        );
        await answered.body.cancel();
      },
    );
  });

  test("revalidates streamed redirect targets before another connection", async () => {
    for (const location of [
      "https://127.0.0.1/private?token=secret",
      "http://publisher.test/plaintext",
      "https://name:secret@publisher.test/file",
      "https://publisher.test/file#fragment",
    ]) {
      let connections = 0;
      await withHttpServer(
        (_request, response) => {
          connections += 1;
          response.writeHead(302, { Location: location });
          response.write("redirect body remains open");
        },
        async (port) => {
          const result = await fetchStreamFollowingRedirects({
            url: "https://publisher.test/file",
            maxHops: 4,
            fetchStream: async (target) => {
              const validated = await validateOutboundFetchTarget(target, {
                resolveAddresses: async () =>
                  Result.ok([{ address: "93.184.216.34", family: 4 }]),
              });
              if (validated.isErr()) {
                return validated;
              }
              const transportUrl = new URL(validated.value.url);
              transportUrl.protocol = "http:";
              transportUrl.port = String(port);
              return await fetchStreamWithResolvedAddress({
                permit: grantThirdPartyOutboundPermit(),
                addresses: [{ address: "127.0.0.1", family: 4 }],
                maxBytes: 1024,
                redirect: "manual",
                timeoutMs: HAPPY_PATH_TIMEOUT_MS,
                url: transportUrl,
              });
            },
          });
          expect(result.isErr()).toBe(true);
          expect(connections).toBe(1);
          if (result.isErr()) {
            expect(result.error.message).not.toContain("secret");
          }
        },
      );
    }
  });

  test("a shared abort signal bounds the final body after streamed redirects", async () => {
    await withHttpServer(
      (request, response) => {
        if (request.url === "/start") {
          response.writeHead(302, { Location: "/stalled" });
          response.write("redirect");
          return;
        }
        response.writeHead(200);
        response.write("partial");
      },
      async (port) => {
        const controller = new AbortController();
        const abortReason = new Error("shared deadline reached");
        const result = await fetchStreamFollowingRedirects({
          url: `http://publisher.test:${port}/start`,
          maxHops: 4,
          fetchStream: async (target) =>
            await fetchStreamWithResolvedAddress({
              permit: grantThirdPartyOutboundPermit(),
              addresses: [{ address: "127.0.0.1", family: 4 }],
              maxBytes: 1024,
              redirect: "manual",
              signal: controller.signal,
              timeoutMs: HAPPY_PATH_TIMEOUT_MS,
              url: new URL(target),
            }),
        });
        const reader = result.unwrap().body.getReader();
        expect((await reader.read()).done).toBe(false);
        const pendingRead = reader.read();
        controller.abort(abortReason);
        const read = await Result.tryPromise(async () => await pendingRead);
        expect(read.isErr()).toBe(true);
        reader.releaseLock();
      },
    );
  });

  test("returns streaming responses before the server closes the body", async () => {
    await withHttpServer(
      (_request, response) => {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write("event: ping\ndata: ready\n\n");
      },
      async (port) => {
        const result = await fetchStreamWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 1024,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/events`),
        });

        expect(Result.isOk(result)).toBe(true);
        if (Result.isError(result)) {
          throw result.error;
        }

        const reader = result.value.body.getReader();
        const firstChunk = await reader.read();
        await reader.cancel();

        expect(firstChunk.done).toBe(false);
        expect(new TextDecoder().decode(firstChunk.value)).toContain(
          "data: ready",
        );
      },
    );
  });

  test("rejects an oversized streaming response once", async () => {
    await withHttpServer(
      (_request, response) => {
        response.writeHead(200);
        response.end("oversized");
      },
      async (port) => {
        const result = await fetchStreamWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [{ address: "127.0.0.1", family: 4 }],
          maxBytes: 2,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/events`),
        });
        const reader = result.unwrap().body.getReader();
        const read = await Result.tryPromise(async () => await reader.read());
        expect(read).toMatchObject({
          error: { cause: { message: "Response body exceeded size limit" } },
        });
        reader.releaseLock();
      },
    );
  });

  test("a reader that cancels mid-body closes the connection quietly", async () => {
    const connectionClosed = deferred<undefined>();
    const publisher = deferred<ServerResponse>();
    await withoutUncaughtErrors(async () => {
      await withHttpServer(
        (_request, response) => {
          response.on("close", () => {
            connectionClosed.resolve(undefined);
          });
          response.writeHead(200);
          response.write("first");
          publisher.resolve(response);
        },
        async (port) => {
          const result = await fetchStreamWithResolvedAddress({
            permit: grantThirdPartyOutboundPermit(),
            addresses: [{ address: "127.0.0.1", family: 4 }],
            maxBytes: 1024,
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            url: new URL(`http://example.test:${port}/partial`),
          });
          const reader = result.unwrap().body.getReader();
          try {
            const first = await reader.read();
            expect(new TextDecoder().decode(first.value)).toBe("first");
            await settledWithin(reader.cancel(), {
              description: "the reader's cancel",
            });
            // The publisher keeps sending after the reader has gone.
            (await publisher.promise).write("late");
            await settledWithin(connectionClosed.promise, {
              description: "the publisher connection to close",
            });
          } finally {
            reader.releaseLock();
          }
        },
      );
    });
  });

  test("a body that crosses the cap mid-stream fails once and closes the connection", async () => {
    const connectionClosed = deferred<undefined>();
    const publisher = deferred<ServerResponse>();
    const chunk = "x".repeat(1024);
    await withoutUncaughtErrors(async () => {
      await withHttpServer(
        (_request, response) => {
          response.on("close", () => {
            connectionClosed.resolve(undefined);
          });
          response.writeHead(200);
          response.write(chunk);
          publisher.resolve(response);
        },
        async (port) => {
          const result = await fetchStreamWithResolvedAddress({
            permit: grantThirdPartyOutboundPermit(),
            addresses: [{ address: "127.0.0.1", family: 4 }],
            maxBytes: 2048,
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            url: new URL(`http://example.test:${port}/growing`),
          });
          if (Result.isError(result)) {
            throw result.error;
          }
          const reader = result.value.body.getReader();
          try {
            // Let the reader observe progress before the publisher can cross the cap.
            const first = await settledWithin(reader.read(), {
              description: "the first bytes below the cap",
            });
            let received = first.done
              ? expect.unreachable("The publisher never ends the response")
              : first.value.byteLength;
            expect(received).toBeGreaterThan(0);
            const response = await publisher.promise;
            for (let index = 1; index < 4; index++) {
              response.write(chunk);
            }
            const read = await settledWithin(
              Result.tryPromise(async () => {
                for (
                  let next = await reader.read();
                  !next.done;
                  next = await reader.read()
                ) {
                  received += next.value.byteLength;
                }
              }),
              { description: "the capped body to fail" },
            );
            expect(read).toMatchObject({
              error: {
                cause: { message: "Response body exceeded size limit" },
              },
            });
            expect(received).toBeLessThanOrEqual(2048);
            await settledWithin(connectionClosed.promise, {
              description: "the publisher connection to close",
            });
          } finally {
            reader.releaseLock();
          }
        },
      );
    });
  });

  test("streams through a reachable fallback address", async () => {
    await withHttpServer(
      (_request, response) => {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write("event: ping\ndata: ready\n\n");
      },
      async (port) => {
        const result = await fetchStreamWithResolvedAddress({
          permit: grantThirdPartyOutboundPermit(),
          addresses: [
            // Nothing answers here, whatever listens on this port of 127.0.0.1
            // or ::1: the address is unused on Linux and unassigned on macOS.
            { address: "::ffff:127.0.0.2", family: 6 },
            { address: "127.0.0.1", family: 4 },
          ],
          maxBytes: 1024,
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          url: new URL(`http://example.test:${port}/events`),
        });

        if (Result.isError(result)) {
          throw result.error;
        }

        const reader = result.value.body.getReader();
        const firstChunk = await reader.read();
        await reader.cancel();

        expect(firstChunk.done).toBe(false);
        expect(new TextDecoder().decode(firstChunk.value)).toContain(
          "data: ready",
        );
      },
    );
  });
});

describe("responseBodyToReadableStream", () => {
  // A real readable stands in for the response: the test writes the body into
  // it, then fires the data and end events a misbehaving response could still
  // send once the body stream has settled. A late error is never faked: a
  // destroyed response does not emit one, so only the size limit, which
  // destroys a live response with its error, delivers one for real.
  const streamOver = (maxBytes: number) => {
    const response = new PassThrough();
    let requestDestroyed = false;
    const body = responseBodyToReadableStream({
      maxBytes,
      request: {
        destroy: () => {
          requestDestroyed = true;
        },
      },
      response,
    });
    return { body, requestDestroyed: () => requestDestroyed, response };
  };

  test("a cancelled body stays cancelled when the response sends more", async () => {
    await withoutUncaughtErrors(async () => {
      const { body, requestDestroyed, response } = streamOver(1024);
      const reader = body.getReader();
      response.write(new Uint8Array([1]));
      const first = await reader.read();
      expect([...(first.value ?? [])]).toEqual([1]);

      await reader.cancel();
      // Cancelling destroys the response without an error, so no error event
      // can follow it.
      expect(response.destroyed).toBe(true);
      expect(response.errored).toBeNull();
      expect(requestDestroyed()).toBe(true);
      expect(() => {
        response.emit("data", new Uint8Array([2]));
        response.emit("end");
      }).not.toThrow();

      expect(await reader.read()).toEqual({ done: true, value: undefined });
      // A cancelled reader stays closed: this rejects if a late event errored it.
      await reader.closed;
    });
  });

  test("an errored body stays errored when the response ends afterwards", async () => {
    await withoutUncaughtErrors(async () => {
      const { body, response } = streamOver(1024);
      const reader = body.getReader();
      const reset = new Error("reset");
      response.destroy(reset);
      expect(await rejectionOf(reader.read())).toBe(reset);

      expect(() => {
        response.emit("end");
      }).not.toThrow();

      expect(await rejectionOf(reader.read())).toBe(reset);
      expect(await rejectionOf(reader.closed)).toBe(reset);
    });
  });

  test("a body over its size limit keeps the limit error when the response sends more", async () => {
    await withoutUncaughtErrors(async () => {
      const { body, requestDestroyed, response } = streamOver(1);
      const responseClosed = deferred<undefined>();
      response.on("close", () => {
        responseClosed.resolve(undefined);
      });
      const reader = body.getReader();
      response.write(new Uint8Array([1, 2]));
      const limitError = await rejectionOf(reader.read());
      expect(isOutboundResponseTooLarge(limitError)).toBe(true);
      expect(response.destroyed).toBe(true);
      expect(requestDestroyed()).toBe(true);

      // The stream settles as the limit is crossed; the response it destroys
      // with the limit error emits that error on a later tick, then closes.
      await settledWithin(responseClosed.promise, {
        description: "the over-limit response to close",
      });
      expect(limitError).toBe(response.errored);
      expect(() => {
        response.emit("data", new Uint8Array([3]));
        response.emit("end");
      }).not.toThrow();

      expect(await rejectionOf(reader.read())).toBe(limitError);
      expect(await rejectionOf(reader.closed)).toBe(limitError);
    });
  });
});

describe("parseSafeOutboundUrl", () => {
  test("accepts an https public hostname", () => {
    expect(Result.isOk(parseSafeOutboundUrl("https://api.openai.com/v1"))).toBe(
      true,
    );
  });

  test("rejects http (non-HTTPS)", () => {
    expect(
      Result.isError(parseSafeOutboundUrl("http://api.openai.com/v1")),
    ).toBe(true);
  });

  test("rejects unknown schemes", () => {
    expect(Result.isError(parseSafeOutboundUrl("ftp://example.com"))).toBe(
      true,
    );
    expect(Result.isError(parseSafeOutboundUrl("file:///etc/passwd"))).toBe(
      true,
    );
  });

  test("rejects malformed and empty URLs", () => {
    expect(Result.isError(parseSafeOutboundUrl("not-a-url"))).toBe(true);
    expect(Result.isError(parseSafeOutboundUrl(""))).toBe(true);
  });

  test("rejects URLs with embedded credentials", () => {
    expect(
      Result.isError(parseSafeOutboundUrl("https://user:pass@example.com/v1")),
    ).toBe(true);
  });

  test("rejects URLs with a hash fragment", () => {
    expect(
      Result.isError(parseSafeOutboundUrl("https://example.com/v1#frag")),
    ).toBe(true);
  });

  test("rejects localhost variants", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://localhost/v1"))).toBe(
      true,
    );
    expect(
      Result.isError(parseSafeOutboundUrl("https://api.localhost/v1")),
    ).toBe(true);
    expect(
      Result.isError(parseSafeOutboundUrl("https://service.local/v1")),
    ).toBe(true);
    expect(
      Result.isError(parseSafeOutboundUrl("https://api.internal/v1")),
    ).toBe(true);
    expect(Result.isError(parseSafeOutboundUrl("https://app.corp/v1"))).toBe(
      true,
    );
  });

  test("rejects IPv4 loopback", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://127.0.0.1/v1"))).toBe(
      true,
    );
    expect(Result.isError(parseSafeOutboundUrl("https://127.1.2.3/v1"))).toBe(
      true,
    );
  });

  test("rejects AWS metadata service (link-local)", () => {
    expect(
      Result.isError(parseSafeOutboundUrl("https://169.254.169.254/")),
    ).toBe(true);
    expect(Result.isError(parseSafeOutboundUrl("https://169.254.0.1/"))).toBe(
      true,
    );
  });

  test("rejects RFC1918 private ranges", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://10.0.0.1/v1"))).toBe(
      true,
    );
    expect(Result.isError(parseSafeOutboundUrl("https://172.16.0.1/v1"))).toBe(
      true,
    );
    expect(
      Result.isError(parseSafeOutboundUrl("https://172.31.255.255/v1")),
    ).toBe(true);
    expect(Result.isError(parseSafeOutboundUrl("https://192.168.1.1/v1"))).toBe(
      true,
    );
  });

  test("rejects 0.0.0.0/8 and CGNAT", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://0.0.0.0/v1"))).toBe(
      true,
    );
    expect(Result.isError(parseSafeOutboundUrl("https://100.64.0.1/v1"))).toBe(
      true,
    );
  });

  test("rejects multicast and reserved ranges", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://224.0.0.1/v1"))).toBe(
      true,
    );
    expect(
      Result.isError(parseSafeOutboundUrl("https://239.255.255.255/v1")),
    ).toBe(true);
    expect(Result.isError(parseSafeOutboundUrl("https://240.0.0.1/v1"))).toBe(
      true,
    );
    expect(
      Result.isError(parseSafeOutboundUrl("https://255.255.255.255/v1")),
    ).toBe(true);
  });

  test("rejects test/documentation IPv4 ranges", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://192.0.2.1/v1"))).toBe(
      true,
    );
    expect(
      Result.isError(parseSafeOutboundUrl("https://198.51.100.1/v1")),
    ).toBe(true);
    expect(Result.isError(parseSafeOutboundUrl("https://203.0.113.1/v1"))).toBe(
      true,
    );
    expect(Result.isError(parseSafeOutboundUrl("https://198.18.0.1/v1"))).toBe(
      true,
    );
  });

  test("accepts public IPv4", () => {
    expect(Result.isOk(parseSafeOutboundUrl("https://8.8.8.8/v1"))).toBe(true);
    expect(Result.isOk(parseSafeOutboundUrl("https://1.1.1.1/v1"))).toBe(true);
  });

  test("rejects IPv6 loopback and unspecified", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://[::1]/v1"))).toBe(true);
    expect(Result.isError(parseSafeOutboundUrl("https://[::]/v1"))).toBe(true);
  });

  test("rejects IPv6 link-local fe80::/10", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://[fe80::1]/v1"))).toBe(
      true,
    );
    expect(Result.isError(parseSafeOutboundUrl("https://[febf::1]/v1"))).toBe(
      true,
    );
  });

  test("rejects IPv6 ULA fc00::/7", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://[fc00::1]/v1"))).toBe(
      true,
    );
    expect(Result.isError(parseSafeOutboundUrl("https://[fd00::1]/v1"))).toBe(
      true,
    );
  });

  test("rejects IPv6 multicast ff00::/8", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://[ff02::1]/v1"))).toBe(
      true,
    );
  });

  test("rejects IPv4-mapped IPv6 to loopback", () => {
    expect(
      Result.isError(parseSafeOutboundUrl("https://[::ffff:127.0.0.1]/v1")),
    ).toBe(true);
    expect(
      Result.isError(
        parseSafeOutboundUrl("https://[::ffff:169.254.169.254]/v1"),
      ),
    ).toBe(true);
  });

  test("rejects IPv6 documentation, benchmarking, and discard ranges", () => {
    expect(
      Result.isError(parseSafeOutboundUrl("https://[2001:db8::1]/v1")),
    ).toBe(true);
    expect(Result.isError(parseSafeOutboundUrl("https://[2001:2::1]/v1"))).toBe(
      true,
    );
    expect(Result.isError(parseSafeOutboundUrl("https://[100::1]/v1"))).toBe(
      true,
    );
  });

  test("applies the IPv6 address policy", () => {
    const policyForAddress = (address: bigint) =>
      OUTBOUND_IPV6_POLICY.filter(
        ({ prefix, length }) =>
          address >= prefix && address < prefix + 2n ** BigInt(128 - length),
      )
        .toSorted((left, right) => right.length - left.length)
        .at(0);
    const urlForAddress = (address: bigint): string => {
      const hexadecimal = address.toString(16).padStart(32, "0");
      const host = Array.from({ length: 8 }, (_, index) =>
        hexadecimal.slice(index * 4, index * 4 + 4),
      ).join(":");
      return `https://[${host}]/`;
    };

    for (const { prefix, length, verdict } of OUTBOUND_IPV6_POLICY) {
      if (verdict !== "block" && verdict !== "allow") {
        continue;
      }
      const size = 2n ** BigInt(128 - length);
      const addresses = new Set([
        prefix - 1n,
        prefix,
        prefix + 1n,
        prefix + size - 1n,
        prefix + size,
      ]);
      let checked = 0;
      for (const address of addresses) {
        if (address < 0n || address >= 2n ** 128n) {
          continue;
        }
        const effective = policyForAddress(address);
        if (
          effective !== undefined &&
          effective.verdict !== "block" &&
          effective.verdict !== "allow"
        ) {
          continue;
        }
        expect(Result.isOk(parseSafeOutboundUrl(urlForAddress(address)))).toBe(
          effective === undefined || effective.verdict === "allow",
        );
        checked += 1;
      }
      expect(checked).toBeGreaterThan(0);
    }

    for (const host of ["100:0:0:2::", "2001:200::", "3fff:1000::"]) {
      expect(Result.isOk(parseSafeOutboundUrl(`https://[${host}]/`))).toBe(
        true,
      );
    }
  });

  test("does not over-block IPv6 hextets shorter than four hex digits", () => {
    expect(Result.isOk(parseSafeOutboundUrl("https://[fe8::1]/v1"))).toBe(true);
    expect(Result.isOk(parseSafeOutboundUrl("https://[ff::1]/v1"))).toBe(true);
  });

  test("rejects trailing-dot variants of blocked hostnames", () => {
    expect(Result.isError(parseSafeOutboundUrl("https://localhost./v1"))).toBe(
      true,
    );
    expect(
      Result.isError(parseSafeOutboundUrl("https://service.local./v1")),
    ).toBe(true);
    expect(
      Result.isError(parseSafeOutboundUrl("https://api.internal./v1")),
    ).toBe(true);
  });

  test("rejects URLs longer than the outbound length limit", () => {
    const longUrl = `https://example.com/${"x".repeat(3000)}`;
    expect(Result.isError(parseSafeOutboundUrl(longUrl))).toBe(true);
  });
});

describe("validateOutboundFetchTarget", () => {
  test("applies the request timeout while DNS resolution is pending", async () => {
    const result = await validateOutboundFetchTarget(
      "https://example.com/skill.md",
      {
        resolveAddresses: async () =>
          await new Promise(() => {
            // Intentionally never resolves: the validation deadline must win.
          }),
        timeoutMs: 5, // timeout under test
      },
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      throw new Error("Expected DNS validation to time out");
    }
    expect(result.error.message).toBe("Request timed out");
  });

  test("aborts while DNS resolution is pending", async () => {
    const controller = new AbortController();
    const pending = validateOutboundFetchTarget(
      "https://example.com/skill.md",
      {
        resolveAddresses: async () =>
          await new Promise(() => {
            // The abort must settle validation while DNS is still pending.
          }),
        signal: controller.signal,
        timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      },
    );
    controller.abort();
    expect(Result.isError(await pending)).toBe(true);
  });

  test.each([
    { urlLength: undefined, chars: 2048 },
    { urlLength: OUTBOUND_URL_LENGTH.usual, chars: 2048 },
    { urlLength: OUTBOUND_URL_LENGTH.long, chars: 16 * 1024 },
  ])(
    "an address of the length $urlLength ends at $chars characters",
    async ({ urlLength, chars }) => {
      const address = "https://8.8.8.8/v1?token=".padEnd(chars, "x");
      expect(
        Result.isOk(await validateOutboundFetchTarget(address, { urlLength })),
      ).toBe(true);
      expect(
        Result.isError(
          await validateOutboundFetchTarget(`${address}x`, { urlLength }),
        ),
      ).toBe(true);
    },
  );

  test("rejects an IP-literal private host before any DNS lookup", async () => {
    const result = await validateOutboundFetchTarget("https://127.0.0.1/x");
    expect(Result.isError(result)).toBe(true);
  });

  test("rejects an IP-literal AWS metadata host", async () => {
    const result = await validateOutboundFetchTarget(
      "https://169.254.169.254/",
    );
    expect(Result.isError(result)).toBe(true);
  });

  test("accepts an IP-literal public host and returns the resolved address", async () => {
    const result = await validateOutboundFetchTarget("https://8.8.8.8/v1");
    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      throw result.error;
    }
    expect(result.value.addresses).toEqual([{ address: "8.8.8.8", family: 4 }]);
    expect(result.value.url.hostname).toBe("8.8.8.8");
  });

  test("accepts a bracketed public IPv6 literal and returns a bare resolved address", async () => {
    const result = await validateOutboundFetchTarget(
      "https://[2606:4700:4700::1111]/v1",
    );

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      throw result.error;
    }

    expect(result.value.addresses).toEqual([
      { address: "2606:4700:4700::1111", family: 6 },
    ]);
  });
});

const withHttpServer = async (
  handler: RequestListener,
  callback: (port: number) => Promise<void>,
): Promise<void> => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }

    // oxlint-disable-next-line node/callback-return -- callback returns void; returning it trips no-confusing-void-expression, and the finally block runs cleanup after it resolves
    await callback(address.port);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
      server.closeAllConnections();
    });
  }
};

describe("outbound request authority", () => {
  const requests = Object.values(outboundPermitContract);

  test("checks issued identities before request preparation", async () => {
    for (const request of requests) {
      for (const permit of [
        undefined,
        null,
        {},
        { ...grantThirdPartyOutboundPermit() },
      ]) {
        expect(
          await rejectionOf(Reflect.apply(request, undefined, [{ permit }])),
        ).toMatchObject({
          message: "An issued third-party outbound permit is required",
        });
      }
    }
  });

  test("issued identities reach request validation", async () => {
    const options = {
      maxBytes: 1024,
      permit: grantThirdPartyOutboundPermit(),
      url: new URL("file:///fixture"),
    };
    const {
      safeOutboundFetchStreamWithHeadersTimeout,
      ...numericTimeoutRequests
    } = outboundPermitContract;
    const results = await Promise.all([
      ...Object.values(numericTimeoutRequests).map(
        async (request) =>
          await request({
            ...options,
            addresses: [],
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          }),
      ),
      safeOutboundFetchStreamWithHeadersTimeout({
        ...options,
        timeout: { type: "headers", ms: HAPPY_PATH_TIMEOUT_MS },
      }),
    ]);
    for (const result of results) {
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error.message).toMatch(
          /No resolved address available|URL must use HTTPS/u,
        );
      }
    }
  });

  test("outbound authority accepts only issued identities", async () => {
    await assertProperty(
      "outbound authority accepts only issued identities",
      fc.asyncProperty(fc.jsonValue(), async (permit) => {
        for (const request of requests) {
          expect(
            await rejectionOf(Reflect.apply(request, undefined, [{ permit }])),
          ).toMatchObject({
            message: "An issued third-party outbound permit is required",
          });
        }
      }),
    );
  });
});

describe("operator private origins", () => {
  const LISTED = "http://model-server:8000";
  const network = {
    type: "operator-private-origins",
    origins: [LISTED],
  } as const;
  const resolvingTo = (address: string, family: 4 | 6) => async () =>
    Result.ok([{ address, family }]);

  const PRIVATE_ADDRESSES = [
    ["10.1.2.3", 4],
    ["172.20.0.5", 4],
    ["192.168.1.10", 4],
    ["100.100.1.1", 4],
    ["127.0.0.1", 4],
    ["::1", 6],
    ["fd12:3456::1", 6],
    ["::ffff:10.0.0.7", 6],
  ] as const;

  // Link-local (cloud metadata), unspecified, multicast and reserved
  // addresses: unreachable whatever the operator listed.
  const NEVER_REACHABLE = [
    ["169.254.169.254", 4],
    ["0.0.0.0", 4],
    ["224.0.0.1", 4],
    ["240.0.0.1", 4],
    ["fe80::1", 6],
    ["::", 6],
    ["ff02::1", 6],
    ["::ffff:169.254.169.254", 6],
  ] as const;

  test("a listed origin reaches a private or loopback address over HTTP", async () => {
    for (const [address, family] of PRIVATE_ADDRESSES) {
      const result = await validateOutboundFetchTarget(`${LISTED}/v1/models`, {
        network,
        resolveAddresses: resolvingTo(address, family),
      });
      expect(Result.isOk(result)).toBe(true);
    }
  });

  test("a listed origin never reaches link-local, multicast or reserved addresses", async () => {
    for (const [address, family] of NEVER_REACHABLE) {
      const result = await validateOutboundFetchTarget(`${LISTED}/v1/models`, {
        network,
        resolveAddresses: resolvingTo(address, family),
      });
      expect(Result.isError(result)).toBe(true);
    }
  });

  test("without the policy, the same origin and addresses are refused", async () => {
    for (const [address, family] of PRIVATE_ADDRESSES) {
      const result = await validateOutboundFetchTarget(`${LISTED}/v1/models`, {
        resolveAddresses: resolvingTo(address, family),
      });
      expect(Result.isError(result)).toBe(true);
    }
  });

  test("an origin the operator did not list is held to public HTTPS", async () => {
    await assertProperty(
      "an origin the operator did not list is held to public HTTPS",
      fc.asyncProperty(
        fc.constantFrom(...PRIVATE_ADDRESSES),
        fc.constantFrom(
          "http://model-server:8001",
          "https://model-server:8000",
          "http://other-server:8000",
          "http://model-server.:8000",
        ),
        async ([address, family], origin) => {
          const result = await validateOutboundFetchTarget(
            `${origin}/v1/models`,
            { network, resolveAddresses: resolvingTo(address, family) },
          );
          expect(Result.isError(result)).toBe(true);
        },
      ),
    );
  });

  // Cloud metadata and credential endpoints, in every spelling a resolver
  // can return: dotted IPv4, IPv4-mapped IPv6 (dotted and hex), and IPv6
  // with and without zero compression or upper case.
  const CLOUD_METADATA = [
    ["169.254.169.254", 4],
    ["169.254.170.2", 4],
    ["169.254.170.23", 4],
    ["100.100.100.200", 4],
    ["::ffff:169.254.169.254", 6],
    ["::ffff:a9fe:a9fe", 6],
    ["::ffff:100.100.100.200", 6],
    ["fd00:ec2::254", 6],
    ["fd00:ec2:0:0:0:0:0:254", 6],
    ["FD00:EC2::23", 6],
    ["fd00:ec2::23", 6],
  ] as const;

  test("a listed hostname never reaches a cloud metadata or credential address", async () => {
    for (const [address, family] of CLOUD_METADATA) {
      const result = await validateOutboundFetchTarget(`${LISTED}/v1/models`, {
        network,
        resolveAddresses: resolvingTo(address, family),
      });
      expect(Result.isError(result)).toBe(true);
    }
  });

  test("one metadata address among private ones refuses the whole host", async () => {
    const result = await validateOutboundFetchTarget(`${LISTED}/v1/models`, {
      network,
      resolveAddresses: async () =>
        Result.ok([
          { address: "10.0.0.5", family: 4 },
          { address: "fd00:ec2::254", family: 6 },
        ]),
    });
    expect(Result.isError(result)).toBe(true);
  });

  test("a listed IP-literal origin at a metadata address is refused", async () => {
    for (const origin of [
      "http://169.254.169.254",
      "http://[fd00:ec2::254]",
      "http://[fd00:ec2::23]",
      "http://100.100.100.200",
    ]) {
      const result = await validateOutboundFetchTarget(`${origin}/latest`, {
        network: { type: "operator-private-origins", origins: [origin] },
      });
      expect(Result.isError(result)).toBe(true);
    }
  });

  test("a listed origin with credentials or a fragment is refused", async () => {
    for (const url of [
      "http://user:secret@model-server:8000/v1",
      `${LISTED}/v1#fragment`,
    ]) {
      const result = await validateOutboundFetchTarget(url, {
        network,
        resolveAddresses: resolvingTo("10.0.0.2", 4),
      });
      expect(Result.isError(result)).toBe(true);
    }
  });
});

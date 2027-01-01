import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { createHttpApp } from "@/api/http/app";
import { mount, routes } from "@/api/http/route";
import { toSafeId } from "@/api/lib/branded-types";
import { defineEndpoint } from "@/api/lib/endpoints";
import {
  InMemoryRateLimitContext,
  scopedGenerator,
} from "@/api/lib/rate-limit/rate-limit";
import type { createRedisRateLimit } from "@/api/lib/rate-limit/redis-context";
import {
  type ApiCallerReader,
  createStandardApiBudget,
} from "@/api/lib/rate-limit/standard-api";
import { serveForTest } from "@/api/tests/helpers/test-server";

const testState = createTestState({ file: import.meta.path, config: env });

const ADDRESS_HEADER = "x-test-address";
const OFFICE = "192.0.2.1";
const ELSEWHERE = "192.0.2.2";
const LAW = "/v1/law";

const setLimits = (limits: {
  address: number;
  signedInAddress: number;
  user: number;
}) => {
  testState.setConfig("RATE_LIMIT_API_API_MAX", limits.address);
  testState.setConfig(
    "RATE_LIMIT_API_SIGNED_IN_ADDRESS_MAX",
    limits.signedInAddress,
  );
  testState.setConfig("RATE_LIMIT_API_USER_MAX", limits.user);
};

/**
 * Routes behind the budget. A request names its credential in a header: a
 * `user-…` one proves that user, `broken` fails to be read, and anything else
 * is invented.
 */
const serve = () => {
  const lookups: string[] = [];
  const contexts = new Map<string, InMemoryRateLimitContext>();
  const createRedisBinding: typeof createRedisRateLimit = (options) => {
    const context =
      contexts.get(options.scope) ?? new InMemoryRateLimitContext();
    contexts.set(options.scope, context);
    return {
      context,
      generator: async (request) =>
        await (options.counterKeyGenerator ?? scopedGenerator(options.scope))(
          request,
          {
            requestIP: () => ({
              address: request.headers.get(ADDRESS_HEADER) ?? OFFICE,
            }),
          },
        ),
    };
  };
  const caller: ApiCallerReader = {
    carriesCredential: async (request) =>
      await Promise.resolve(request.headers.has("authorization")),
    readUserId: async (request) => {
      const credential = request.headers.get("authorization") ?? "";
      lookups.push(credential);
      return await Promise.resolve(
        credential === "broken"
          ? Result.err("The session could not be read")
          : Result.ok(
              credential.startsWith("user-")
                ? toSafeId<"user">(credential.split("/")[0] ?? credential)
                : null,
            ),
      );
    },
  };
  const budget = () =>
    createStandardApiBudget({
      caller,
      createRedisBinding,
      isAddressOnly: ({ path }) => path === LAW,
    });
  const answer = defineEndpoint.public({ effect: "read" }, () => "ok");
  const server = serveForTest(
    createHttpApp({
      middleware: [],
      routes: mount([
        routes(
          { "/v1/a": { GET: answer }, [LAW]: { GET: answer } },
          {
            middleware: [budget()],
          },
        ),
        // A route mounted at the root carries an instance of its own.
        routes({ "/v1/root": { GET: answer } }, { middleware: [budget()] }),
      ]),
    }),
  );
  return {
    lookups,
    get: async (
      credential?: string,
      { address = OFFICE, path = "/v1/a" } = {},
    ) => {
      const response = await server.fetch(
        new Request(`http://localhost${path}`, {
          headers: {
            [ADDRESS_HEADER]: address,
            ...(credential === undefined ? {} : { authorization: credential }),
          },
        }),
      );
      await response.text();
      return response;
    },
    [Symbol.asyncDispose]: server.stop,
  };
};

const statuses = async (
  count: number,
  read: (n: number) => Promise<Response>,
) =>
  await Promise.all(
    Array.from({ length: count }, async (_, n) => (await read(n)).status),
  );

describe("the standard API budget", () => {
  test("fifty people at one address each keep their own budget", async () => {
    setLimits({ address: 5, signedInAddress: 1000, user: 10 });
    await using api = serve();

    const office = await statuses(
      500,
      async (n) => await api.get(`user-${n % 50}`),
    );
    expect(new Set(office)).toEqual(new Set([200]));

    const refused = await api.get("user-7");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  test("one person over the limit stops nobody else", async () => {
    setLimits({ address: 5, signedInAddress: 1000, user: 10 });
    await using api = serve();

    const busy = await statuses(30, async () => await api.get("user-busy"));
    expect(busy.filter((status) => status === 429)).toHaveLength(20);

    const others = await statuses(49, async (n) => await api.get(`user-${n}`));
    expect(new Set(others)).toEqual(new Set([200]));
  });

  test("another session, address or mount gives a person no second budget", async () => {
    setLimits({ address: 50, signedInAddress: 1000, user: 3 });
    await using api = serve();

    expect((await api.get("user-1/phone")).status).toBe(200);
    expect((await api.get("user-1/laptop")).status).toBe(200);
    expect((await api.get("user-1/laptop", { path: "/v1/root" })).status).toBe(
      200,
    );
    expect((await api.get("user-1/phone", { address: ELSEWHERE })).status).toBe(
      429,
    );
  });

  test.each(["invented", "broken"])(
    "a credential that proves nobody (%s) shares the budget without one",
    async (credential) => {
      setLimits({ address: 4, signedInAddress: 1000, user: 1000 });
      await using api = serve();

      expect((await api.get()).status).toBe(200);
      const rest = await statuses(10, async () => await api.get(credential));
      expect(rest.filter((status) => status === 200)).toHaveLength(3);
      expect((await api.get()).status).toBe(429);
      expect((await api.get("user-1")).status).toBe(200);
    },
  );

  test("the address ceiling stops a request before its credential is read", async () => {
    setLimits({ address: 1000, signedInAddress: 5, user: 1000 });
    await using api = serve();

    const answers = await statuses(
      20,
      async (n) => await api.get(`invented-${n}`),
    );
    expect(answers.filter((status) => status === 429)).toHaveLength(15);
    expect(api.lookups).toHaveLength(5);
    expect((await api.get("user-1")).status).toBe(429);
    expect((await api.get("user-1", { address: ELSEWHERE })).status).toBe(200);
  });

  test("a route counted by address ignores who is signed in", async () => {
    setLimits({ address: 3, signedInAddress: 1000, user: 1000 });
    await using api = serve();

    const reads = await statuses(
      6,
      async (n) => await api.get(`user-${n}`, { path: LAW }),
    );
    expect(reads.filter((status) => status === 200)).toHaveLength(3);
    expect(api.lookups).toEqual([]);
    expect((await api.get("user-1")).status).toBe(200);
  });
});

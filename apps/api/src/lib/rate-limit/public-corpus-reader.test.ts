/**
 * The web server builds pages for many readers from one address. A public
 * corpus read it makes for a page is charged to the page's reader, and nothing
 * else in the API learns who that was.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";
import {
  READER_LIMIT_HEADER,
  READER_SEAL_HEADER,
  sealReaderAddress,
} from "@stll/api-contract/reader-address-seal";
import { createTestState } from "@stll/test-state";

import { apiPipeline } from "@/api/api-pipeline";
import { env } from "@/api/env";
import { envPublicCorpus } from "@/api/env-public-corpus";
import { createHttpApp } from "@/api/http/app";
import { mount, routes } from "@/api/http/route";
import { defineEndpoint } from "@/api/lib/endpoints";
import { createPublicCorpusRateLimitComposition } from "@/api/lib/rate-limit/public-corpus-rate-limit-composition";
import {
  InMemoryRateLimitContext,
  scopedGenerator,
} from "@/api/lib/rate-limit/rate-limit";
import type { createRedisRateLimit } from "@/api/lib/rate-limit/redis-context";
import { PUBLIC_CORPUS_ROUTE_POLICY } from "@/api/public-corpus-policy";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { serveForTest } from "@/api/tests/helpers/test-server";

const testState = createTestState({ file: import.meta.path, config: env });
const corpusState = testState.forConfig(envPublicCorpus);

const CURRENT = "current-origin-value-0123456789abcdef";
const PREVIOUS = "previous-origin-value-0123456789abcdef";
const READER_A = "203.0.113.7";
const READER_B = "198.51.100.8";

const SEARCH = "POST /law/statutes/search";
const BROWSE = "GET /law/statutes";
const PRIVATE = "GET /matters";

const NOW = Date.UTC(2026, 11, 30, 12);
const sealFor = (address: string, secret = CURRENT, nowMs = NOW) =>
  sealReaderAddress({ address, nowMs, secret });

const inMemoryCounters: typeof createRedisRateLimit = (options) => ({
  context: new InMemoryRateLimitContext(),
  generator: options.counterKeyGenerator ?? scopedGenerator(options.scope),
});

/** The API's own pipeline and public budgets; each answer names the headers
 *  its handler saw. */
const servePublicLaw = () => {
  const seen = defineEndpoint.public({ effect: "read" }, ({ request }) => [
    ...request.headers.keys(),
  ]);
  const table: Record<
    string,
    Partial<Record<"GET" | "POST", typeof seen>>
  > = {};
  for (const route of [...Object.keys(PUBLIC_CORPUS_ROUTE_POLICY), PRIVATE]) {
    const [method = "", path = ""] = route.split(" ");
    table[path] = {
      ...table[path],
      ...(method === "GET" ? { GET: seen } : { POST: seen }),
    };
  }
  const server = serveForTest(
    createHttpApp({
      middleware: apiPipeline,
      routes: mount([routes(table)], {
        prefix: STELLA_API_VERSION_PREFIX,
        middleware: createPublicCorpusRateLimitComposition({
          createRedisBinding: inMemoryCounters,
        }),
      }),
    }),
  );
  return {
    /** One read the web server makes, for the reader the seal names. */
    read: async (route: string, seal?: string) => {
      const [method = "", path = ""] = route.split(" ");
      return await server.fetch(
        new Request(`http://localhost${STELLA_API_VERSION_PREFIX}${path}`, {
          method,
          headers: seal === undefined ? {} : { [READER_SEAL_HEADER]: seal },
        }),
      );
    },
    [Symbol.asyncDispose]: server.stop,
  };
};

type PublicLawServer = ReturnType<typeof servePublicLaw>;

const statusesOf = async (
  { read }: PublicLawServer,
  route: string,
  seals: readonly (string | undefined)[],
) => {
  const statuses: number[] = [];
  for (const seal of seals) {
    statuses.push((await read(route, seal)).status);
  }
  return statuses;
};

describe("public corpus reads of a built page", () => {
  let log: RecordingLogger;

  beforeEach(() => {
    setSystemTime(NOW);
    testState.setConfig(
      "STELLA_CLIENT_ADDRESS_HEADER",
      "cloudfront-viewer-address",
    );
    testState.setConfig("STELLA_ORIGIN_VERIFY_SECRET", CURRENT);
    testState.setConfig("STELLA_ORIGIN_VERIFY_SECRET_PREVIOUS", PREVIOUS);
    testState.setConfig("RATE_LIMIT_API_API_MAX", 2);
    corpusState.setConfig("PUBLIC_CORPUS_SEARCH_ADDRESS_MAX", 2);
    log = installRecordingLogger();
  });
  afterEach(() => {
    log.restore();
    setSystemTime();
  });

  const addressSources = () =>
    log.records
      .filter(({ message }) => message === "request.completed")
      .map(({ attributes }) => attributes?.["client.address_source"]);

  test.each([SEARCH, BROWSE])(
    "%s: a reader over their limit leaves the next one theirs",
    async (route) => {
      await using server = servePublicLaw();
      expect(
        await statusesOf(server, route, [
          sealFor(READER_A),
          sealFor(READER_A),
          sealFor(READER_A),
          sealFor(READER_B),
        ]),
      ).toEqual([200, 200, 429, 200]);
    },
  );

  test("a refusal is counted by its limit, apart for a built page and a direct read, without who asked or what for", async () => {
    corpusState.setConfig("PUBLIC_CORPUS_SEARCH_ADDRESS_MAX", 1);
    testState.setConfig("RATE_LIMIT_API_API_MAX", 1);
    await using server = servePublicLaw();
    const WORDS = "GET /law/statutes?query=neighbours";
    for (const route of [WORDS, BROWSE]) {
      for (const seal of [sealFor(READER_A), undefined]) {
        expect(await statusesOf(server, route, [seal, seal])).toEqual([
          200, 429,
        ]);
      }
    }
    const refusals = log.records.filter(
      ({ message }) => message === "rate_limit.rejected",
    );
    expect(
      refusals.map(({ attributes }) => [
        attributes?.["budget"],
        attributes?.["client.address_source"],
      ]),
    ).toEqual([
      ["api.public_corpus.search.address", "page_build"],
      ["api.public_corpus.search.address", "peer"],
      ["api.address", "page_build"],
      ["api.address", "peer"],
    ]);
    const lines = JSON.stringify(refusals);
    for (const hidden of [READER_A, "127.0.0.1", "neighbours"]) {
      expect(lines).not.toContain(hidden);
    }
  });

  test("a reader's budget is one under both values and over one IPv6 network", async () => {
    await using server = servePublicLaw();
    expect(
      await statusesOf(server, SEARCH, [
        sealFor("2001:db8:0:7::1"),
        sealFor("2001:0DB8:0:7:ffff::2", PREVIOUS),
        sealFor("2001:db8:0:7::3"),
        sealFor("2001:db8:0:8::1"),
      ]),
    ).toEqual([200, 200, 429, 200]);
  });

  test("anything but a fresh seal is charged to the web server, as without one", async () => {
    const values = {
      "another value": sealFor(READER_B, "another-origin-value-0123456789ab"),
      "too old": sealFor(READER_B, CURRENT, NOW - 61_000),
      "no address": sealFor("unknown"),
      "a plain address": READER_B,
      "far too long": "A".repeat(4000),
    };
    for (const [name, value] of Object.entries(values)) {
      await using server = servePublicLaw();
      expect([
        name,
        await statusesOf(server, SEARCH, [undefined, undefined, value]),
      ]).toEqual([name, [200, 200, 429]]);
    }
    expect(new Set(addressSources())).toEqual(new Set(["peer"]));
  });

  test.each([
    [
      "without the edge's value",
      () => {
        testState.setConfig("STELLA_ORIGIN_VERIFY_SECRET", undefined);
        testState.setConfig("STELLA_ORIGIN_VERIFY_SECRET_PREVIOUS", undefined);
      },
    ],
    [
      "behind another proxy",
      () => {
        testState.setConfig("STELLA_CLIENT_ADDRESS_HEADER", "x-real-ip");
      },
    ],
    [
      "that names no edge header",
      () => {
        testState.setConfig("STELLA_CLIENT_ADDRESS_HEADER", undefined);
      },
    ],
  ])("a deployment %s opens none", async (_name, deploy) => {
    deploy();
    await using server = servePublicLaw();
    expect(
      await statusesOf(server, SEARCH, [
        sealFor(READER_A),
        sealFor(READER_A),
        sealFor(READER_B),
      ]),
    ).toEqual([200, 200, 429]);
  });

  test("only a refusal for the reader's own limit is marked as theirs", async () => {
    corpusState.setConfig("PUBLIC_CORPUS_SEARCH_GLOBAL_MAX", 4);
    await using server = servePublicLaw();
    const marks: [number, string | null][] = [];
    for (const seal of [
      sealFor(READER_A),
      sealFor(READER_A),
      sealFor(READER_A),
      sealFor(READER_B),
      sealFor(READER_B),
      sealFor("198.51.100.200"),
    ]) {
      const { headers, status } = await server.read(SEARCH, seal);
      marks.push([status, headers.get(READER_LIMIT_HEADER)]);
    }
    expect(marks).toEqual([
      [200, null],
      [200, null],
      [429, "reached"],
      [200, null],
      [200, null],
      [503, null],
    ]);
    // The web server's own limit is nobody's in particular.
    await statusesOf(server, PRIVATE, [undefined, undefined]);
    const own = await server.read(PRIVATE, sealFor(READER_B));
    expect([own.status, own.headers.get(READER_LIMIT_HEADER)]).toEqual([
      429,
      null,
    ]);
  });

  test("many readers together still meet the common limit", async () => {
    corpusState.setConfig("PUBLIC_CORPUS_SEARCH_GLOBAL_MAX", 20);
    await using server = servePublicLaw();
    const statuses = await statusesOf(
      server,
      SEARCH,
      Array.from({ length: 200 }, (_, index) => sealFor(`192.0.2.${index}`)),
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(20);
    expect(statuses.filter((status) => status === 503)).toHaveLength(180);
  });

  test("every public corpus route opens the seal, no other route does", async () => {
    testState.setConfig("RATE_LIMIT_API_API_MAX", 1000);
    const publicRoutes = Object.keys(PUBLIC_CORPUS_ROUTE_POLICY);
    await using server = servePublicLaw();
    await server.read(PRIVATE, sealFor(READER_A));
    for (const [index, route] of publicRoutes.entries()) {
      await server.read(route, sealFor(`192.0.2.${index}`));
    }
    expect(addressSources()).toEqual([
      "peer",
      ...publicRoutes.map(() => "page_build"),
    ]);
  });

  test("on another route two readers share the web server's budget", async () => {
    await using server = servePublicLaw();
    expect(
      await statusesOf(server, PRIVATE, [
        sealFor(READER_A),
        sealFor(READER_A),
        sealFor(READER_B),
      ]),
    ).toEqual([200, 200, 429]);
  });

  test("no handler and no log line sees the seal or the reader's address", async () => {
    testState.setConfig("RATE_LIMIT_API_API_MAX", 1000);
    await using server = servePublicLaw();
    const seals = [
      sealFor(READER_A),
      sealFor(READER_A, "another-origin-value-0123456789ab"),
    ];
    for (const seal of seals) {
      for (const route of [SEARCH, BROWSE, PRIVATE]) {
        const answer = await server.read(route, seal);
        expect(answer.status).toBe(200);
        expect(await answer.json()).not.toContain(READER_SEAL_HEADER);
      }
      // The refusal is logged as well.
      expect(await statusesOf(server, SEARCH, [seal, seal])).toEqual([
        200, 429,
      ]);
    }
    const lines = JSON.stringify(log.records);
    expect(lines).toContain("request.completed");
    for (const secret of [READER_A, ...seals, CURRENT, PREVIOUS]) {
      expect(lines).not.toContain(secret);
    }
  });
});

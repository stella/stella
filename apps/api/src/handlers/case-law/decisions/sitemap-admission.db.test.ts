import { panic, Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";
import { createTestState } from "@stll/test-state";

import {
  caseLawDecisions,
  caseLawSitemapShardFiles,
  caseLawSitemapShards,
  caseLawSources,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envPublicCorpus } from "@/api/env-public-corpus";
import {
  listSitemapShardDecisionsHandler,
  sitemapShardDecisionsQuerySchema,
} from "@/api/handlers/case-law/decisions/sitemap";
import { sitemapDecisionsResponseSchema } from "@/api/handlers/case-law/public-response-schemas";
import { createHttpApp } from "@/api/http/app";
import { PRIVATE_CACHE_CONTROL, responseCachePolicy } from "@/api/http/cache";
import { mount, routes } from "@/api/http/route";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import { tryCaseLawPublicRead } from "@/api/lib/case-law-public-read-db";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  encodeSitemapShardBody,
  SITEMAP_SHARD_FILE_FORMAT,
} from "@/api/lib/case-law/sitemap-shard-file";
import { defineEndpoint } from "@/api/lib/endpoints";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { liveReadAdmissionOf } from "@/api/lib/rate-limit/public-corpus-live-read";
import { createPublicCorpusRateLimitComposition } from "@/api/lib/rate-limit/public-corpus-rate-limit-composition";
import {
  InMemoryRateLimitContext,
  scopedGenerator,
} from "@/api/lib/rate-limit/rate-limit";
import type { createRedisRateLimit } from "@/api/lib/rate-limit/redis-context";
import { projectResponseText } from "@/api/lib/search/project-response-text";
import { getPublicCorpusClassPolicy } from "@/api/public-corpus-policy";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { serveForTest } from "@/api/tests/helpers/test-server";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const DB_TEST_TIMEOUT_MS = 120_000;
const LAST_MODIFIED = new Date("2026-01-01T00:00:00Z");

/** The listed months, by what the store holds for each. */
const MONTH = {
  stored: "03",
  unrendered: "04",
  stale: "05",
  unreadable: "06",
} as const;
type ListedMonth = (typeof MONTH)[keyof typeof MONTH];

/** Only the stored file names this decision, so an answer tells its origin. */
const STORED_CASE_NUMBER = "21 Cdo 1180/2024";
const liveCaseNumber = (month: ListedMonth) => `23 Cdo 7${month}/2024`;

const testState = createTestState({ file: import.meta.path, config: env });
// The public corpus policy reads its own settings slice.
const corpusState = testState.forConfig(envPublicCorpus);

let client: Awaited<ReturnType<typeof createTestPglite>>;
let caseLawDb: CaseLawPublicReadDb;

testState.beforeAll(
  async () => {
    client = await createTestPglite();
    const db = drizzle({ client });
    const readDb = async <T>(
      read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
    ) =>
      await withPublicLawReaderRole(
        db,
        async (roleTx) =>
          // SAFETY: the role transaction supplies the select surface the reads use.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
          await read(roleTx as unknown as CaseLawPublicReadTransaction),
      );
    // SAFETY: brand-only wrapper around the read-role transaction helper.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test database carries the production read boundary
    caseLawDb = readDb as unknown as CaseLawPublicReadDb;

    const source = caseLawSourceRow({ adapterKey: "sitemap-admission" });
    await db.insert(caseLawSources).values(source);
    const decision = {
      country: "CZE",
      court: "Nejvyšší soud",
      language: "cs",
    };
    const shard = {
      bucket: "all",
      country: "CZE",
      lastModifiedAt: LAST_MODIFIED,
      total: 1,
      year: "2024",
    };
    const months = Object.values(MONTH);
    await db.insert(caseLawDecisions).values(
      months.map((month) => ({
        ...decision,
        id: createSafeId<"caseLawDecision">(),
        caseNumber: liveCaseNumber(month),
        sourceId: source.id,
        decisionDate: `2024-${month}-16`,
      })),
    );
    await db
      .insert(caseLawSitemapShards)
      .values(months.map((month) => ({ ...shard, month })));
    const file = {
      ...shard,
      bodyFormat: SITEMAP_SHARD_FILE_FORMAT,
      body: encodeSitemapShardBody({
        items: [
          {
            ...decision,
            id: createSafeId<"caseLawDecision">(),
            caseNumber: STORED_CASE_NUMBER,
            slug: null,
            updatedAt: LAST_MODIFIED.toISOString(),
            languageAlternates: [],
          },
        ],
        limit: LIMITS.caseLawSitemapShardUrlLimit,
        nextCursor: null,
      }),
      renderedAt: LAST_MODIFIED,
    };
    await db.insert(caseLawSitemapShardFiles).values([
      { ...file, month: MONTH.stored },
      // Rendered before the shard's last recount.
      {
        ...file,
        month: MONTH.stale,
        lastModifiedAt: new Date("2025-12-01T00:00:00Z"),
      },
      {
        ...file,
        month: MONTH.unreadable,
        body: Buffer.from("not a rendered file"),
      },
    ]);
    // The fixture's own writes are counted: no month waits for a recount.
    await client.query("DELETE FROM case_law_sitemap_changes");
  },
  DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres pushes the whole schema.
);

afterAll(async () => {
  await client.close();
});

const contexts: InMemoryRateLimitContext[] = [];
afterEach(() => {
  for (const context of contexts.splice(0)) {
    context.kill();
  }
});

/** The address a test request stands for; all arrive from one local socket. */
const TEST_ADDRESS_HEADER = "x-test-address";

type ReadOptions = { address?: string; userAgent?: string };

type ServeOptions = {
  /** Runs inside each admitted live read, while it holds its slot. */
  duringLiveRead?: () => Promise<void>;
};

/** The shard route under the served composition, with counters in memory. */
const serveShards = ({
  duringLiveRead = async () => {},
}: ServeOptions = {}) => {
  // The budgets two replicas with three public corpus connections each get.
  corpusState.setConfig("PUBLIC_CORPUS_SITEMAP_GLOBAL_MAX", 12);
  const charges = new Map<string, number>();
  const createRedisBinding: typeof createRedisRateLimit = (options) => {
    const context = new InMemoryRateLimitContext();
    contexts.push(context);
    return {
      context: {
        init: (configuration) => context.init(configuration),
        increment: (key, duration, requestTime) => {
          charges.set(options.scope, (charges.get(options.scope) ?? 0) + 1);
          return context.increment(key, duration, requestTime);
        },
        complete: (key) => context.complete(key),
        decrement: (key, windowStart) => context.decrement(key, windowStart),
        kill: () => context.kill(),
      },
      generator: async (incoming, server) => {
        const address = incoming.headers.get(TEST_ADDRESS_HEADER);
        const generate =
          options.counterKeyGenerator ?? scopedGenerator(options.scope);
        return await generate(
          incoming,
          address === null ? server : { requestIP: () => ({ address }) },
        );
      },
    };
  };
  const shard = createSafeBoundedPublicHandler(
    {
      effect: "read",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "public_indexing" },
      cache: { kind: "none" },
      response: safePublicHandlerResponseSchemasWithStatusText(
        sitemapDecisionsResponseSchema,
      ),
      query: sitemapShardDecisionsQuerySchema,
    },
    async function* ({ query, request }) {
      const admit = liveReadAdmissionOf(request);
      const response = yield* Result.await(
        tryCaseLawPublicRead(
          async () =>
            await listSitemapShardDecisionsHandler(query, caseLawDb, {
              admitLiveRead: async (read) =>
                await admit(async () => {
                  await duringLiveRead();
                  return await read();
                }),
            }),
        ),
      );
      return Result.ok(
        projectResponseText(response, sitemapDecisionsResponseSchema),
      );
    },
  );
  const server = serveForTest(
    createHttpApp({
      middleware: [responseCachePolicy, errorBoundary],
      routes: mount(
        [
          routes(
            {
              "/sitemap/decisions/shard": { GET: shard },
              "/decisions/latest": {
                GET: defineEndpoint.public({ effect: "read" }, () => "page"),
              },
            },
            { prefix: "/case" },
          ),
        ],
        {
          prefix: STELLA_API_VERSION_PREFIX,
          middleware: createPublicCorpusRateLimitComposition({
            createRedisBinding,
            // Refuse rather than wait, so no case depends on the clock.
            concurrency: { waitMsOf: () => 0 },
            verifyCrawlerAddress: async () => true,
          }),
        },
      ),
    }),
  );
  const get = async (
    path: string,
    { address = "192.0.2.1", userAgent = "web-server" }: ReadOptions = {},
  ) =>
    await server.fetch(
      new Request(`http://localhost${STELLA_API_VERSION_PREFIX}/case${path}`, {
        headers: { [TEST_ADDRESS_HEADER]: address, "user-agent": userAgent },
      }),
    );
  const shardQuery = async (query: string, options?: ReadOptions) =>
    await get(`/sitemap/decisions/shard?${query}`, options);
  const read = async (month: ListedMonth, options?: ReadOptions) =>
    await shardQuery(`country=cze&year=2024&month=${month}`, options);
  return {
    charges,
    read,
    stored: async (options?: ReadOptions) => await read(MONTH.stored, options),
    live: async (options?: ReadOptions) =>
      await read(MONTH.unrendered, options),
    unknown: async (options?: ReadOptions) =>
      await shardQuery("country=cze&year=1999&month=01", options),
    malformed: async (options?: ReadOptions) =>
      await shardQuery("country=cze&year=2024&month=13", options),
    page: async (options?: ReadOptions) =>
      await get("/decisions/latest", options),
    [Symbol.asyncDispose]: async () => {
      await server.stop();
    },
  };
};

/** A refusal a client may retry and no cache may keep. */
const expectRefusal = (response: Response, status: 429 | 503) => {
  expect(response.status).toBe(status);
  expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(response.headers.get("Cache-Control")).toBe(PRIVATE_CACHE_CONTROL);
};

const statuses = (responses: readonly Response[]) =>
  responses.map(({ status }) => status);

test(
  "one client's concurrent stored shards are all served, even while its live read holds the slot",
  async () => {
    const reading = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    await using shards = serveShards({
      duringLiveRead: async () => {
        reading.resolve(undefined);
        await finish.promise;
      },
    });
    const live = shards.live();
    // An answer here is a refusal: the read never started.
    await Promise.race([reading.promise, live]);
    const sitemapBudget = getPublicCorpusClassPolicy().classes.sitemap;
    const count = sitemapBudget.global.max * 2;
    try {
      const responses = await Promise.all(
        Array.from({ length: count }, async () => await shards.stored()),
      );
      expect(statuses(responses)).toEqual(
        Array.from({ length: count }, () => 200),
      );
      expect(await (responses[0] ?? panic("No response")).json()).toMatchObject(
        { items: [{ caseNumber: STORED_CASE_NUMBER }] },
      );
    } finally {
      finish.resolve(undefined);
    }
    expect((await live).status).toBe(200);
    // Only the live read spent the budgets sized for live reads.
    expect(Object.fromEntries(shards.charges)).toEqual({
      "public-corpus-stored-body": count + 1,
      "public-corpus-sitemap": 1,
      "public-corpus-global-sitemap": 1,
    });
  },
  DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres answers one read at a time.
);

test(
  "one client's second live read is refused while its first holds the slot",
  async () => {
    const reading = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    let reads = 0;
    await using shards = serveShards({
      duringLiveRead: async () => {
        reads += 1;
        if (reads === 1) {
          reading.resolve(undefined);
          await finish.promise;
        }
      },
    });
    const first = shards.live();
    await Promise.race([reading.promise, first]);
    try {
      const refused = await Promise.all([shards.live(), shards.live()]);
      for (const response of refused) {
        expectRefusal(response, 503);
      }
      expect(reads).toBe(1);
    } finally {
      finish.resolve(undefined);
    }
    expect((await first).status).toBe(200);
    // The slot is free again once its read settled.
    expect((await shards.live()).status).toBe(200);
  },
  DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres answers one read at a time.
);

test(
  "live reads past the sitemap address budget are refused, stored shards are not",
  async () => {
    await using shards = serveShards();
    const { max } = getPublicCorpusClassPolicy().classes.sitemap.address;
    for (let index = 0; index < max; index += 1) {
      expect((await shards.live()).status).toBe(200);
    }
    expectRefusal(await shards.live(), 429);
    expect((await shards.stored()).status).toBe(200);
  },
  DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres answers one read at a time.
);

test(
  "live reads past the fleet budget are refused, stored shards are not",
  async () => {
    await using shards = serveShards();
    const { address, global } = getPublicCorpusClassPolicy().classes.sitemap;
    const other = { address: "192.0.2.2" };
    for (let index = 0; index < address.max; index += 1) {
      expect((await shards.live()).status).toBe(200);
    }
    for (let index = address.max; index < global.max; index += 1) {
      expect((await shards.live(other)).status).toBe(200);
    }
    expectRefusal(await shards.live(other), 503);
    expect((await shards.stored(other)).status).toBe(200);
    expect(shards.charges.get("public-corpus-global-sitemap")).toBe(
      global.max + 1,
    );
  },
  DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres answers one read at a time.
);

test(
  "a live read that fails returns its slot",
  async () => {
    let reads = 0;
    await using shards = serveShards({
      duringLiveRead: async () => {
        reads += 1;
        if (reads === 1) {
          throw new TimeoutError({
            label: "shard read",
            message: "The shard read timed out",
          });
        }
      },
    });
    expect((await shards.live()).status).toBeGreaterThanOrEqual(500);
    expect((await shards.live()).status).toBe(200);
    expect(reads).toBe(2);
  },
  DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres answers one read at a time.
);

for (const state of ["stale", "unreadable"] as const) {
  test(
    `a shard whose stored file is ${state} is read live, on the live read budgets`,
    async () => {
      await using shards = serveShards();
      const response = await shards.read(MONTH[state]);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        items: [{ caseNumber: liveCaseNumber(MONTH[state]) }],
      });
      expect(Object.fromEntries(shards.charges)).toEqual({
        "public-corpus-stored-body": 1,
        "public-corpus-sitemap": 1,
        "public-corpus-global-sitemap": 1,
      });
    },
    DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres answers one read at a time.
  );
}

for (const { caller, userAgent, pageCharges } of [
  { caller: "the web server", userAgent: "web-server", pageCharges: 1 },
  // A verified crawler's page reads spend no address budget.
  { caller: "a verified crawler", userAgent: "Googlebot", pageCharges: 0 },
] as const) {
  test(
    `shard requests from ${caller} past their own limit are refused while ordinary pages are served`,
    async () => {
      await using shards = serveShards();
      const options = { userAgent };
      const { max } = getPublicCorpusClassPolicy().storedBody.address;
      const kinds = [
        { request: shards.stored, expected: 200 },
        { request: shards.unknown, expected: 404 },
        { request: shards.malformed, expected: 422 },
      ];
      for (let index = 0; index < max; index += 1) {
        const kind = kinds[index % kinds.length] ?? panic("Missing kind");
        expect((await kind.request(options)).status).toBe(kind.expected);
      }
      for (const { request } of kinds) {
        expectRefusal(await request(options), 429);
      }
      expect((await shards.page(options)).status).toBe(200);
      // Another address has its own allowance.
      const other = { ...options, address: "192.0.2.2" };
      expect((await shards.stored(other)).status).toBe(200);
      expect(shards.charges.get("api") ?? 0).toBe(pageCharges);
    },
    DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres answers one read at a time.
  );
}

test("a route served without its live read budgets fails instead of reading live", () => {
  expect(() => liveReadAdmissionOf(new Request("http://localhost/"))).toThrow(
    "without its live read budgets",
  );
});

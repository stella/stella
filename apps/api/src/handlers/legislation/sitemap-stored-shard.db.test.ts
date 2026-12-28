import { panic, Result } from "better-result";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { eq, isNotNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { isPublicLegislationPageCountry } from "@stll/api-contract/legislation-publication";
import { STATUTE_SITEMAP_BODY_MAX_AGE_MS } from "@stll/api-contract/public-sitemap-budget";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import {
  legislationDocuments,
  legislationSources,
  statuteSitemapShards,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envPublicCorpus } from "@/api/env-public-corpus";
import { statuteSitemapStatutesSuccessResponseSchema } from "@/api/handlers/legislation/catalog-response";
import {
  listStatuteSitemapShardsHandler,
  listStatuteSitemapStatutesHandler,
  sitemapShardStatutesQuerySchema,
} from "@/api/handlers/legislation/sitemap";
import { routes } from "@/api/http/route";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import { withPublicCountryUnavailable } from "@/api/lib/legal-search/public-law-country";
import { refreshStatuteSitemapShards } from "@/api/lib/legal-search/statute-sitemap-shard-refresh";
import {
  STATUTE_SITEMAP_BODY_FORMAT,
  statuteSitemapBodyFormat,
  statuteSitemapSnapshotSql,
} from "@/api/lib/legal-search/statute-sitemap-shard-sql";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import type { AdmitLiveRead } from "@/api/lib/rate-limit/public-corpus-live-read";
import { liveReadAdmissionOf } from "@/api/lib/rate-limit/public-corpus-live-read";
import { getPublicCorpusClassPolicy } from "@/api/public-corpus-policy";
import { admitEveryLiveRead } from "@/api/tests/helpers/admit-live-read";
import {
  expectPublicCorpusRefusal,
  servePublicCorpusRoutes,
} from "@/api/tests/helpers/public-corpus-server";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

// A listed shard is answered from the body its refresh stored, or read live on
// the budgets sized for live reads. Both must be the same answer.

const DB_TEST_TIMEOUT_MS = 120_000;

const openSourceId = createSafeId<"legislationSource">();
const closedSourceId = createSafeId<"legislationSource">();

const testState = createTestState({ file: import.meta.path, config: env });
// The public corpus policy reads its own settings slice.
const corpusState = testState.forConfig(envPublicCorpus);

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let refreshDb: Parameters<typeof refreshStatuteSitemapShards>[0];
let legislationDb: LegislationReadDb;

testState.beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    // SAFETY: the PGlite handle implements the root select and transaction
    // surface the refresh uses.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded test database stands in for the root pool
    refreshDb = db as unknown as typeof refreshDb;
    legislationDb = async (read) =>
      await withPublicLawReaderRole(
        db,
        async (tx) =>
          // SAFETY: the role transaction exposes the production read surface.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded role transaction stands in for the public reader
          await read(tx as unknown as LegislationReadTransaction),
      );
    await db.insert(legislationSources).values([
      { id: openSourceId, adapterKey: "stored-shard-open", name: "Open" },
      {
        id: closedSourceId,
        adapterKey: "stored-shard-closed",
        name: "Withheld",
        descriptor: {
          license: "restricted",
          attribution: null,
          allowsRedistribution: false,
          allowsDerivedAi: false,
        },
      },
    ]);
  },
  DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres pushes the whole schema.
);

afterAll(async () => {
  await client.close();
});

type Version = {
  country: "CZE" | "SVK";
  eli: string;
  slug: string | null;
  source: "closed" | "open";
  updatedAt: Date;
  versionValidFrom: string;
  withdrawn: boolean;
};

const insertVersions = async (versions: readonly Version[]) => {
  if (versions.length === 0) {
    return;
  }
  await db.insert(legislationDocuments).values(
    versions.map(({ source, withdrawn, ...version }) => ({
      ...version,
      id: createSafeId<"legislationDocument">(),
      sourceId: source === "open" ? openSourceId : closedSourceId,
      title: version.slug ?? version.eli,
      language: version.country === "CZE" ? "cs" : "sk",
      ...(withdrawn
        ? ({
            windowDisposition: "withdrawn",
            windowDispositionBasis: "publisher-unlisted",
          } as const)
        : {}),
    })),
  );
};

const CZECH: Version = {
  country: "CZE",
  eli: "/eli/cz/sb/2012/89",
  slug: "89-2012-sb-obcansky-zakonik",
  source: "open",
  updatedAt: new Date("2026-03-04T12:00:00Z"),
  versionValidFrom: "2014-01-01",
  withdrawn: false,
};
const SLOVAK: Version = {
  ...CZECH,
  country: "SVK",
  eli: "/eli/sk/zz/1964/40",
  slug: "40-1964-zz-obciansky-zakonnik",
};
const CZECH_SHARD = { bucket: "all", country: "cze" };
const SLOVAK_SHARD = { bucket: "all", country: "svk" };

const storeBodies = async (versions: readonly Version[]) => {
  await db.delete(legislationDocuments).where(sql`true`);
  await insertVersions(versions);
  await refreshStatuteSitemapShards(refreshDb);
};

/** Changes one shard's stored row, as time or another build would. */
const overwriteShard = async (
  shard: { country: string },
  values: Partial<{
    body: string | null;
    bodyFormat: string | null;
    renderedAt: SQL | null;
  }>,
) => {
  await db
    .update(statuteSitemapShards)
    .set(values)
    .where(eq(statuteSitemapShards.country, shard.country.toUpperCase()));
};

const readShard = async (
  shard: { bucket: string; country: string },
  admitLiveRead: AdmitLiveRead,
) =>
  await listStatuteSitemapStatutesHandler(shard, legislationDb, {
    admitLiveRead,
  });

const refuseLiveRead: AdmitLiveRead = () =>
  panic("A shard with a servable body was read live");

const listedShards = async () => {
  const index = await listStatuteSitemapShardsHandler(legislationDb);
  return "items" in index
    ? index.items
    : panic("Expected a statute sitemap shard index");
};

beforeEach(async () => {
  await storeBodies([CZECH, SLOVAK]);
});

// Few values each, so Works share slugs, countries and versions often. The
// slugs are ones a sort may order by their hyphens or by their letters.
const versionArbitrary: fc.Arbitrary<Version> = fc.record({
  country: fc.constantFrom("CZE", "SVK"),
  eli: fc.nat({ max: 7 }).map((work) => `/eli/stored-shard/${work}`),
  slug: fc.option(
    fc.constantFrom(
      "act",
      "act-a",
      "act-b",
      "act1",
      "act-1",
      "acta",
      "10-act",
      "9-act",
    ),
    { nil: null, freq: 6 },
  ),
  source: fc.oneof(
    { weight: 5, arbitrary: fc.constant("open" as const) },
    { weight: 1, arbitrary: fc.constant("closed" as const) },
  ),
  updatedAt: fc
    .nat({ max: 400 })
    .map((hours) => new Date(Date.UTC(2026, 0, 1, hours))),
  versionValidFrom: fc.constantFrom("2000-01-01", "2010-06-30", "2026-01-01"),
  withdrawn: fc.oneof(
    { weight: 3, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
});

const corpusArbitrary = fc.uniqueArray(versionArbitrary, {
  maxLength: 24,
  selector: ({ country, eli, source, versionValidFrom }) =>
    [country, eli, source, versionValidFrom].join(" "),
});

test(
  "statute sitemap stored shard equals its live read",
  async () => {
    await assertProperty(
      "statute sitemap stored shard equals its live read",
      fc.asyncProperty(corpusArbitrary, async (versions) => {
        await storeBodies(versions);
        const shards = await listedShards();
        const stored = await Promise.all(
          shards.map(async (shard) => await readShard(shard, refuseLiveRead)),
        );
        await db
          .update(statuteSitemapShards)
          .set({ body: null })
          .where(sql`true`);
        const live = await Promise.all(
          shards.map(
            async (shard) => await readShard(shard, admitEveryLiveRead),
          ),
        );
        expect(stored).toEqual(live);
        // The index counts what the bodies list.
        const totals = await db
          .select({ total: statuteSitemapShards.total })
          .from(statuteSitemapShards)
          .orderBy(statuteSitemapShards.country);
        expect(totals.map(({ total }) => total)).toEqual(
          stored.map((page) =>
            "items" in page ? page.items.length : panic("Expected a page"),
          ),
        );
      }),
      { numRuns: 25 },
    );
  },
  propertyTestTimeout(DB_TEST_TIMEOUT_MS), // timeout: an embedded Postgres refreshes and reads once per run.
);

test("a refresh takes a withdrawn Work out of the stored body", async () => {
  const withdrawnLater: Version = {
    ...CZECH,
    eli: "/eli/cz/sb/2006/262",
    slug: "262-2006-sb-zakonik-prace",
  };
  await storeBodies([CZECH, withdrawnLater]);
  expect(await readShard(CZECH_SHARD, refuseLiveRead)).toMatchObject({
    items: [{ slug: withdrawnLater.slug }, { slug: CZECH.slug }],
  });

  await db
    .update(legislationDocuments)
    .set({
      windowDisposition: "withdrawn",
      windowDispositionBasis: "publisher-unlisted",
    })
    .where(eq(legislationDocuments.eli, withdrawnLater.eli));
  await refreshStatuteSitemapShards(refreshDb);

  expect(await readShard(CZECH_SHARD, refuseLiveRead)).toMatchObject({
    items: [{ slug: CZECH.slug }],
  });
});

test("a refresh delists a shard whose last Work left, and its request finds nothing", async () => {
  await storeBodies([CZECH]);
  expect(await readShard(SLOVAK_SHARD, refuseLiveRead)).toMatchObject({
    code: 404,
  });
});

test("a country without public pages is not found, whatever the index still lists", async () => {
  const closed = "FRA";
  expect(isPublicLegislationPageCountry(closed)).toBe(false);
  await db.insert(statuteSitemapShards).values({
    bucket: "all",
    country: closed,
    lastmod: "2026-03-04",
    total: 1,
  });

  expect(
    await listStatuteSitemapStatutesHandler(
      { country: closed.toLowerCase() },
      () => panic("A country without public pages must not be queried"),
      { admitLiveRead: refuseLiveRead },
    ),
  ).toMatchObject({ code: 404 });

  await using shards = serveShards();
  expect((await shards.read({ country: closed.toLowerCase() })).status).toBe(
    404,
  );
  expect(Object.fromEntries(shards.charges)).toEqual({
    "public-corpus-stored-body": 1,
  });
});

test("a shard is served from storage one minute below the age limit and read live one minute above it", async () => {
  const renderedMsAgo = (ageMs: number) =>
    sql`now() - ${ageMs} * interval '1 millisecond'`;
  const minute = 60_000;
  await overwriteShard(CZECH_SHARD, {
    renderedAt: renderedMsAgo(STATUTE_SITEMAP_BODY_MAX_AGE_MS - minute),
  });
  expect(await readShard(CZECH_SHARD, refuseLiveRead)).toMatchObject({
    items: [{ slug: CZECH.slug }],
  });

  let liveReads = 0;
  await overwriteShard(CZECH_SHARD, {
    renderedAt: renderedMsAgo(STATUTE_SITEMAP_BODY_MAX_AGE_MS + minute),
  });
  await readShard(CZECH_SHARD, async (read) => {
    liveReads += 1;
    return await read();
  });
  expect(liveReads).toBe(1);
});

test("the body format names the statement and its parameters", () => {
  expect(statuteSitemapBodyFormat(statuteSitemapSnapshotSql)).toBe(
    STATUTE_SITEMAP_BODY_FORMAT,
  );
  const formats = [
    statuteSitemapSnapshotSql,
    sql`${statuteSitemapSnapshotSql} -- another statement`,
    sql`SELECT ${"one"}`,
    sql`SELECT ${"two"}`,
  ].map(statuteSitemapBodyFormat);
  expect(new Set(formats).size).toBe(formats.length);
  for (const format of formats) {
    expect(format.length).toBeLessThanOrEqual(32);
  }
});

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
  const shard = createSafeBoundedPublicHandler(
    {
      effect: "read",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "public_indexing" },
      cache: { kind: "none" },
      response: withPublicCountryUnavailable(
        safePublicHandlerResponseSchemasWithStatusText(
          statuteSitemapStatutesSuccessResponseSchema,
        ),
      ),
      query: sitemapShardStatutesQuerySchema,
    },
    async function* ({ query, request }) {
      const admit = liveReadAdmissionOf(request);
      const response = yield* Result.await(
        Result.tryPromise(
          async () =>
            await readShard(
              { bucket: "all", country: query.country },
              async (read) =>
                await admit(async () => {
                  await duringLiveRead();
                  return await read();
                }),
            ),
        ),
      );
      return Result.ok(response);
    },
  );
  const server = servePublicCorpusRoutes([
    routes({ "/sitemap/statutes/shard": { GET: shard } }, { prefix: "/law" }),
  ]);
  return {
    charges: server.charges,
    read: async ({ country }: { country: string }) =>
      await server.get(`/law/sitemap/statutes/shard?country=${country}`),
    [Symbol.asyncDispose]: async () => {
      await server[Symbol.asyncDispose]();
    },
  };
};

test(
  "more stored shard requests than the live budget holds are all served, even while a live read holds the slot",
  async () => {
    await overwriteShard(SLOVAK_SHARD, { body: null });
    const reading = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    let liveReads = 0;
    await using shards = serveShards({
      duringLiveRead: async () => {
        liveReads += 1;
        if (liveReads === 1) {
          reading.resolve(undefined);
          await finish.promise;
        }
      },
    });
    const live = shards.read(SLOVAK_SHARD);
    const count = getPublicCorpusClassPolicy().classes.sitemap.global.max * 2;
    try {
      expect(await Promise.race([reading.promise, live])).toBeUndefined();
      const responses = await Promise.all(
        Array.from(
          { length: count },
          async () => await shards.read(CZECH_SHARD),
        ),
      );
      expect(responses.map(({ status }) => status)).toEqual(
        Array.from({ length: count }, () => 200),
      );
      expectPublicCorpusRefusal(await shards.read(SLOVAK_SHARD), 503);
    } finally {
      finish.resolve(undefined);
    }
    expect((await live).status).toBe(200);
    expect(shards.charges.get("public-corpus-stored-body")).toBe(count + 2);
  },
  DB_TEST_TIMEOUT_MS, // timeout: an embedded Postgres answers one read at a time.
);

for (const { state, values } of [
  { state: "missing", values: { body: null } },
  { state: "unreadable", values: { body: "[{" } },
  { state: "another shape", values: { body: '[{"slug":1}]' } },
  {
    state: "an earlier build's",
    values: { bodyFormat: "json-0000000000000000" },
  },
  // The row an earlier release's refresh writes.
  {
    state: "never stamped",
    values: { body: null, bodyFormat: null, renderedAt: null },
  },
  {
    state: "past the age bound",
    values: { renderedAt: sql`now() - interval '1 day'` },
  },
] satisfies {
  state: string;
  values: Parameters<typeof overwriteShard>[1];
}[]) {
  test(
    `a shard whose stored body is ${state} is read live, on the live read budgets`,
    async () => {
      await overwriteShard(CZECH_SHARD, values);
      await using shards = serveShards();
      const response = await shards.read(CZECH_SHARD);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        items: [{ country: "CZE", slug: CZECH.slug, lastmod: "2026-03-04" }],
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

test("every stored body names the build that can serve it", async () => {
  const stored = await db
    .select({ bodyFormat: statuteSitemapShards.bodyFormat })
    .from(statuteSitemapShards)
    .where(isNotNull(statuteSitemapShards.renderedAt));
  expect(stored).toEqual([
    { bodyFormat: STATUTE_SITEMAP_BODY_FORMAT },
    { bodyFormat: STATUTE_SITEMAP_BODY_FORMAT },
  ]);
});

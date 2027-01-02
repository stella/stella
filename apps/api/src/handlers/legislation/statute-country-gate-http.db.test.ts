import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";

import { apiRoutes } from "@/api/api-routes";
import { publicLegislationRoute } from "@/api/handlers/legislation/public-routes";
import { createHttpApp } from "@/api/http/app";
import { responseCachePolicy } from "@/api/http/cache";
import { mount } from "@/api/http/route";
import { createFeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { publicCorpusLiveReadAdmission } from "@/api/lib/rate-limit/public-corpus-live-read";
import { encodeCompatId } from "@/api/mcp/compat-ids";
import { MCP_ALL_RESOURCE_SCOPES } from "@/api/mcp/constants";
import { createMcpHttpRequestHandler } from "@/api/mcp/server-core";
import {
  getMcpToolDefinition,
  getMcpToolRequiredScopesHint,
  handleMcpToolCall,
  listMcpTools,
} from "@/api/mcp/tools";
import { withEuLegislation } from "@/api/tests/helpers/eu-legislation-capability";
import { legislationMcpContext } from "@/api/tests/helpers/legislation-mcp-context";
import { createLegislationTestDb } from "@/api/tests/helpers/legislation-test-db";
import {
  EU_ACT,
  EU_ACT_WORDS,
  insertRoadActs,
  OPEN_ACT,
  servePublicLawFrom,
} from "@/api/tests/helpers/statute-roads";
import { serveForTest } from "@/api/tests/helpers/test-server";

/**
 * The public addresses of a statute, asked over HTTP the way a browser asks
 * them, signed out and signed in. What a shared cache in front of the server
 * already holds is outside this test.
 */

const app = createHttpApp({
  routes: mount([publicLegislationRoute], {
    prefix: STELLA_API_VERSION_PREFIX,
    middleware: [publicCorpusLiveReadAdmission([])],
  }),
  middleware: [responseCachePolicy, errorBoundary],
});
const server = serveForTest(app);

type LegislationTestDb = Awaited<ReturnType<typeof createLegislationTestDb>>;
let stored: LegislationTestDb;
/** A database that holds the open act alone. */
let withoutAct: LegislationTestDb;
let current: LegislationTestDb;
let publicLaw: ReturnType<typeof servePublicLawFrom>;

// timeout: two embedded databases push the whole schema.
beforeAll(async () => {
  stored = await createLegislationTestDb();
  await insertRoadActs(stored.db);
  withoutAct = await createLegislationTestDb();
  await insertRoadActs(withoutAct.db, [OPEN_ACT]);
  current = stored;
  publicLaw = servePublicLawFrom(() => current.db);
}, 120_000);

afterAll(async () => {
  publicLaw.mockRestore();
  await server.stop();
  await stored.client.close();
  await withoutAct.client.close();
});

/** Asks a server that never stored the closed act. */
const neverStored = async <T>(read: () => Promise<T>) => {
  current = withoutAct;
  try {
    return await read();
  } finally {
    current = stored;
  }
};

const json = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const VISIT = `/law/statutes/${EU_ACT.id}`;
const ADDRESSES: Record<string, { url: string; init?: RequestInit }> = {
  "by id": { url: VISIT },
  "by address": {
    url: `/law/statutes/by-eli?${new URLSearchParams({ eli: EU_ACT.citedEli }).toString()}`,
  },
  "by readable address": {
    url: `/law/statutes/by-slug/${EU_ACT.slug}?country=EU`,
  },
  versions: { url: `${VISIT}/versions` },
  "preview of an article": {
    url: `${VISIT}/provisions/${EU_ACT.anchor}/preview`,
  },
  "history of an article": {
    url: `${VISIT}/provisions/${EU_ACT.anchor}/history`,
  },
  list: { url: "/law/statutes?country=EU" },
  shelf: { url: "/law/statutes/shelf?country=EU" },
  facets: { url: "/law/statutes/facets?country=EU" },
  search: {
    url: "/law/statutes/search",
    init: json({ query: EU_ACT.term, country: "EU", limit: 10 }),
  },
  "citation resolver": {
    url: "/law/statutes/resolve",
    init: json({
      works: [EU_ACT, OPEN_ACT].map(({ country, eli }) => ({
        country,
        eli,
        asOf: "2020-01-01",
      })),
    }),
  },
  "sitemap index": { url: "/law/sitemap/shards" },
  "sitemap part": {
    url: "/law/sitemap/statutes/shard?country=eu&bucket=all",
  },
};

/** What a signed-in browser adds to the same request. */
const SIGNED_IN = {
  cookie: "better-auth.session_token=member",
  authorization: "Bearer member",
};

const ask = async (name: string, added: Record<string, string> = {}) => {
  const { init, url = "" } = ADDRESSES[name] ?? {};
  const headers = new Headers({
    ...Object.fromEntries(new Headers(init?.headers)),
    ...added,
  });
  const response = await server.fetch(
    new Request(`http://localhost${STELLA_API_VERSION_PREFIX}${url}`, {
      ...init,
      headers,
    }),
  );
  return {
    status: response.status,
    cache: response.headers.get("cache-control"),
    body: await response.text(),
  };
};

/** The addresses that answer about an open act in the same breath. */
const ANSWER_FOR_BOTH: ReadonlySet<string> = new Set([
  "citation resolver",
  "sitemap index",
]);
const wordsIn = (body: string) =>
  [...EU_ACT_WORDS, `"${EU_ACT.documentType}"`].filter((word) =>
    body.includes(word),
  );

const PUBLISHER_SERVICE = "asks the publisher's own service";

/** What else the server answers about statutes: its road, or why it has none. */
const OTHER_ADDRESSES: Record<string, string> = {
  "GET /v1/law/:country/citations/resolve":
    "resolveLawCitation, refused before it reads",
  "GET /v1/legislation/corpus/:documentId": "memberRead",
  "POST /v1/legislation/corpus/search": "memberSearch",
  "POST /v1/legislation/matter-links/:workspaceId": "matterLink",
  "POST /v1/legislation/matter-links/:workspaceId/batch": "matterLink",
  "GET /v1/legislation/matter-links/:workspaceId":
    "lists a matter's own links, each made while its act was open",
  "DELETE /v1/legislation/matter-links/:workspaceId/:linkId":
    "removes a matter's own link",
  "GET /v1/legislation/borme/:date": PUBLISHER_SERVICE,
  "GET /v1/legislation/laws/:lawId": PUBLISHER_SERVICE,
  "GET /v1/legislation/laws/:lawId/blocks/:blockId": PUBLISHER_SERVICE,
  "GET /v1/legislation/laws/:lawId/related": PUBLISHER_SERVICE,
  "GET /v1/legislation/laws/:lawId/structure": PUBLISHER_SERVICE,
  "GET /v1/legislation/search": PUBLISHER_SERVICE,
};

describe("a statute over HTTP", () => {
  test.each(Object.keys(ADDRESSES))("%s: open, then closed", async (name) => {
    const open = await withEuLegislation(
      "admitted",
      async () => await ask(name),
    );
    expect(open.status).toBe(200);
    expect(wordsIn(open.body)).not.toEqual([]);

    await withEuLegislation("pending_public", async () => {
      const visitor = await ask(name);
      expect(visitor.status).toBeLessThan(500);
      expect(await ask(name, SIGNED_IN)).toEqual(visitor);
      // Nothing tells a closed act from one that was never stored.
      expect(await neverStored(async () => await ask(name))).toEqual(visitor);
      if (ANSWER_FOR_BOTH.has(name)) {
        expect(visitor.status).toBe(200);
        expect(visitor.body).toMatch(
          new RegExp(`${OPEN_ACT.id}|${OPEN_ACT.sitemapDay}`, "u"),
        );
        return;
      }
      // No cache keeps the closed answer, so an opening shows at once.
      expect(visitor.cache).toBe("private, no-store");
    });
  });

  test("every public address is asked above", () => {
    expect(Object.keys(ADDRESSES)).toHaveLength(publicLegislationRoute.length);
  });

  test("a signed-in request meets the same entry at each public address", () => {
    for (const { definition, method, path } of publicLegislationRoute) {
      const entries = apiRoutes.filter(
        (entry) =>
          entry.method === method &&
          entry.path === `${STELLA_API_VERSION_PREFIX}${path}`,
      );
      expect(entries).toHaveLength(1);
      expect(entries.at(0)?.definition).toBe(definition);
      expect(definition.access).toBe("public");
    }
  });

  test("every other address of a statute names its road", () => {
    const publicPaths = new Set(
      publicLegislationRoute.map(
        ({ path }) => `${STELLA_API_VERSION_PREFIX}${path}`,
      ),
    );
    expect(
      apiRoutes
        .filter(
          ({ path }) =>
            /\/(?:law|legislation|statutes?)(?:\/|$)/u.test(path) &&
            !publicPaths.has(path),
        )
        .map(({ method, path }) => `${method} ${path}`)
        .toSorted(),
    ).toEqual(Object.keys(OTHER_ADDRESSES).toSorted());
  });
});

describe("a statute over the MCP address", () => {
  const askMcp = async (token: string | null) => {
    const organizationId = "00000000-0000-4000-8000-000000000001";
    const userId = "00000000-0000-4000-8000-000000000002";
    const handler = createMcpHttpRequestHandler({
      admitStreamMember: async () => await Promise.resolve(true),
      authenticateMcpRequest: async () =>
        await Promise.resolve(
          Result.ok({
            organizationId,
            userId,
            scopes: [...MCP_ALL_RESOURCE_SCOPES],
          }),
        ),
      captureError: (error) => {
        throw error;
      },
      getMcpToolDefinition,
      getMcpToolRequiredScopesHint,
      handleMcpToolCall,
      listMcpResources: async () => await Promise.resolve([]),
      listMcpTools,
      readMcpResource: () => ({ contents: [] }),
      recordMcpSessionInitialized: () => undefined,
      resolveMcpSessionContext: async () =>
        await Promise.resolve({
          ...legislationMcpContext(current.legislationDb),
          accessibleWorkspaceIds: [],
          memberRole: "owner" as const,
          grantedScopes: [...MCP_ALL_RESOURCE_SCOPES],
          featureAccessSnapshot: createFeatureAccessSnapshot({
            organizationId,
            userId,
            decisions: new Map(),
          }),
        }),
    });
    const response = await handler(
      new Request("http://localhost/mcp", {
        ...json({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            name: "fetch",
            arguments: {
              id: encodeCompatId({ kind: "statute", eli: EU_ACT.eli }),
            },
          },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
      }),
    );
    return { status: response.status, body: await response.text() };
  };

  test("a model reads an open act and nothing of a closed one", async () => {
    const open = await withEuLegislation(
      "admitted",
      async () => await askMcp("member"),
    );
    expect(open.status).toBe(200);
    expect(open.body).toContain(EU_ACT.text);
    const closed = await withEuLegislation(
      "pending_public",
      async () => await askMcp("member"),
    );
    expect(
      await withEuLegislation(
        "pending_public",
        async () => await neverStored(async () => await askMcp("member")),
      ),
    ).toEqual(closed);
    expect(wordsIn(closed.body)).toEqual([]);
  });

  test("without a sign-in the address reads no act at all", async () => {
    const refused = await withEuLegislation(
      "admitted",
      async () => await askMcp(null),
    );
    expect(refused.status).toBe(401);
    expect(wordsIn(refused.body)).toEqual([]);
  });
});

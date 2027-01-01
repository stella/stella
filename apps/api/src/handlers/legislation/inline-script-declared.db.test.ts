import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { SafeDb } from "@/api/db/safe-db";
import {
  legislationDocuments,
  legislationSearchDocuments,
  legislationSources,
  statuteSitemapShards,
} from "@/api/db/schema";
import { buildActiveStatuteSection } from "@/api/handlers/chat/chat-prompt";
import { resolveCzechLaw } from "@/api/handlers/legal-resolve/law";
import {
  readStatuteByEliHandler,
  resolveStatuteExpression,
  resolveStatuteWorkVersion,
} from "@/api/handlers/legislation/by-eli";
import { readStatuteBySlugHandler } from "@/api/handlers/legislation/by-slug";
import { readLegislationFacetsHandler } from "@/api/handlers/legislation/facets";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import { listStatutesHandler } from "@/api/handlers/legislation/list";
import { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import { readProvisionPreviewHandler } from "@/api/handlers/legislation/provision-preview";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { publicLegislationRoute } from "@/api/handlers/legislation/public-routes";
import { resolveStatutesHandler } from "@/api/handlers/legislation/resolve";
import { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { readLegislationShelfHandler } from "@/api/handlers/legislation/shelf";
import {
  listStatuteSitemapShardsHandler,
  listStatuteSitemapStatutesHandler,
} from "@/api/handlers/legislation/sitemap";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import type {
  LegislationPublicReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { readCompatStatute } from "@/api/mcp/compat-corpus";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import type { McpToolResponse } from "@/api/mcp/tool-types";
import {
  isUnwordedValidationResult,
  serializeToolResult,
} from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { admitEveryLiveRead } from "@/api/tests/helpers/admit-live-read";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { wholeSections } from "@/api/tests/helpers/whole-prompt";
import { scriptAct } from "@/api/tests/inline-script-act";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * The script mark is written, and the public reader has no right to it. Every
 * public law read answers all the same, and says of each text, marked or not,
 * that powers and indices may be missing.
 */

const ELI = "https://www.e-sbirka.cz/eli/cz/sb/2016/422";
const SLUG = "422-2016-sb";
const ANCHOR = "par_5a";
const WARNING =
  "powers and indices may be missing in this text; check the official text";
const PAGE = { country: "CZE" } as const;

const earlier = {
  id: createSafeId<"legislationDocument">(),
  versionValidFrom: "2017-01-01",
  versionValidTo: "2020-01-01",
  metadata: {},
};
const marked = {
  id: createSafeId<"legislationDocument">(),
  versionValidFrom: "2020-01-01",
  versionValidTo: null,
  metadata: { inlineScriptVersion: 1 },
};

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let ownerDb: ReturnType<typeof drizzle>;
let legislationDb: LegislationPublicReadDb;

const readSearch: typeof searchLegislationHandler = async (
  body,
  _db,
  observer,
) =>
  await searchLegislationHandler(body, legislationDb, observer, {
    provider: "pg-fts",
    loadSearchConfigs: async () =>
      await Promise.resolve([
        {
          regconfig: "simple",
          useUnaccent: false,
          includeDefault: true,
          languages: [],
        },
      ]),
  });

const context = asTestRaw<AuthorizedMcpRequestContext>({
  testDependencies: {
    searchLegislationHandler: readSearch,
    resolveStatuteExpression: async (query, _db, surface) =>
      await resolveStatuteExpression(query, legislationDb, surface),
    resolveStatuteWorkVersion: async (query, _db, surface) =>
      await resolveStatuteWorkVersion(query, legislationDb, surface),
    readPublicLegislationHandler: async (id, _db, surface, options) =>
      await readPublicLegislationHandler(id, legislationDb, surface, options),
    listStatuteVersionsHandler: async (options) =>
      await listStatuteVersionsHandler({ ...options, legislationDb }),
    readProvisionHistoryHandler: async (options) =>
      await readProvisionHistoryHandler({ ...options, legislationDb }),
    readLegislationProvisionVersions: async (options) =>
      await readLegislationProvisionVersions({ ...options, legislationDb }),
    readVersionBlocks: async (options) =>
      await readVersionBlocks({ ...options, legislationDb }),
  } satisfies NonNullable<AuthorizedMcpRequestContext["testDependencies"]>,
});

// timeout: PGlite schema bootstrap loads the migrated test snapshot.
beforeAll(async () => {
  client = await createTestPglite();
  ownerDb = drizzle({ client });
  legislationDb = Object.assign(
    async <T>(read: (tx: LegislationReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(
        ownerDb,
        async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
      ),
    legislationPublicReadDb,
  );
  // The excerpt configuration the Postgres path highlights with.
  await ownerDb.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
  const sourceId = createSafeId<"legislationSource">();
  await ownerDb.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "inline-script-declared",
    name: "Declared script reading",
  });
  await ownerDb.insert(legislationDocuments).values(
    [earlier, marked].map((version) => ({
      ...version,
      sourceId,
      eli: ELI,
      slug: SLUG,
      title: "422/2016 Sb., vyhláška o radiační ochraně",
      documentType: "decree",
      country: "CZE",
      language: "cs",
      documentAst: scriptAct,
    })),
  );
  const searchableText = "Aktivita 10^−6 Bq";
  await ownerDb.insert(legislationSearchDocuments).values({
    documentId: marked.id,
    title: "422/2016 Sb., vyhláška o radiační ochraně",
    searchableText,
    language: "cs",
    regconfig: "simple",
    tsv: sql`to_tsvector('simple', ${searchableText})`,
  });
  await ownerDb.insert(statuteSitemapShards).values({
    country: "CZE",
    bucket: "all",
    lastmod: "2026-01-01",
    total: 1,
  });
}, 120_000);

afterAll(async () => {
  await client?.close();
});

test("the stored mark is beyond the public reader", async () => {
  expect(
    await ownerDb
      .select({ mark: legislationDocuments.inlineScriptVersion })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, marked.id)),
  ).toEqual([{ mark: 1 }]);
  const privileges = await legislationDb(
    async (tx) =>
      await tx
        .select({
          mark: sql<boolean>`has_column_privilege(current_user, 'legislation_documents', ${legislationDocuments.inlineScriptVersion.name}, 'SELECT')`,
          text: sql<boolean>`has_column_privilege(current_user, 'legislation_documents', ${legislationDocuments.fulltext.name}, 'SELECT')`,
        })
        .from(legislationSources),
  );
  expect(privileges).toEqual([{ mark: false, text: true }]);
});

const ROUTE_READS: Readonly<Record<string, () => Promise<unknown>>> = {
  "GET /law/sitemap/shards": async () =>
    await listStatuteSitemapShardsHandler(legislationDb),
  "GET /law/sitemap/statutes/shard": async () =>
    await listStatuteSitemapStatutesHandler(PAGE, legislationDb, {
      admitLiveRead: admitEveryLiveRead,
    }),
  "GET /law/statutes": async () =>
    await listStatutesHandler(PAGE, legislationDb),
  // The comparison page reads both of its wordings through this route.
  "GET /law/statutes/:documentId": async () =>
    await Promise.all(
      [earlier, marked].map(
        async ({ id }) =>
          await readPublicLegislationHandler(id, legislationDb, "pages"),
      ),
    ),
  "GET /law/statutes/:documentId/provisions/:anchor/history": async () =>
    await readProvisionHistoryHandler({
      documentId: marked.id,
      anchor: ANCHOR,
      query: {},
      legislationDb,
      surface: "pages",
    }),
  "GET /law/statutes/:documentId/provisions/:anchor/preview": async () =>
    await readProvisionPreviewHandler({
      documentId: marked.id,
      anchor: ANCHOR,
      citedAnchor: undefined,
      asOf: null,
      legislationDb,
    }),
  "GET /law/statutes/:documentId/versions": async () =>
    await listStatuteVersionsHandler({
      documentId: marked.id,
      query: {},
      legislationDb,
      surface: "pages",
    }),
  "GET /law/statutes/by-eli": async () =>
    await readStatuteByEliHandler({ eli: ELI }, legislationDb),
  "GET /law/statutes/by-slug/:slug": async () =>
    await readStatuteBySlugHandler({
      legislationDb,
      params: { slug: SLUG },
      query: { ...PAGE, window: "whole" },
    }),
  "GET /law/statutes/facets": async () =>
    await readLegislationFacetsHandler(PAGE, legislationDb),
  "GET /law/statutes/shelf": async () =>
    await readLegislationShelfHandler(PAGE, legislationDb),
  "POST /law/statutes/resolve": async () =>
    await resolveStatutesHandler(
      { works: [{ country: "CZE", eli: ELI, asOf: "2021-01-01" }] },
      legislationDb,
    ),
  "POST /law/statutes/search": async () =>
    await readSearch(
      { query: "aktivita", jurisdiction: "CZE", limit: 10 },
      legislationDb,
      "unobserved",
    ),
};

test("the reads below are all the public law routes", () => {
  expect(Object.keys(ROUTE_READS).toSorted()).toEqual(
    publicLegislationRoute
      .map((route) => `${route.method} ${route.path}`)
      .toSorted(),
  );
});

test.each(Object.entries(ROUTE_READS))(
  "%s answers without the mark",
  async (_route, read) => {
    const logs = installRecordingLogger();
    const answer = await read().finally(logs.restore);
    for (const part of Array.isArray(answer) ? answer : [answer]) {
      expect(isHttpStatusResponse(part)).toBe(false);
    }
    // The shelf and the facets answer a failed read with a 200: the shelf says
    // so in its answer, and both log it.
    expect(answer).not.toHaveProperty("unavailableReason");
    expect(logs.at("WARN")).toEqual([]);
    expect(JSON.stringify(answer)).not.toContain("inlineScript");
  },
);

const finished = (result: McpToolResponse): unknown => {
  if (isMcpEgressPlan(result) || isUnwordedValidationResult(result)) {
    return panic("Expected a finished law read");
  }
  const content = serializeToolResult(result).content.at(0);
  return content?.type === "text"
    ? JSON.parse(content.text)
    : panic("Missing law answer");
};

const warned = expect.objectContaining({ inlineScriptWarning: WARNING });

test("every law text an agent reads carries the note, marked or not", async () => {
  for (const as_of of ["2018-01-01", "2021-01-01"]) {
    expect(
      finished(
        await mcpToolHandler(
          LEGISLATION_TOOL_SET,
          "read_statute",
        )({ context, args: { eli: ELI, as_of } }),
      ),
    ).toMatchObject({ statute: warned });
    expect(
      finished(
        await mcpToolHandler(
          LEGISLATION_TOOL_SET,
          "read_statute_provisions",
        )({
          context,
          args: { items: [{ eli: ELI, anchor: ANCHOR, as_of }] },
        }),
      ),
    ).toMatchObject({ items: [warned] });
  }
  expect(
    finished(
      await mcpToolHandler(
        LEGISLATION_TOOL_SET,
        "read_provision_history",
      )({
        context,
        args: { eli: ELI, anchor: ANCHOR },
      }),
    ),
  ).toMatchObject({ items: [warned, warned] });
  expect(
    finished(
      await mcpToolHandler(
        LEGISLATION_TOOL_SET,
        "search_legislation",
      )({
        context,
        args: { country: "CZE", query: "aktivita" },
      }),
    ),
  ).toMatchObject({ results: [warned] });

  const fetched = await readCompatStatute({ context, eli: ELI });
  const act =
    fetched.type === "read" && fetched.subject.kind === "statute"
      ? fetched.subject
      : panic("Expected the fetched act");
  expect(inlineScriptWarning(act)).toEqual(warned);

  expect(
    await resolveCzechLaw(
      { collection: "sb", year: "2016", number: "422", section: "5a" },
      { legislationDb, today: () => "2026-01-01" },
    ),
  ).toMatchObject({ status: "resolved", document: warned });

  const section = await buildActiveStatuteSection({
    activeStatute: { documentId: marked.id },
    legislationDb,
    organizationId: undefined,
    safeDb: asTestRaw<SafeDb>(() => panic("No tenant data is read")),
    userId: undefined,
  });
  expect(wholeSections(section.unwrap())).toContain(WARNING);
});

test("the note is left out only for a reading that is known", () => {
  expect(inlineScriptWarning({ inlineScriptVersion: 1 })).toEqual({});
  expect(inlineScriptWarning({ inlineScriptVersion: null })).toEqual(warned);
  expect(inlineScriptWarning({})).toEqual(warned);
});

/**
 * What a search finds follows what its token may read: the caller's own stored
 * chats are found, counted and offered as a filter only with the chat scope,
 * whichever types the search asks for.
 */

import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";

import {
  chatThreads,
  chatThreadSearchDocuments,
  searchDocuments,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import searchFacets from "@/api/handlers/search/facets/list";
import { LIMITS } from "@/api/lib/limits";
import { CHAT_SEARCH_DISPLAY_METADATA_GENERATION } from "@/api/lib/search/chat-search-generation";
import type { GlobalSearchResultType } from "@/api/lib/search/types";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { modelViewOf } from "@/api/tests/helpers/mcp-model-view";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import searchResults from "./list";

const ids = createTestIds();
const WORD = "zzlease";

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await database.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
  await setupRlsTestData(database, ids);
  // One chat and one document of the caller hold the word.
  const found = {
    title: `${WORD} review`,
    tsv: sql`to_tsvector('simple', ${WORD})`,
  };
  await database
    .update(chatThreads)
    .set({ title: found.title })
    .where(eq(chatThreads.id, ids.chatThreadWorkspaceA1));
  await database
    .insert(chatThreadSearchDocuments)
    .values({
      ...found,
      threadId: ids.chatThreadWorkspaceA1,
      previewGeneration: CHAT_SEARCH_DISPLAY_METADATA_GENERATION,
    })
    .onConflictDoUpdate({
      target: chatThreadSearchDocuments.threadId,
      set: found,
    });
  await database
    .insert(searchDocuments)
    .values({
      ...found,
      entityId: ids.entityA1,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      kind: "document",
      searchableText: WORD,
    })
    .onConflictDoUpdate({ target: searchDocuments.entityId, set: found });
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const READ_ONLY = ["stella:read"] as const;
const READ_AND_CHAT = ["stella:read", "stella:chat"] as const;
/** A browser session carries no scopes: the person reads as themselves. */
const BROWSER = undefined;

type Scopes = typeof READ_ONLY | typeof READ_AND_CHAT | typeof BROWSER;

const databases = () => ({
  scopedDb: executeRowsScopedDb(
    createScopedDb(database, [ids.wsA1], ids.orgA, ids.userA1),
  ),
  safeDb: executeRowsSafeDb(
    createSafeDb(database, [ids.wsA1], ids.orgA, ids.userA1),
  ),
});

const filters = (types: GlobalSearchResultType[]) => ({
  query: WORD,
  types,
  kinds: [],
  editedByUserIds: [],
  mimeTypes: [],
});

const requestContext = (scopes: Scopes) => ({
  ...databases(),
  audit: NO_AUDIT,
  getActiveWorkspaceIds: async () => await Promise.resolve([ids.wsA1]),
  session: {
    activeOrganizationId: ids.orgA,
    ...(scopes === undefined ? {} : { grantedScopes: scopes }),
  },
  user: { id: ids.userA1 },
});

const answerSchema = v.object({
  hits: v.array(v.object({ type: v.string() })),
  facets: v.object({
    type: v.array(v.object({ value: v.string(), count: v.number() })),
  }),
});

/** The types of what was found, and of what the type filter counts. */
const typesIn = (answer: unknown) => {
  const { facets, hits } = v.parse(answerSchema, answer);
  return {
    counted: facets.type
      .filter(({ count }) => count > 0)
      .map(({ value }) => value)
      .toSorted(),
    found: hits.map(({ type }) => type).toSorted(),
  };
};

const searchByRequest = async (
  scopes: Scopes,
  types: GlobalSearchResultType[],
) =>
  typesIn(
    await searchResults.handler(
      createTestHandlerContext<Parameters<typeof searchResults.handler>[0]>({
        ...requestContext(scopes),
        body: {
          ...filters(types),
          workspaceIds: [],
          limit: LIMITS.searchPageSizeDefault,
        },
      }),
    ),
  );

const searchByTool = async (
  scopes: typeof READ_ONLY | typeof READ_AND_CHAT,
  types: GlobalSearchResultType[],
) => {
  const matter = { id: ids.wsA1, status: "active" as const };
  const answer = modelViewOf(
    await handleMcpToolCall({
      mode: "advanced",
      context: authorizedMcpContextForTest({
        ...databases(),
        organizationId: ids.orgA,
        userId: ids.userA1,
        userEmail: "member@example.test",
        memberRole: "owner",
        request: new Request("https://api.example.test/mcp"),
        grantedScopes: scopes,
        accessibleWorkspaceIds: [matter.id],
        accessibleWorkspaceIdSet: new Set([matter.id]),
        accessibleWorkspaceStatusById: new Map([[matter.id, matter.status]]),
        accessibleWorkspaces: [matter],
        createOperationDatabaseScope: () => ({
          ...databases(),
          pinServerValidatedWorkspaceId: (id: string) => id === matter.id,
        }),
        recordAuditEvent: async () => panic("A search records nothing"),
        testDependencies: {
          isCapabilityFeatureEnabled: () => true,
          consumeInvokeCapabilityRateLimit: async () => ({
            ok: true,
            retryAfterSeconds: 60,
          }),
          loadOrgSettingsForAuth: async () => ({
            orgAIConfig: null,
            orgAIConfigStatus: "ok",
            managedAIResidency: "eu",
            desktopAIActions: "preferred",
            lawSuggestions: "off",
            promptCachingEnabled: false,
          }),
        },
      }),
      toolName: MCP_CAPABILITY_EXECUTORS.read,
      args: {
        capability: "search.results.list",
        // An MCP caller names matters `matterIds`.
        input: {
          body: { ...filters(types), matterIds: [] },
          params: {},
          query: {},
        },
      },
    }),
  );
  return typesIn(answer["result"]);
};

const readers = [
  {
    reader: "a browser session",
    chat: true,
    search: async (types: GlobalSearchResultType[]) =>
      await searchByRequest(BROWSER, types),
  },
  {
    reader: "a token with the chat scope",
    chat: true,
    search: async (types: GlobalSearchResultType[]) =>
      await searchByRequest(READ_AND_CHAT, types),
  },
  {
    reader: "a token without the chat scope",
    chat: false,
    search: async (types: GlobalSearchResultType[]) =>
      await searchByRequest(READ_ONLY, types),
  },
  {
    reader: "a tool call with the chat scope",
    chat: true,
    search: async (types: GlobalSearchResultType[]) =>
      await searchByTool(READ_AND_CHAT, types),
  },
  {
    reader: "a tool call without the chat scope",
    chat: false,
    search: async (types: GlobalSearchResultType[]) =>
      await searchByTool(READ_ONLY, types),
  },
];

test.each(readers)(
  "$reader finds the document, and the chat: $chat",
  async ({ chat, search }) => {
    const all = chat ? ["chat", "document"] : ["document"];
    expect((await search([])).found).toEqual(all);
    expect((await search(["chat"])).found).toEqual(chat ? ["chat"] : []);
    expect((await search(["document"])).found).toEqual(["document"]);
    // The type filter also counts the types a search left out.
    for (const types of [[], ["chat"], ["document"]] as const) {
      const { counted } = await search([...types]);
      expect(counted.includes("chat")).toBe(chat);
    }
  },
);

test.each([
  { reader: "with the chat scope", scopes: READ_AND_CHAT },
  { reader: "without it", scopes: READ_ONLY },
])(
  "asking for chats only never offers a token $reader the matters of everything else",
  async ({ scopes }) => {
    const matters = async (types: GlobalSearchResultType[]) => {
      const answer: unknown = await searchFacets.handler(
        createTestHandlerContext<Parameters<typeof searchFacets.handler>[0]>({
          ...requestContext(scopes),
          body: {
            facet: "workspace",
            search: "",
            ...filters(types),
            workspaceIds: [],
            limit: 20,
          },
        }),
      );
      return answer;
    };
    expect(await matters(["chat"])).toEqual({ buckets: [] });
    expect(await matters([])).toMatchObject({
      buckets: [{ value: ids.wsA1, count: 1 }],
    });
  },
);

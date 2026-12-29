import { beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { RESOURCE_TYPE, resourceRef, toResourceName } from "@stll/api-contract";

import { toSafeId } from "@/api/lib/branded-types";
import { ArtefactProvenanceDecodeError } from "@/api/lib/chat/artefact-provenance";
import { LIMITS } from "@/api/lib/limits";
import { CHAT_SEARCH_DISPLAY_METADATA_GENERATION } from "@/api/lib/search/chat-search-generation";
import { chatThreadScopeSql } from "@/api/lib/search/chat-thread-scope-sql";
import { contactWorkspaceAccessSql } from "@/api/lib/search/contact-workspace-access-sql";
import { mapEntityHit } from "@/api/lib/search/global-search-mappers";
import {
  searchGlobal as searchGlobalWithDatabase,
  searchGlobalAggregations as searchGlobalAggregationsWithDatabase,
  searchGlobalHits as searchGlobalHitsWithDatabase,
} from "@/api/lib/search/index-global";
import {
  decodeGlobalSearchCursor,
  encodeGlobalSearchCursor,
} from "@/api/lib/search/pagination";
import {
  clearRootDbMocks,
  rootDbExecuteMock,
  rootDbTestDouble,
} from "@/api/tests/helpers/mock-root-db";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

/** Each parse of the typed text, answered here and kept out of the reads. */
let typedTextParses = 0;
const { scopedDb } = createScopedDbMock({
  ...rootDbTestDouble,
  execute: async (statement: SQL) => {
    if (new PgDialect().sqlToQuery(statement).sql.includes(" AS candidate")) {
      typedTextParses += 1;
      return [{ match: "'typed':*", candidate: "'typed':*" }];
    }
    return await rootDbExecuteMock(statement);
  },
});
type SearchQuery = Parameters<typeof searchGlobalWithDatabase>[0];
// A browser session's search unless a test passes an access token's scopes.
const searchGlobal = async (
  query: Omit<SearchQuery, "grantedScopes"> &
    Partial<Pick<SearchQuery, "grantedScopes">>,
) =>
  (
    await searchGlobalWithDatabase(
      { grantedScopes: undefined, ...query },
      { scopedDb },
    )
  ).unwrap();

// The final SQL LIMIT bounds the source page; chat has earlier candidate limits.
const sourcePageLimit = (compiled: ReturnType<PgDialect["sqlToQuery"]>) => {
  const parameter = [...compiled.sql.matchAll(/\bLIMIT \$(\d+)/gu)]
    .at(-1)
    ?.at(1);
  expect(parameter).toBeDefined();
  return compiled.params[Number(parameter) - 1];
};

const entityResourceName = (entityId: string) =>
  toResourceName(
    resourceRef({
      type: RESOURCE_TYPE.ENTITY,
      id: toSafeId<"entity">(entityId),
    }),
  );

describe("global search SQL scope", () => {
  beforeEach(() => {
    clearRootDbMocks();
    typedTextParses = 0;
  });

  test.each([undefined, {}, { version: 2, slots: {} }])(
    "propagates invalid chat provenance %j before ranking",
    async (metadata) => {
      const dialect = new PgDialect();
      rootDbExecuteMock.mockImplementation(async (query) => {
        const text = dialect.sqlToQuery(query).sql;
        return text.includes("t.generation_provenance")
          ? [
              {
                id: "00000000-0000-4000-8000-000000000003",
                title: "Generated title",
                title_source: "ai",
                generation_provenance: metadata,
                source_messages: [],
                updated_at: new Date("2026-07-29T08:00:00.000Z"),
                tier: 0,
                score: 0,
              },
            ]
          : [];
      });
      const result = await searchGlobalWithDatabase(
        {
          query: "",
          organizationId: toSafeId<"organization">("org_1"),
          userId: toSafeId<"user">("user_1"),
          accessibleWorkspaceIds: [],
          selectedWorkspaceIds: [],
          types: ["chat"],
          grantedScopes: undefined,
          editedByUserIds: [],
          mimeTypes: [],
          limit: 10,
        },
        { scopedDb },
      );
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toBeInstanceOf(ArtefactProvenanceDecodeError);
      }
      const reads = rootDbExecuteMock.mock.calls.map(
        ([query]) => dialect.sqlToQuery(query).sql,
      );
      expect(
        reads.some((text) => text.includes("t.generation_provenance")),
      ).toBe(true);
      expect(
        reads.some((text) => text.includes("FROM jsonb_to_recordset")),
      ).toBe(false);
    },
  );

  test("always constrains contact search to accessible workspaces", async () => {
    const dialect = new PgDialect();
    const compiled = dialect.sqlToQuery(
      contactWorkspaceAccessSql({
        organizationId: toSafeId<"organization">("org_1"),
        accessibleWorkspaceIds: [
          toSafeId<"workspace">("ws_1"),
          toSafeId<"workspace">("ws_2"),
        ],
        selectedWorkspaceIds: [],
      }),
    );

    expect(compiled.sql).toContain("w.id = ANY");
    expect(compiled.sql).toContain("w.organization_id");
    expect(compiled.params).toEqual(["ws_1", "ws_2", "org_1"]);
  });

  test("intersects the user's selection with the accessible allowlist", async () => {
    const dialect = new PgDialect();
    const compiled = dialect.sqlToQuery(
      contactWorkspaceAccessSql({
        organizationId: toSafeId<"organization">("org_1"),
        accessibleWorkspaceIds: [
          toSafeId<"workspace">("ws_1"),
          toSafeId<"workspace">("ws_2"),
        ],
        selectedWorkspaceIds: [toSafeId<"workspace">("ws_1")],
      }),
    );

    expect(compiled.sql).toContain("w.id = ANY");
    expect(compiled.params).toEqual(["ws_1", "org_1"]);
  });

  test("scopes chat search to the calling user, org, and data workspaces", () => {
    const dialect = new PgDialect();
    const compiled = dialect.sqlToQuery(
      chatThreadScopeSql({
        userId: toSafeId<"user">("user_1"),
        organizationId: toSafeId<"organization">("org_1"),
        accessibleWorkspaceIds: [
          toSafeId<"workspace">("ws_1"),
          toSafeId<"workspace">("ws_2"),
        ],
        selectedWorkspaceIds: [],
      }),
    );

    // The user filter restates the chat-thread policy: threads are
    // per-user, so the predicate keeps the plan on the caller's rows.
    expect(compiled.sql).toContain("t.user_id =");
    expect(compiled.sql).toContain("t.organization_id =");
    // A workspace-scoped thread must live in an accessible workspace,
    // and every embedded data workspace must stay within reach.
    expect(compiled.sql).toContain("t.workspace_id IS NULL");
    expect(compiled.sql).toContain("data_workspace_ids <@");
    // Two accessible-workspace arrays (workspace scope + data scope),
    // no selection clause: six params total.
    expect(compiled.params).toEqual([
      "user_1",
      "org_1",
      "ws_1",
      "ws_2",
      "ws_1",
      "ws_2",
    ]);
  });

  test("narrows chat search to selected thread or data workspaces", () => {
    const dialect = new PgDialect();
    const compiled = dialect.sqlToQuery(
      chatThreadScopeSql({
        userId: toSafeId<"user">("user_1"),
        organizationId: toSafeId<"organization">("org_1"),
        accessibleWorkspaceIds: [
          toSafeId<"workspace">("ws_1"),
          toSafeId<"workspace">("ws_2"),
        ],
        selectedWorkspaceIds: [toSafeId<"workspace">("ws_1")],
      }),
    );

    expect(compiled.sql).toContain("t.workspace_id = ANY");
    expect(compiled.sql).toContain("t.data_workspace_ids &&");
    expect(compiled.params).toEqual([
      "user_1",
      "org_1",
      "ws_1",
      "ws_2",
      "ws_1",
      "ws_2",
      "ws_1",
      "ws_1",
    ]);
  });

  test.each(["chat", "matter"] as const)(
    "retains exact chat counts and facets when selecting %s",
    async (type) => {
      const dialect = new PgDialect();
      rootDbExecuteMock.mockImplementation(async (query) => {
        const text = dialect.sqlToQuery(query).sql;
        return text.includes("count(*)::int AS total") &&
          text.includes("FROM chat_thread_search_documents cst")
          ? [{ total: 7 }]
          : [];
      });
      const result = await searchGlobal({
        query: "decision",
        organizationId: toSafeId<"organization">("org_1"),
        userId: toSafeId<"user">("user_1"),
        accessibleWorkspaceIds: [],
        selectedWorkspaceIds: [],
        types: [type],
        editedByUserIds: [],
        mimeTypes: [],
        limit: 10,
      });
      expect(result.hits).toEqual([]);
      expect(result.totalCount).toBe(type === "chat" ? 7 : 0);
      expect(
        result.facets.type.find(({ value }) => value === "chat")?.count,
      ).toBe(7);
    },
  );

  test("a case-law-only search reads no case law", async () => {
    const result = await searchGlobal({
      query: "proportionality",
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
      accessibleWorkspaceIds: [],
      selectedWorkspaceIds: [],
      types: ["case-law"],
      editedByUserIds: [],
      mimeTypes: [],
      limit: 10,
    });

    // The palette's case-law section asks the corpus search engine; global
    // search never ranks the corpus in its own transaction.
    const dialect = new PgDialect();
    const caseLawReads = rootDbExecuteMock.mock.calls
      .map(([query]) => dialect.sqlToQuery(query).sql)
      .filter((sqlText) => sqlText.includes("case_law_"));
    expect(caseLawReads).toEqual([]);
    expect(result.hits).toEqual([]);
    expect(result.totalCount).toBe(0);
    expect(result.facets.type.some(({ value }) => value === "case-law")).toBe(
      false,
    );
  });

  test("maps the last editor avatar for document hits", () => {
    const { hit } = mapEntityHit({
      id: "entity_1",
      workspace_id: "ws_1",
      workspace_name: "Commercial dispute",
      type: "document",
      title: "Interim injunction memo.pdf",
      last_edited_by_name: "Clara Novak",
      last_edited_by_image: "https://example.test/clara.png",
      file_field_id: "field_1",
      file_property_id: "property_1",
      mime_type: "application/pdf",
      headline: "Interim injunction memo",
      tier: 4,
      score: 0.9,
      updated_at: new Date("2026-04-30T08:00:00.000Z"),
    });

    expect(hit).toMatchObject({
      type: "document",
      lastEditedByName: "Clara Novak",
      lastEditedByImage: "https://example.test/clara.png",
      fileFieldId: "field_1",
      filePropertyId: "property_1",
    });
  });

  test("applies source cursors and bounds each chat candidate batch", async () => {
    const sourceCases = [
      {
        tableSql: "FROM search_documents sd",
        idSql: "'entity:' || sd.entity_id::text",
      },
      {
        tableSql: "FROM workspace_search_documents wsd",
        idSql: "'matter:' || wsd.workspace_id::text",
      },
      {
        tableSql: "FROM contact_search_documents csd",
        idSql: "'contact:' || csd.contact_id::text",
      },
    ] as const;
    const dialect = new PgDialect();

    await searchGlobal({
      query: "contract",
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
      accessibleWorkspaceIds: [toSafeId<"workspace">("ws_1")],
      selectedWorkspaceIds: [],
      types: [],
      editedByUserIds: [],
      mimeTypes: [],
      updatedTo: "2026-07-29T08:00:00.000Z",
      cursor: encodeGlobalSearchCursor({
        tier: 2,
        score: 0.75,
        id: "entity:boundary",
        seen: 3,
      }),
      limit: 3,
    });

    expect(rootDbExecuteMock).toHaveBeenCalledTimes(4);
    const compiledQueries = rootDbExecuteMock.mock.calls.map(([query]) =>
      dialect.sqlToQuery(query),
    );
    const sourceQueries = sourceCases.map((source) => {
      const compiled = compiledQueries.find(({ sql }) =>
        sql.includes(source.tableSql),
      );
      if (compiled === undefined) {
        throw new Error(`Missing query for ${source.tableSql}`);
      }
      return { source, compiled };
    });

    for (const { source, compiled } of sourceQueries) {
      expect(compiled.sql).toContain(source.idSql);
      expect(compiled.sql).toMatch(/COLLATE "C"\)\s+< \(/u);
      expect(compiled.params).toContain(0.75);
      expect(sourcePageLimit(compiled)).toBe(4);
    }

    const matterQuery = sourceQueries.at(1)?.compiled;
    // One boost parameter is in the selected score, one in the page's boundary.
    expect(matterQuery?.params.filter((param) => param === 0.15)).toHaveLength(
      2,
    );
    const chatQuery = compiledQueries.find(({ sql }) =>
      sql.includes("FROM chat_thread_search_documents cst"),
    );
    expect(chatQuery?.sql).toContain("cst.preview_generation =");
    expect(chatQuery?.params).toContain(
      CHAT_SEARCH_DISPLAY_METADATA_GENERATION,
    );
    expect(chatQuery?.sql).not.toContain('COLLATE "C" <');
    expect(
      chatQuery === undefined ? undefined : sourcePageLimit(chatQuery),
    ).toBe(LIMITS.searchChatCandidateThreadsMax + 1);
  });

  test("uses updated time as the keyset value for empty-query search", async () => {
    const cursorValue = Date.parse("2026-07-29T08:00:00.000Z");
    const dialect = new PgDialect();

    await searchGlobal({
      query: "",
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
      accessibleWorkspaceIds: [toSafeId<"workspace">("ws_1")],
      selectedWorkspaceIds: [],
      types: ["document"],
      editedByUserIds: [],
      mimeTypes: [],
      cursor: encodeGlobalSearchCursor({
        tier: 0,
        score: cursorValue,
        id: "entity:boundary",
        seen: 3,
      }),
      limit: 3,
    });

    expect(rootDbExecuteMock).toHaveBeenCalledTimes(1);
    const query = rootDbExecuteMock.mock.calls.at(0)?.at(0);
    if (query === undefined) {
      throw new Error("Missing empty-query document search query");
    }
    const compiled = dialect.sqlToQuery(query);
    expect(compiled.sql).toContain(
      "extract(epoch from sd.updated_at)::float8 * 1000",
    );
    expect(compiled.sql).not.toContain("sd.tsv @@");
    expect(compiled.params).toContain(cursorValue);
    expect(sourcePageLimit(compiled)).toBe(4);
  });

  test("preserves the SQL timestamp score in filter-only cursors", async () => {
    const dialect = new PgDialect();
    const preciseScore = Date.parse("2026-07-29T08:00:00.999Z") + 0.5;
    rootDbExecuteMock.mockImplementation(
      async (query): Promise<Record<string, unknown>[]> => {
        const compiled = dialect.sqlToQuery(query);
        if (
          compiled.sql.includes("FROM search_documents sd") &&
          compiled.sql.includes("AS file_field_id")
        ) {
          return [
            {
              id: "entity_1",
              workspace_id: "ws_1",
              workspace_name: "Matter",
              type: "document",
              title: "First",
              headline: null,
              tier: 0,
              score: preciseScore,
              updated_at: new Date("2026-07-29T08:00:00.999Z"),
            },
            {
              id: "entity_2",
              workspace_id: "ws_1",
              workspace_name: "Matter",
              type: "document",
              title: "Second",
              headline: null,
              tier: 0,
              score: preciseScore - 0.4,
              updated_at: new Date("2026-07-29T08:00:00.999Z"),
            },
          ];
        }
        return [];
      },
    );

    const result = await searchGlobal({
      query: "",
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
      accessibleWorkspaceIds: [toSafeId<"workspace">("ws_1")],
      selectedWorkspaceIds: [],
      types: ["document"],
      editedByUserIds: [],
      mimeTypes: [],
      limit: 1,
    });

    expect(result.hits.map(({ id }) => id)).toEqual(["entity:entity_1"]);
    expect(result.hits.map(({ resourceName }) => resourceName)).toEqual([
      entityResourceName("entity_1"),
    ]);
    expect(decodeGlobalSearchCursor(result.nextCursor ?? undefined)).toEqual({
      tier: 0,
      score: preciseScore,
      id: "entity:entity_1",
      seen: 1,
    });
  });

  test("ranks a diacritics-insensitive exact filename above fifty weak matters", async () => {
    const dialect = new PgDialect();
    rootDbExecuteMock.mockImplementation(
      async (statement): Promise<Record<string, unknown>[]> => {
        const queryText = dialect.sqlToQuery(statement).sql;
        if (queryText.includes("FROM search_documents sd")) {
          return [
            {
              id: "exact_file",
              workspace_id: "ws_1",
              workspace_name: "Matter",
              type: "document",
              title: "Žaloba Přehled.pdf",
              tier: 4,
              score: 0.01,
              updated_at: new Date("2026-07-29T08:00:00.000Z"),
            },
          ];
        }
        if (queryText.includes("FROM workspace_search_documents wsd")) {
          return Array.from({ length: 50 }, (_, index) => ({
            id: `weak_matter_${index}`,
            title: `Žaloba matter ${index}`,
            tier: 1,
            score: 100 - index,
            updated_at: new Date("2026-07-29T08:00:00.000Z"),
          }));
        }
        return [];
      },
    );

    const result = await searchGlobal({
      query: "Zaloba Prehled.pdf",
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
      accessibleWorkspaceIds: [toSafeId<"workspace">("ws_1")],
      selectedWorkspaceIds: [],
      types: ["document", "matter"],
      editedByUserIds: [],
      mimeTypes: [],
      limit: 51,
    });

    expect(result.hits.at(0)?.id).toBe("entity:exact_file");
    const rankingQueries = rootDbExecuteMock.mock.calls
      .map(([statement]) => dialect.sqlToQuery(statement).sql)
      .filter((queryText) => queryText.includes(" AS tier"));
    expect(rankingQueries).toHaveLength(2);
    for (const queryText of rankingQueries) {
      expect(queryText).toContain("lower(unaccent(arabic_normalize(");
      expect(queryText).toContain("starts_with(");
      expect(queryText).toContain("to_tsvector('simple'");
      expect(queryText).toContain("ORDER BY tier DESC, score DESC");
    }
  });

  test("ranks title prefixes above loose body matches", async () => {
    const dialect = new PgDialect();
    rootDbExecuteMock.mockImplementation(
      async (statement): Promise<Record<string, unknown>[]> => {
        if (
          !dialect
            .sqlToQuery(statement)
            .sql.includes("FROM search_documents sd")
        ) {
          return [];
        }
        return [
          {
            id: "loose",
            workspace_id: "ws_1",
            workspace_name: "Matter",
            type: "document",
            title: "Unrelated title",
            tier: 1,
            score: 100,
            updated_at: new Date("2026-07-29T08:00:00.000Z"),
          },
          {
            id: "prefix",
            workspace_id: "ws_1",
            workspace_name: "Matter",
            type: "document",
            title: "Contract review notes",
            tier: 3,
            score: 0.01,
            updated_at: new Date("2026-07-29T08:00:00.000Z"),
          },
        ];
      },
    );

    const result = await searchGlobal({
      query: "Contract review",
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
      accessibleWorkspaceIds: [toSafeId<"workspace">("ws_1")],
      selectedWorkspaceIds: [],
      types: ["document"],
      editedByUserIds: [],
      mimeTypes: [],
      limit: 2,
    });

    expect(result.hits.map(({ id }) => id)).toEqual([
      "entity:prefix",
      "entity:loose",
    ]);
  });

  test("selects the filtered file field and prefers previewable extracted sources", async () => {
    await searchGlobal({
      query: "indemnity",
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
      accessibleWorkspaceIds: [],
      selectedWorkspaceIds: [],
      types: ["document"],
      editedByUserIds: [],
      mimeTypes: ["application/pdf"],
      limit: 10,
    });

    const dialect = new PgDialect();
    const entityQueries = rootDbExecuteMock.mock.calls
      .map(([query]) => dialect.sqlToQuery(query))
      .filter(({ sql: sqlText }) => sqlText.includes("file_field.field_id"));

    expect(entityQueries.length).toBeGreaterThan(0);
    for (const compiled of entityQueries) {
      expect(compiled.sql).toContain("FROM extracted_content ec");
      expect(compiled.sql).toContain("ec.source_field_id = f.id");
      expect(compiled.sql).toContain("f.property_id");
      expect(compiled.sql).toContain("files.mime_type = ANY");
      expect(compiled.sql).toContain("files.is_extracted_source DESC");
      expect(compiled.sql).toContain("files.field_id ASC");
      expect(compiled.params).toContain("application/pdf");
      expect(compiled.params).toContain(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );
    }
    expect(
      entityQueries.some((compiled) =>
        compiled.sql.includes("file_field.property_id AS file_property_id"),
      ),
    ).toBeTrue();
  });

  test("searchGlobalHits skips all count and facet SQL statements while searchGlobalAggregations runs only aggregates", async () => {
    const baseQuery = {
      query: "indemnity",
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
      accessibleWorkspaceIds: [toSafeId<"workspace">("ws_1")],
      selectedWorkspaceIds: [],
      types: [],
      grantedScopes: undefined,
      editedByUserIds: [],
      mimeTypes: [],
      limit: 10,
    } as const;
    const dialect = new PgDialect();

    const hitsOnly = (
      await searchGlobalHitsWithDatabase(baseQuery, { scopedDb })
    ).unwrap();
    const hitStatements = rootDbExecuteMock.mock.calls.map(
      ([query]) => dialect.sqlToQuery(query).sql,
    );
    expect(hitStatements).toHaveLength(4);
    expect(
      hitStatements.filter((sqlText) => /\bcount\s*\(/iu.test(sqlText)),
    ).toHaveLength(0);

    clearRootDbMocks();
    rootDbExecuteMock.mockResolvedValue([]);

    const aggregationsOnly = await searchGlobalAggregationsWithDatabase(
      baseQuery,
      { scopedDb },
    );
    const aggregationStatements = rootDbExecuteMock.mock.calls.map(
      ([query]) => dialect.sqlToQuery(query).sql,
    );
    // The entity total and every facet share one statement.
    expect(aggregationStatements).toHaveLength(4);
    expect(
      aggregationStatements.every((sqlText) => /\bcount\s*\(/iu.test(sqlText)),
    ).toBeTrue();

    clearRootDbMocks();
    rootDbExecuteMock.mockResolvedValue([]);

    const combined = (
      await searchGlobalWithDatabase(baseQuery, { scopedDb })
    ).unwrap();
    expect(combined).toEqual({
      ...hitsOnly,
      ...aggregationsOnly,
    });
    // The page, its counts and its facets share one parse.
    expect(typedTextParses).toBe(3);
  });
});

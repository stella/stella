import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  chatThreads,
  chatThreadSearchDocuments,
  entities,
  entityVersions,
  fields,
  properties,
  searchDocuments,
  workspaceMembers,
  workspaces,
  workspaceSearchDocuments,
} from "@/api/db/schema";
import { createMembershipScopedDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CHAT_SEARCH_DISPLAY_METADATA_GENERATION } from "@/api/lib/search/chat-search-generation";
import { searchGlobal, searchGlobalFacet } from "@/api/lib/search/index-global";
import type {
  GlobalFacetSearchQuery,
  GlobalSearchQuery,
} from "@/api/lib/search/index-global";
import { createPgFtsSearchReader } from "@/api/lib/search/pg-fts-provider";
import { readSearchPreview } from "@/api/lib/search/preview";
import type { FacetBucket, GlobalSearchHit } from "@/api/lib/search/types";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { executeRowsScopedDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

let testDb: TestDatabase;

const organizationId = mintAuthProviderId<"organization">();
const otherOrganizationId = mintAuthProviderId<"organization">();

const viewer = mintAuthProviderId<"user">();
const colleague = mintAuthProviderId<"user">();
/** Live account whose membership in the organization has ended. */
const departed = mintAuthProviderId<"user">();
/** Live account with no tie to the organization. */
const unrelated = mintAuthProviderId<"user">();
const deletedContributor = mintAuthProviderId<"user">();
/** Organization member who belongs to no matter. */
const newcomer = mintAuthProviderId<"user">();

const openMatter = createSafeId<"workspace">();
const secondMatter = createSafeId<"workspace">();
/** Same organization, outside the viewer's matters. */
const closedMatter = createSafeId<"workspace">();

const documentBy = {
  self: createSafeId<"entity">(),
  colleague: createSafeId<"entity">(),
  departed: createSafeId<"entity">(),
  unrelated: createSafeId<"entity">(),
  deletedContributor: createSafeId<"entity">(),
  nobody: createSafeId<"entity">(),
  closedMatter: createSafeId<"entity">(),
};

const displayNames = new Map<string, string>([
  [viewer, "Viewer"],
  [colleague, "Colleague"],
  [departed, "Departed"],
  [unrelated, "Unrelated"],
  [deletedContributor, "Deleted contributor"],
  [newcomer, "Newcomer"],
]);

const displayName = (userId: string): string =>
  displayNames.get(userId) ?? panic(`No fixture name for ${userId}`);

const imageOf = (userId: string) => `https://example.test/${userId}.png`;

type DocumentFixture = {
  id: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
  title: string;
  lastEditedBy: SafeId<"user"> | null;
};

const documentFixtures: DocumentFixture[] = [
  {
    id: documentBy.self,
    workspaceId: openMatter,
    title: "Self memo",
    lastEditedBy: viewer,
  },
  {
    id: documentBy.colleague,
    workspaceId: openMatter,
    title: "Colleague memo",
    lastEditedBy: colleague,
  },
  {
    id: documentBy.departed,
    workspaceId: openMatter,
    title: "Departed memo",
    lastEditedBy: departed,
  },
  {
    id: documentBy.unrelated,
    workspaceId: openMatter,
    title: "Unrelated memo",
    lastEditedBy: unrelated,
  },
  {
    id: documentBy.deletedContributor,
    workspaceId: openMatter,
    title: "Deleted contributor memo",
    lastEditedBy: deletedContributor,
  },
  {
    id: documentBy.nobody,
    workspaceId: secondMatter,
    title: "Unedited memo",
    lastEditedBy: null,
  },
  {
    id: documentBy.closedMatter,
    workspaceId: closedMatter,
    title: "Closed memo",
    lastEditedBy: colleague,
  },
];

const visibleDocumentIds = documentFixtures
  .filter((document) => document.workspaceId !== closedMatter)
  .map((document) => document.id)
  .toSorted();

/** The request handle production auth builds for a signed-in member. */
const requestScope = (userId: SafeId<"user">): ScopedDb =>
  executeRowsScopedDb(
    createMembershipScopedDb(testDb, {
      organizationId,
      serverValidatedWorkspaceIds: [],
      userId,
    }),
  );

/** The owner connection, which reads without the row policies. */
const ownerHandle = (): ScopedDb =>
  executeRowsScopedDb(async (fn) => await testDb.transaction(fn));

const documentQuery = (
  overrides: Partial<GlobalSearchQuery> = {},
): GlobalSearchQuery => ({
  query: "",
  organizationId,
  userId: viewer,
  accessibleWorkspaceIds: [openMatter, secondMatter],
  selectedWorkspaceIds: [],
  types: ["document"],
  grantedScopes: undefined,
  editedByUserIds: [],
  mimeTypes: [],
  limit: 50,
  ...overrides,
});

const facetQuery = (
  facet: GlobalFacetSearchQuery["facet"],
  overrides: Partial<GlobalFacetSearchQuery> = {},
): GlobalFacetSearchQuery => ({
  facet,
  search: "",
  query: "",
  organizationId,
  accessibleWorkspaceIds: [openMatter, secondMatter],
  selectedWorkspaceIds: [],
  types: ["document"],
  grantedScopes: undefined,
  editedByUserIds: [],
  mimeTypes: [],
  limit: 50,
  ...overrides,
});

const search = async (scopedDb: ScopedDb, query: GlobalSearchQuery) =>
  (await searchGlobal(query, { scopedDb })).unwrap();

const entityHitsById = (hits: readonly GlobalSearchHit[]) =>
  new Map(
    hits.flatMap((hit) =>
      "entityId" in hit && "lastEditedByName" in hit
        ? [[hit.entityId, hit] as const]
        : [],
    ),
  );

const bucketValues = (buckets: readonly FacetBucket[]) =>
  buckets.map((bucket) => bucket.value).toSorted();

beforeAll(async () => {
  testDb = await getTestDb();
  await testDb.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );

  await testDb.insert(user).values(
    [viewer, colleague, departed, unrelated, deletedContributor, newcomer].map(
      (id) => ({
        id,
        name: displayName(id),
        email: `${id}@test.local`,
        image: imageOf(id),
        deletedAt: id === deletedContributor ? new Date() : null,
      }),
    ),
  );
  await testDb.insert(organization).values([
    {
      id: organizationId,
      name: "Scope org",
      slug: `scope-${organizationId}`,
      createdAt: new Date(),
    },
    {
      id: otherOrganizationId,
      name: "Other org",
      slug: `other-${otherOrganizationId}`,
      createdAt: new Date(),
    },
  ]);
  await Promise.all(
    [organizationId, otherOrganizationId].map(
      async (id) =>
        await recordNewOrganizationAccessState(testDb, {
          organizationId: id,
          now: new Date(),
        }),
    ),
  );
  await testDb.insert(member).values(
    (
      [
        [viewer, organizationId],
        [colleague, organizationId],
        [newcomer, organizationId],
        [departed, otherOrganizationId],
      ] as const
    ).map(([userId, memberOrganizationId]) => ({
      id: mintAuthProviderIdValue(),
      userId,
      organizationId: memberOrganizationId,
      role: "member",
      createdAt: new Date(),
    })),
  );
  await testDb.insert(workspaces).values(
    [openMatter, secondMatter, closedMatter].map((id, index) => ({
      id,
      organizationId,
      name: `Matter ${index}`,
      reference: `SCOPE-${index}-${id}`,
      status: "active" as const,
    })),
  );
  await testDb.insert(workspaceMembers).values(
    (
      [
        [openMatter, viewer],
        [secondMatter, viewer],
        [openMatter, colleague],
        [closedMatter, colleague],
      ] as const
    ).map(([workspaceId, userId]) => ({
      id: createSafeId<"workspaceMember">(),
      workspaceId,
      userId,
    })),
  );
  await testDb.insert(workspaceSearchDocuments).values(
    [openMatter, closedMatter].map((workspaceId) => ({
      workspaceId,
      organizationId,
      title: `Matter ${workspaceId}`,
    })),
  );

  await testDb.insert(entities).values(
    documentFixtures.map((document) => ({
      id: document.id,
      workspaceId: document.workspaceId,
      kind: "document" as const,
      name: document.title,
      lastEditedBy: document.lastEditedBy,
    })),
  );
  for (const document of documentFixtures) {
    const versionId = createSafeId<"entityVersion">();
    await testDb.insert(entityVersions).values({
      id: versionId,
      workspaceId: document.workspaceId,
      entityId: document.id,
    });
    await testDb
      .update(entities)
      .set({ currentVersionId: versionId })
      .where(sql`${entities.id} = ${document.id}`);
  }
  await testDb.insert(searchDocuments).values(
    documentFixtures.map((document) => ({
      entityId: document.id,
      organizationId,
      workspaceId: document.workspaceId,
      kind: "document" as const,
      title: document.title,
      searchableText: document.title.toLowerCase(),
      tsv: sql`to_tsvector('simple', ${document.title})`,
    })),
  );
});

afterAll(async () => {
  await releaseTestDb();
});

describe("search reads follow the request scope", () => {
  test("search results show an editor profile only where the caller may see it", async () => {
    const [scoped, owner] = await Promise.all([
      search(requestScope(viewer), documentQuery()),
      search(ownerHandle(), documentQuery()),
    ]);
    const hits = entityHitsById(scoped.hits);
    const ownerHits = entityHitsById(owner.hits);
    const editorOf = (entityId: string) => {
      const hit = hits.get(entityId);
      return hit === undefined
        ? undefined
        : { name: hit.lastEditedByName, image: hit.lastEditedByImage };
    };

    // No document is dropped for its editor.
    expect([...hits.keys()].toSorted()).toEqual(visibleDocumentIds);
    expect(editorOf(documentBy.self)).toEqual({
      name: displayName(viewer),
      image: imageOf(viewer),
    });
    expect(editorOf(documentBy.colleague)).toEqual({
      name: displayName(colleague),
      image: imageOf(colleague),
    });
    expect(editorOf(documentBy.departed)).toEqual({ name: null, image: null });
    expect(editorOf(documentBy.unrelated)).toEqual({ name: null, image: null });
    expect(editorOf(documentBy.nobody)).toEqual({ name: null, image: null });
    const ownerDeleted = ownerHits.get(documentBy.deletedContributor);
    expect(editorOf(documentBy.deletedContributor)).toEqual({
      name: ownerDeleted?.lastEditedByName ?? null,
      image: ownerDeleted?.lastEditedByImage ?? null,
    });
    expect(ownerDeleted?.lastEditedByName).toBe(
      displayName(deletedContributor),
    );
  });

  test("search editor facets follow profile visibility", async () => {
    const scopedDb = requestScope(viewer);
    const [result, editorFacet, ownerResult] = await Promise.all([
      search(scopedDb, documentQuery()),
      searchGlobalFacet(facetQuery("editor"), scopedDb),
      search(ownerHandle(), documentQuery()),
    ]);
    const expectedEditors = [viewer, colleague, deletedContributor].toSorted();

    expect(bucketValues(result.facets.editor)).toEqual(expectedEditors);
    expect(bucketValues(editorFacet.buckets)).toEqual(expectedEditors);
    for (const bucket of [...result.facets.editor, ...editorFacet.buckets]) {
      expect(bucket.count).toBe(1);
    }
    // A deleted contributor's bucket is the one the owner connection builds.
    const deletedBucket = (buckets: readonly FacetBucket[]) =>
      buckets.find((bucket) => bucket.value === deletedContributor);
    expect(deletedBucket(editorFacet.buckets)).toEqual(
      deletedBucket(ownerResult.facets.editor),
    );
  });

  test("editors the caller cannot see take no place in a cut editor facet", async () => {
    const { buckets } = await searchGlobalFacet(
      facetQuery("editor", { limit: 1 }),
      requestScope(viewer),
    );
    // One document each, so the first name leads.
    expect(buckets).toEqual([
      { value: colleague, label: displayName(colleague), count: 1 },
    ]);
  });

  test("the editor facet search box matches visible profiles only", async () => {
    const scopedDb = requestScope(viewer);
    const [departedMatch, colleagueMatch] = await Promise.all([
      searchGlobalFacet(facetQuery("editor", { search: "Departed" }), scopedDb),
      searchGlobalFacet(
        facetQuery("editor", { search: "Colleague" }),
        scopedDb,
      ),
    ]);

    expect(departedMatch.buckets).toEqual([]);
    expect(bucketValues(colleagueMatch.buckets)).toEqual([colleague]);
  });

  test("a member's authorized document set matches the owner connection", async () => {
    const [scoped, owner] = await Promise.all([
      search(requestScope(viewer), documentQuery()),
      search(ownerHandle(), documentQuery()),
    ]);

    expect(scoped.hits.map((hit) => hit.id).toSorted()).toEqual(
      owner.hits.map((hit) => hit.id).toSorted(),
    );
    expect(scoped.totalCount).toBe(owner.totalCount);
    expect(scoped.totalCount).toBe(visibleDocumentIds.length);
    expect(scoped.facets.type).toEqual(owner.facets.type);
    expect(scoped.facets.workspace).toEqual(owner.facets.workspace);
    expect(scoped.facets.mimeType).toEqual(owner.facets.mimeType);
  });

  test("a matter outside the caller's access stays excluded", async () => {
    const scopedDb = requestScope(viewer);
    // Even a caller-side allowlist naming the matter cannot reach it.
    const widened = [openMatter, secondMatter, closedMatter];
    const [result, workspaceFacet, preview, ftsPage] = await Promise.all([
      search(
        scopedDb,
        documentQuery({ accessibleWorkspaceIds: widened, types: [] }),
      ),
      searchGlobalFacet(
        facetQuery("workspace", {
          accessibleWorkspaceIds: widened,
          types: [],
        }),
        scopedDb,
      ),
      readSearchPreview(
        {
          query: "",
          resultId: documentBy.closedMatter,
          type: "document",
          organizationId,
          userId: viewer,
          accessibleWorkspaceIds: widened,
        },
        scopedDb,
      ).then((read) => read.unwrap()),
      createPgFtsSearchReader(scopedDb).search({
        query: "memo",
        organizationId,
        workspaceIds: widened,
        limit: 50,
      }),
    ]);

    const hitIds = result.hits.map((hit) => hit.id);
    expect(hitIds).not.toContain(`entity:${documentBy.closedMatter}`);
    expect(hitIds).not.toContain(`matter:${closedMatter}`);
    expect(hitIds).toContain(`matter:${openMatter}`);
    expect(bucketValues(workspaceFacet.buckets)).toEqual(
      [openMatter, secondMatter].toSorted(),
    );
    expect(preview).toBeNull();
    expect(ftsPage.hits.map((hit) => hit.entityId).toSorted()).toEqual(
      visibleDocumentIds,
    );
  });

  test("hits name the matter they lie in, and no matter outside the caller's access", async () => {
    const threads = [openMatter, secondMatter, closedMatter, null].map(
      (workspaceId) => ({
        id: createSafeId<"chatThread">(),
        organizationId,
        userId: viewer,
        workspaceId,
        title: "Memo chat",
      }),
    );
    await testDb.insert(chatThreads).values(threads);
    await testDb.insert(chatThreadSearchDocuments).values(
      threads.map(({ id, title }) => ({
        threadId: id,
        title,
        tsv: sql`to_tsvector('simple', ${title})`,
        previewGeneration: CHAT_SEARCH_DISPLAY_METADATA_GENERATION,
      })),
    );
    const matters = await testDb
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces);
    const nameOf = new Map(matters.map(({ id, name }) => [id, name]));
    const expected = new Map([
      ...documentFixtures
        .filter(({ workspaceId }) => workspaceId !== closedMatter)
        .map(
          ({ id, workspaceId }) =>
            [`entity:${id}`, nameOf.get(workspaceId)] as const,
        ),
      ...threads
        .filter(({ workspaceId }) => workspaceId !== closedMatter)
        .map(
          ({ id, workspaceId }) =>
            [
              `chat:${id}`,
              workspaceId === null ? null : nameOf.get(workspaceId),
            ] as const,
        ),
    ]);

    for (const query of ["", "memo"]) {
      // db-await-in-loop: the embedded database serves one connection
      const { hits } = await search(
        requestScope(viewer),
        documentQuery({
          query,
          accessibleWorkspaceIds: [openMatter, secondMatter, closedMatter],
          types: ["document", "chat"],
        }),
      );
      expect(
        new Map(
          hits.map((hit) => [
            hit.id,
            "workspaceName" in hit ? hit.workspaceName : undefined,
          ]),
        ),
      ).toEqual(expected);
    }
    await testDb.delete(chatThreads).where(
      inArray(
        chatThreads.id,
        threads.map(({ id }) => id),
      ),
    );
  });

  test("previews and passage search read the caller's documents", async () => {
    const scopedDb = requestScope(viewer);
    const [preview, content] = await Promise.all([
      readSearchPreview(
        {
          query: "",
          resultId: documentBy.departed,
          type: "document",
          organizationId,
          userId: viewer,
          accessibleWorkspaceIds: [openMatter, secondMatter],
        },
        scopedDb,
      ).then((read) => read.unwrap()),
      createPgFtsSearchReader(scopedDb).searchContent({
        query: "memo",
        organizationId,
        workspaceId: openMatter,
        limit: 50,
      }),
    ]);

    expect(preview).not.toBeNull();
    expect(content.totalCount).toBe(5);
  });

  test("an empty scope fails closed", async () => {
    const [emptyAllowlist, noMatters, emptyFacet, emptyFts] = await Promise.all(
      [
        search(
          requestScope(viewer),
          documentQuery({ accessibleWorkspaceIds: [], types: [] }),
        ),
        // An organization member without matters: the policies hide every
        // matter row even when the caller-side allowlist names one.
        search(
          requestScope(newcomer),
          documentQuery({
            userId: newcomer,
            accessibleWorkspaceIds: [openMatter],
            types: [],
          }),
        ),
        searchGlobalFacet(
          facetQuery("editor", { accessibleWorkspaceIds: [openMatter] }),
          requestScope(newcomer),
        ),
        createPgFtsSearchReader(requestScope(newcomer)).search({
          query: "memo",
          organizationId,
          workspaceIds: [openMatter],
          limit: 50,
        }),
      ],
    );

    for (const result of [emptyAllowlist, noMatters]) {
      expect(result.hits).toEqual([]);
      expect(result.facets.editor).toEqual([]);
      expect(result.facets.workspace).toEqual([]);
    }
    expect(emptyFacet.buckets).toEqual([]);
    expect(emptyFts.hits).toEqual([]);
    expect(emptyFts.totalCount).toBe(0);
  });

  test("file fields accept non-JSON string content", async () => {
    const [document] = await testDb
      .select({ versionId: entities.currentVersionId })
      .from(entities)
      .where(eq(entities.id, documentBy.self));
    const versionId = document?.versionId;
    if (!versionId) {
      panic("Expected the document's current version.");
    }

    const propertyId = createSafeId<"property">();
    const fieldId = createSafeId<"field">();
    await testDb.insert(properties).values({
      id: propertyId,
      workspaceId: openMatter,
      name: "Stored text",
      status: "fresh",
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
    });
    await testDb.insert(fields).values({
      id: fieldId,
      workspaceId: openMatter,
      propertyId,
      entityVersionId: versionId,
      content: sql`to_jsonb('not-json'::text)`,
    });
    await testDb
      .update(fields)
      .set({ content: sql`to_jsonb('still-not-json'::text)` })
      .where(eq(fields.id, fieldId));
    await testDb.delete(fields).where(eq(fields.id, fieldId));
    await testDb.delete(properties).where(eq(properties.id, propertyId));
  });
});

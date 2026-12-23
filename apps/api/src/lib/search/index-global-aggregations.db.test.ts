import { panic } from "better-result";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import fc from "fast-check";

import { ENTITY_KINDS, isEntityKind } from "@stll/api-contract";
import { MATTER_VISIBILITIES } from "@stll/api-contract/matter-visibility";
import { assertProperty, propertyConfig } from "@stll/property-testing";

import { member, organization, user } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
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
import {
  searchGlobal,
  searchGlobalAggregations,
  searchGlobalFacet,
  searchGlobalHits,
} from "@/api/lib/search/index-global";
import type { GlobalSearchQuery } from "@/api/lib/search/index-global";
import { GLOBAL_SEARCH_RESULT_TYPES } from "@/api/lib/search/types";
import type { FacetBucket, GlobalSearchHit } from "@/api/lib/search/types";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { executeRowsScopedDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: every run seeds an office and answers several searches.
setDefaultTimeout(240_000);

const PROPERTY_ID = "search counts and facets match the ranked hits";
const WORDS = ["zaloba", "smlouva", "contract"] as const;
const MIME_TYPES = ["application/pdf", "message/rfc822", "text/plain"] as const;
const DAYS = [1, 2, 3] as const;
const CREATED_AT = new Date("2026-01-01T00:00:00.000Z");
const MATTERS = 4;
const EDITORS = 4;
/** Above every generated office, so one page holds every hit. */
const ALL_HITS = 200;
/** What the search dialog offers per facet; a generated office stays below. */
const FACET_BUCKETS = 20;

const dayInstant = (day: number) => `2026-03-0${day}T12:00:00.000Z`;

const documentArb = fc.record({
  day: fc.constantFrom(...DAYS),
  editor: fc.option(fc.nat({ max: EDITORS - 1 })),
  kind: fc.constantFrom(...ENTITY_KINDS),
  matter: fc.nat({ max: MATTERS - 1 }),
  mimeTypes: fc.subarray([...MIME_TYPES]),
  words: fc.subarray([...WORDS]),
});

const officeArb = fc.record({
  documents: fc.array(documentArb, { maxLength: 24 }),
  matters: fc.array(
    fc.record({
      assigned: fc.boolean(),
      day: fc.constantFrom(...DAYS),
      visibility: fc.constantFrom(...MATTER_VISIBILITIES),
      words: fc.subarray([...WORDS]),
    }),
    { maxLength: MATTERS, minLength: MATTERS },
  ),
  role: fc.constantFrom("owner", "admin", "member", "external"),
});

const queryArb = fc.record({
  editors: fc.subarray([0, 1, 2, 3]),
  from: fc.option(fc.constantFrom(...DAYS), { nil: undefined }),
  matters: fc.subarray([0, 1, 2, 3]),
  mimeTypes: fc.subarray([...MIME_TYPES]),
  narrowEditors: fc.boolean(),
  narrowMatters: fc.boolean(),
  narrowMimeTypes: fc.boolean(),
  scopes: fc.constantFrom(undefined, ["stella:read"], ["stella:chat"]),
  text: fc.constantFrom(
    "",
    ...WORDS,
    "zaloba smlouva",
    '"zaloba smlouva"',
    "zaloba -smlouva",
    "absent",
  ),
  to: fc.option(fc.constantFrom(...DAYS), { nil: undefined }),
  types: fc.oneof(
    fc.constant([]),
    fc.subarray([...GLOBAL_SEARCH_RESULT_TYPES], { minLength: 1 }),
  ),
});

type Office =
  typeof officeArb extends fc.Arbitrary<infer Value> ? Value : never;
type Query = typeof queryArb extends fc.Arbitrary<infer Value> ? Value : never;

type SeededOffice = {
  editorIds: SafeId<"user">[];
  matterIds: SafeId<"workspace">[];
  organizationId: SafeId<"organization">;
  scopedDb: ScopedDb;
  userId: SafeId<"user">;
};

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await getTestDb();
  await testDb.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
});

afterAll(async () => {
  await releaseTestDb();
});

const at = <Item>(items: readonly Item[], index: number): Item =>
  items.at(index) ?? panic(`No generated item ${index}`);

/** One office per run; the tenant boundary keeps the runs apart. */
const seedOffice = async (office: Office): Promise<SeededOffice> => {
  const organizationId = mintAuthProviderId<"organization">();
  const editorIds = Array.from({ length: EDITORS }, () =>
    mintAuthProviderId<"user">(),
  );
  const userId = at(editorIds, 0);
  await testDb.insert(user).values(
    editorIds.map((id, index) => ({
      id,
      name: `Editor ${index}`,
      email: `${id}@test.local`,
    })),
  );
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Generated office",
    slug: `office-${organizationId}`,
    createdAt: CREATED_AT,
  });
  await recordNewOrganizationAccessState(testDb, {
    organizationId,
    now: CREATED_AT,
  });
  // The last editor never joins, so the caller cannot see that profile.
  await testDb.insert(member).values(
    editorIds.slice(0, -1).map((id, index) => ({
      id: mintAuthProviderIdValue(),
      userId: id,
      organizationId,
      role: index === 0 ? office.role : "member",
      createdAt: CREATED_AT,
    })),
  );
  const matterIds = office.matters.map(() => createSafeId<"workspace">());
  await testDb.insert(workspaces).values(
    office.matters.map((_matter, index) => ({
      id: at(matterIds, index),
      organizationId,
      name: `Matter ${index}`,
      reference: `GEN-${index}`,
      status: "active" as const,
    })),
  );
  const assignments = office.matters.flatMap(({ assigned }, index) => [
    { userId: at(editorIds, 1), workspaceId: at(matterIds, index) },
    ...(assigned ? [{ userId, workspaceId: at(matterIds, index) }] : []),
  ]);
  await testDb.insert(workspaceMembers).values(
    assignments.map((assignment) => ({
      id: createSafeId<"workspaceMember">(),
      ...assignment,
    })),
  );
  // An assigned-only matter needs its assigned members first.
  for (const [index, { visibility }] of office.matters.entries()) {
    // db-await-in-loop: the embedded database serves one connection
    await testDb
      .update(workspaces)
      .set({ visibility })
      .where(eq(workspaces.id, at(matterIds, index)));
  }
  await testDb.insert(workspaceSearchDocuments).values(
    office.matters.map(({ day, words }, index) => ({
      workspaceId: at(matterIds, index),
      organizationId,
      title: `Matter ${index}`,
      searchableText: words.join(" "),
      tsv: sql`to_tsvector('simple', ${words.join(" ")})`,
      updatedAt: new Date(dayInstant(day)),
    })),
  );
  const propertyIds = matterIds.map(() =>
    MIME_TYPES.map(() => createSafeId<"property">()),
  );
  await testDb.insert(properties).values(
    matterIds.flatMap((workspaceId, matter) =>
      at(propertyIds, matter).map((id, index) => ({
        id,
        workspaceId,
        name: `File ${index}`,
        status: "fresh" as const,
        content: { version: 1 as const, type: "file" as const },
        tool: { version: 1 as const, type: "manual-input" as const },
      })),
    ),
  );
  for (const document of office.documents) {
    const entityId = createSafeId<"entity">();
    const versionId = createSafeId<"entityVersion">();
    const workspaceId = at(matterIds, document.matter);
    // db-await-in-loop: a version and its fields need their entity first
    await testDb.insert(entities).values({
      id: entityId,
      workspaceId,
      kind: document.kind,
      name: "Generated",
      lastEditedBy:
        document.editor === null ? null : at(editorIds, document.editor),
    });
    await testDb
      .insert(entityVersions)
      .values({ id: versionId, workspaceId, entityId });
    await testDb
      .update(entities)
      .set({ currentVersionId: versionId })
      .where(eq(entities.id, entityId));
    if (document.mimeTypes.length > 0) {
      await testDb.insert(fields).values(
        document.mimeTypes.map((mimeType) => ({
          id: createSafeId<"field">(),
          workspaceId,
          entityVersionId: versionId,
          propertyId: at(
            at(propertyIds, document.matter),
            MIME_TYPES.indexOf(mimeType),
          ),
          content: sql`${JSON.stringify({ type: "file", version: 1, mimeType })}::text::jsonb`,
        })),
      );
    }
    await testDb.insert(searchDocuments).values({
      entityId,
      organizationId,
      workspaceId,
      kind: document.kind,
      title: "Generated",
      searchableText: document.words.join(" "),
      tsv: sql`to_tsvector('simple', ${document.words.join(" ")})`,
      updatedAt: new Date(dayInstant(document.day)),
    });
  }
  return {
    editorIds,
    matterIds,
    organizationId,
    scopedDb: executeRowsScopedDb(
      createMembershipScopedDb(testDb, {
        organizationId,
        serverValidatedWorkspaceIds: [],
        userId,
      }),
    ),
    userId,
  };
};

const searchQuery = (
  office: SeededOffice,
  query: Query,
): GlobalSearchQuery => ({
  query: query.text,
  organizationId: office.organizationId,
  userId: office.userId,
  // Every matter, closed ones included: the row policies decide.
  accessibleWorkspaceIds: office.matterIds,
  selectedWorkspaceIds: query.narrowMatters
    ? query.matters.map((index) => at(office.matterIds, index))
    : [],
  types: query.types,
  grantedScopes: query.scopes,
  editedByUserIds: query.narrowEditors
    ? query.editors.map((index) => at(office.editorIds, index))
    : [],
  mimeTypes: query.narrowMimeTypes ? query.mimeTypes : [],
  updatedFrom: query.from === undefined ? undefined : dayInstant(query.from),
  updatedTo: query.to === undefined ? undefined : dayInstant(query.to),
  limit: ALL_HITS,
});

const byValue = (buckets: readonly FacetBucket[]) =>
  new Map(buckets.map((bucket) => [bucket.value, bucket]));

const typeCounts = (hits: readonly GlobalSearchHit[]) => {
  const counts = new Map<string, number>();
  for (const { type } of hits) {
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return counts;
};

/**
 * Two independent readings of the same office: the hits a caller can page
 * through, and each facet's own search box, which reads one facet at a time.
 */
const expectSameAnswers = async (query: GlobalSearchQuery, db: ScopedDb) => {
  const { facets, totalCount } = await searchGlobalAggregations(query, {
    scopedDb: db,
  });
  const hits = (await searchGlobalHits(query, { scopedDb: db })).unwrap().hits;
  expect(totalCount).toBe(hits.length);

  // A text or lower-date search also offers the types it did not select, the
  // entity kinds only beside a selected entity kind.
  const offersOtherTypes =
    query.query !== "" || query.updatedFrom !== undefined;
  const selectsEntities =
    query.types.length === 0 || query.types.some(isEntityKind);
  const offered = offersOtherTypes
    ? (await searchGlobalHits({ ...query, types: [] }, { scopedDb: db }))
        .unwrap()
        .hits.filter(({ type }) => selectsEntities || !isEntityKind(type))
    : hits;
  expect(
    new Map(facets.type.map(({ count, value }) => [value, count])),
  ).toEqual(typeCounts(offered));

  for (const facet of ["workspace", "editor", "mimeType"] as const) {
    // db-await-in-loop: the embedded database serves one connection
    const { buckets } = await searchGlobalFacet(
      { ...query, facet, limit: FACET_BUCKETS, search: "" },
      db,
    );
    expect(byValue(facets[facet])).toEqual(byValue(buckets));
  }

  const full = (await searchGlobal(query, { scopedDb: db })).unwrap();
  expect(full.facets).toEqual(facets);
  expect(full.totalCount).toBe(totalCount);
};

test(PROPERTY_ID, async () => {
  await assertProperty(
    PROPERTY_ID,
    fc.asyncProperty(
      officeArb,
      fc.array(queryArb, { maxLength: 6, minLength: 6 }),
      async (office, queries) => {
        const seeded = await seedOffice(office);
        for (const query of queries) {
          // db-await-in-loop: the embedded database serves one connection
          await expectSameAnswers(searchQuery(seeded, query), seeded.scopedDb);
        }
      },
    ),
    propertyConfig({ numRuns: 30 }),
  );
});

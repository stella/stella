import { panic } from "better-result";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { ENTITY_KINDS, isEntityKind } from "@stll/api-contract";
import { MATTER_VISIBILITIES } from "@stll/api-contract/matter-visibility";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { assertProperty, propertyConfig } from "@stll/property-testing";

import { member, organization, user } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  extractedContent,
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
import { searchDocumentsAccessSql } from "@/api/lib/search/contact-workspace-access-sql";
import { mapEntityHit } from "@/api/lib/search/global-search-mappers";
import { TS_HEADLINE_CONFIG } from "@/api/lib/search/highlight";
import {
  searchGlobal,
  searchGlobalAggregations,
  searchGlobalFacet,
  searchGlobalHits,
} from "@/api/lib/search/index-global";
import type { GlobalSearchQuery } from "@/api/lib/search/index-global";
import { buildSearchTsQuery } from "@/api/lib/search/query";
import { searchTitleTierSql } from "@/api/lib/search/search-ranking";
import { typedPgArray } from "@/api/lib/search/sql";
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

const COUNTS_PROPERTY_ID = "search counts and facets match the ranked hits";
const PAGES_PROPERTY_ID =
  "search pages follow one ranking of every matching document";
const WORDS = ["zaloba", "smlouva", "contract"] as const;
const MIME_TYPES = [
  PDF_MIME_TYPE,
  "message/rfc822",
  "text/plain",
  DOCX_MIME_TYPE,
] as const;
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
  /** Which of the files the stored text came from. */
  extractedFile: fc.option(fc.nat({ max: MIME_TYPES.length - 1 })),
  kind: fc.constantFrom(...ENTITY_KINDS),
  matter: fc.nat({ max: MATTERS - 1 }),
  mimeTypes: fc.subarray([...MIME_TYPES]),
  /** Few titles and days, so many hits tie at a page's border. */
  title: fc.constantFrom("Generated", ...WORDS, "zaloba smlouva"),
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
      // Two editors share each name and stay two people in every answer.
      name: `Editor ${index % 2}`,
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
    const files = document.mimeTypes.map((mimeType) => ({
      fieldId: createSafeId<"field">(),
      mimeType,
    }));
    if (files.length > 0) {
      await testDb.insert(fields).values(
        files.map(({ fieldId, mimeType }) => ({
          id: fieldId,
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
    const extracted =
      document.extractedFile === null
        ? undefined
        : files.at(document.extractedFile);
    if (extracted !== undefined) {
      await testDb.insert(extractedContent).values({
        entityId,
        organizationId,
        workspaceId,
        sourceEntityVersionId: versionId,
        sourceFieldId: extracted.fieldId,
        ciphertext: Buffer.alloc(1),
        iv: Buffer.alloc(1),
        charCount: 1,
      });
    }
    await testDb.insert(searchDocuments).values({
      entityId,
      organizationId,
      workspaceId,
      kind: document.kind,
      title: document.title,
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

/**
 * The documents of a search read in one piece: every column of every match
 * first, then the order. The paged read must return the same rows in the same
 * order, however its pages are cut.
 */
const readWholeRanking = async (
  query: GlobalSearchQuery,
  db: ScopedDb,
): Promise<GlobalSearchHit[]> => {
  const tsQuery = buildSearchTsQuery(query.query);
  const updatedAt = sql`sd.updated_at`;
  const filters = [
    ...(query.query === "" ? [] : [sql`sd.tsv @@ ${tsQuery}`]),
    ...(query.types.length === 0
      ? []
      : [
          sql`sd.kind = ANY(${typedPgArray(query.types.filter(isEntityKind), "text")})`,
        ]),
    ...(query.editedByUserIds.length === 0
      ? []
      : [
          sql`e.last_edited_by = ANY(${typedPgArray(query.editedByUserIds, "text")})`,
        ]),
    ...(query.mimeTypes.length === 0 ? [] : [sql`opened.id IS NOT NULL`]),
    ...(query.updatedFrom === undefined
      ? []
      : [sql`${updatedAt} >= ${query.updatedFrom}`]),
    ...(query.updatedTo === undefined
      ? []
      : [sql`${updatedAt} <= ${query.updatedTo}`]),
  ];
  const openable =
    query.mimeTypes.length === 0
      ? sql`TRUE`
      : sql`f.content ->> 'mimeType' = ANY(${typedPgArray(query.mimeTypes, "text")})`;
  const rows = await db(
    async (tx) =>
      await tx.execute(
        sql`
      SELECT
        sd.entity_id AS id,
        sd.workspace_id,
        w.name AS workspace_name,
        sd.kind AS type,
        sd.title,
        e.parent_id,
        editor.name AS last_edited_by_name,
        editor.image AS last_edited_by_image,
        opened.id AS file_field_id,
        opened.property_id AS file_property_id,
        opened.mime_type,
        ${
          query.query === ""
            ? sql`NULL::text`
            : sql`ts_headline(
          'public.stella_unaccent'::regconfig,
          sd.title || ' ' || sd.searchable_text,
          ${tsQuery},
          ${TS_HEADLINE_CONFIG}
        )`
        } AS headline,
        ${searchTitleTierSql(sql`sd.title`, query.query)} AS tier,
        ${
          query.query === ""
            ? sql`extract(epoch from sd.updated_at)::float8 * 1000`
            : sql`ts_rank(sd.tsv, ${tsQuery})::float8`
        } AS score,
        sd.updated_at
      FROM search_documents sd
      JOIN workspaces w ON w.id = sd.workspace_id
      LEFT JOIN entities e ON e.id = sd.entity_id
      LEFT JOIN "user" editor ON editor.id = e.last_edited_by
      LEFT JOIN LATERAL (
        SELECT f.id, f.property_id, f.content ->> 'mimeType' AS mime_type
        FROM fields f
        LEFT JOIN extracted_content ec
          ON ec.entity_id = sd.entity_id AND ec.source_field_id = f.id
        WHERE f.entity_version_id = e.current_version_id AND ${openable}
        ORDER BY
          ec.entity_id IS NOT NULL DESC,
          f.content ->> 'mimeType' IN (${PDF_MIME_TYPE}, ${DOCX_MIME_TYPE}) DESC,
          f.id
        LIMIT 1
      ) opened ON TRUE
      WHERE ${sql.join(
        [
          sql`sd.organization_id = ${query.organizationId} ${searchDocumentsAccessSql(query)}`,
          ...filters,
        ],
        sql` AND `,
      )}
      ORDER BY tier DESC, score DESC, sd.entity_id DESC
    `,
        "objects",
      ),
  );
  return rows.map((row) => mapEntityHit(row).hit);
};

const readPages = async (query: GlobalSearchQuery, db: ScopedDb) => {
  const pages: GlobalSearchHit[] = [];
  let cursor: string | undefined;
  do {
    // db-await-in-loop: each page starts at the cursor of the one before
    const page = (
      await searchGlobalHits({ ...query, cursor }, { scopedDb: db })
    ).unwrap();
    pages.push(...page.hits);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return pages;
};

test(PAGES_PROPERTY_ID, async () => {
  await assertProperty(
    PAGES_PROPERTY_ID,
    fc.asyncProperty(
      officeArb,
      fc.array(
        fc.record({
          pageSize: fc.integer({ max: 5, min: 1 }),
          query: queryArb,
          types: fc.subarray([...ENTITY_KINDS], { minLength: 1 }),
        }),
        { maxLength: 6, minLength: 6 },
      ),
      async (office, reads) => {
        const seeded = await seedOffice(office);
        for (const { pageSize, query, types } of reads) {
          const read = searchQuery(seeded, {
            ...query,
            scopes: undefined,
            types,
          });
          // db-await-in-loop: the embedded database serves one connection
          expect(
            await readPages({ ...read, limit: pageSize }, seeded.scopedDb),
          ).toEqual(await readWholeRanking(read, seeded.scopedDb));
        }
      },
    ),
    propertyConfig({ numRuns: 30 }),
  );
});

test(COUNTS_PROPERTY_ID, async () => {
  await assertProperty(
    COUNTS_PROPERTY_ID,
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

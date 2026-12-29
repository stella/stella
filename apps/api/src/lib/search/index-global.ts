import { panic, Result } from "better-result";
import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  ENTITY_KINDS,
  GLOBAL_SEARCH_RESULT_TYPES,
  isEntityKind,
  RESOURCE_TYPE,
  resourceRef,
} from "@stll/api-contract";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  GLOBAL_SEARCH_CHAT_COVERAGE,
  GLOBAL_SEARCH_RESULT_LIMIT,
} from "@stll/api-contract/search";
import { compareCodeUnit } from "@stll/collation";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { Temporal } from "@stll/time";

import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { contacts, workspaceContacts, workspaces } from "@/api/db/schema";
import type {
  ContactAddress,
  ContactEmail,
  ContactPhone,
} from "@/api/db/schema-validators";
import { arrayOrEmpty } from "@/api/lib/array";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ArtefactProvenanceDecodeError } from "@/api/lib/chat/artefact-provenance";
import {
  lockContactsForSearchOnTx,
  withAggregateLock,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import { withOwnerOrganizationScope } from "@/api/lib/db/owner-organization-scope";
import { escapeLike } from "@/api/lib/escape-like";
import { LIMITS } from "@/api/lib/limits";
import {
  brandPersistedChatThreadId,
  brandPersistedContactId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { CHAT_SEARCH_DISPLAY_METADATA_GENERATION } from "@/api/lib/search/chat-search-generation";
import { chatThreadScopeSql } from "@/api/lib/search/chat-thread-scope-sql";
import {
  contactWorkspaceAccessSql,
  searchDocumentsAccessSql,
  workspaceSearchDocumentsAccessSql,
} from "@/api/lib/search/contact-workspace-access-sql";
import {
  mapEntityHit,
  searchRankingTier,
} from "@/api/lib/search/global-search-mappers";
import {
  escapeAndHighlight,
  TS_HEADLINE_CONFIG,
} from "@/api/lib/search/highlight";
import {
  compareScoredSearchHits,
  globalSearchCursorSql,
  paginateScoredSearchHits,
  parseGlobalSearchCursor,
} from "@/api/lib/search/pagination";
import type {
  GlobalSearchCursor,
  SearchRankingTier,
} from "@/api/lib/search/pagination";
import { buildSearchPreviewPassages } from "@/api/lib/search/preview-passages";
import { lockCurrentSearchProjectionRepair } from "@/api/lib/search/projection-repair-fence";
import type { SearchProjectionRepairFence } from "@/api/lib/search/projection-repair-fence";
import {
  buildSearchCandidateTsQuery,
  buildSearchTsQuery,
} from "@/api/lib/search/query";
import { globalSearchIdentity } from "@/api/lib/search/resource-search";
import { permittedSearchResultTypes } from "@/api/lib/search/result-type-scopes";
import { searchTitleTierSql } from "@/api/lib/search/search-ranking";
import { typedPgArray } from "@/api/lib/search/sql";
import type {
  ChatGlobalSearchHit,
  ContactGlobalSearchHit,
  FacetBucket,
  GlobalSearchAggregationsResult,
  GlobalSearchHit,
  GlobalSearchHitsResult,
  GlobalSearchResult,
  GlobalSearchResultType,
  MatterGlobalSearchHit,
} from "@/api/lib/search/types";
import {
  projectChatSearchCandidates,
  readChatCandidateBatches,
} from "@/api/lib/search/withdrawn-chat-candidates";
import type {
  ChatCandidateRead,
  ChatSearchCandidateRow,
} from "@/api/lib/search/withdrawn-chat-candidates";

const REINDEX_BATCH_SIZE = 100;
const GLOBAL_SEARCH_FACET_LIMIT = 20;
const MATTER_RELEVANCE_BOOST = 0.15;
type RawRow = Record<string, unknown>;
type CountRow = { total?: unknown };

type ScoredGlobalSearchHit = {
  hit: GlobalSearchHit;
  tier: SearchRankingTier;
  score: number;
};

type SearchReadTransaction = Pick<Transaction, "execute">;

type SearchGlobalReaders = {
  /** The request's scoped handle; every tenant read runs under its policies. */
  scopedDb: ScopedDb;
};

export type GlobalSearchQuery = {
  query: string;
  organizationId: SafeId<"organization">;
  /** The calling user. Chat threads are private per user, so the chat
   *  source filters on this; the workspace-shared sources ignore it. */
  userId: SafeId<"user">;
  /** All workspaces the caller is allowed to see. */
  accessibleWorkspaceIds: readonly SafeId<"workspace">[];
  /** User-selected subset to filter by; empty means no extra filter. */
  selectedWorkspaceIds: readonly SafeId<"workspace">[];
  types: readonly GlobalSearchResultType[];
  /**
   * The caller's access-token scopes, or `undefined` for a browser session.
   * A result type the scopes do not reach is neither searched nor counted,
   * whatever `types` asks for (`permittedSearchResultTypes`).
   */
  grantedScopes: readonly string[] | undefined;
  editedByUserIds: readonly string[];
  mimeTypes: readonly string[];
  updatedFrom?: string | undefined;
  updatedTo?: string | undefined;
  cursor?: string | undefined;
  limit: number;
};

const compact = (parts: readonly (string | null | undefined)[]): string =>
  parts
    .flatMap((part) => {
      const trimmed = part?.trim();
      return trimmed ? [trimmed] : [];
    })
    .join(" ");

const emailsToText = (emails: readonly ContactEmail[] | null | undefined) =>
  compact(
    emails === null || emails === undefined
      ? []
      : emails.flatMap((email) => [email.address, email.label]),
  );

const phonesToText = (phones: readonly ContactPhone[] | null | undefined) =>
  compact(
    phones === null || phones === undefined
      ? []
      : phones.flatMap((phone) => [phone.number, phone.label]),
  );

const addressesToText = (
  addresses: readonly ContactAddress[] | null | undefined,
) =>
  compact(
    addresses === null || addresses === undefined
      ? []
      : addresses.flatMap((address) => [
          address.line1,
          address.line2,
          address.city,
          address.state,
          address.postalCode,
          address.country,
          address.label,
        ]),
  );

const tagsToText = (tags: readonly string[] | null | undefined) =>
  compact(arrayOrEmpty(tags));

const toIso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value);

const latestDate = (
  values: readonly (Date | null | undefined)[],
): Date | null => {
  let latest: Date | null = null;
  for (const value of values) {
    if (!value) {
      continue;
    }
    if (!latest || value.getTime() > latest.getTime()) {
      latest = value;
    }
  }
  return latest;
};

const toNullableString = (value: unknown): string | null => {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  return JSON.stringify(value);
};

const toHeadline = (value: unknown): string | null => {
  const text = toNullableString(value);
  // `ts_headline` is configured with non-HTML markers; escape user text first,
  // then swap only those sentinel markers for <mark> tags.
  return text === null ? null : escapeAndHighlight(text);
};

/**
 * The result types one search reads. `searched` is what the caller asked for
 * (every type when it asked for none), kept to the types it is `permitted`;
 * `narrowed` says whether that falls short of every type.
 */
type ResultTypeSelection = {
  readonly searched: ReadonlySet<GlobalSearchResultType>;
  readonly permitted: ReadonlySet<GlobalSearchResultType>;
  readonly narrowed: boolean;
};

const selectedTypes = (
  types: readonly GlobalSearchResultType[],
  permittedTypes: readonly GlobalSearchResultType[],
): ResultTypeSelection => {
  const permitted = new Set(permittedTypes);
  const requested: readonly GlobalSearchResultType[] =
    types.length === 0 ? GLOBAL_SEARCH_RESULT_TYPES : types;
  return {
    searched: new Set(requested.filter((type) => permitted.has(type))),
    permitted,
    narrowed:
      types.length > 0 || permitted.size < GLOBAL_SEARCH_RESULT_TYPES.length,
  };
};

const shouldSearchType = (
  selected: ResultTypeSelection,
  type: GlobalSearchResultType,
) => selected.searched.has(type);

const NATIVE_PREVIEW_MIME_TYPES = [PDF_MIME_TYPE, DOCX_MIME_TYPE] as const;

const hasSelectedEntityType = (selected: ResultTypeSelection) =>
  [...selected.searched].some(isEntityKind);

/** The current version's file fields; `field_content.content` is one file. */
const currentFileFields = sql`
      FROM fields f
      CROSS JOIN LATERAL (
        SELECT CASE jsonb_typeof(f.content)
          WHEN 'object' THEN f.content
          WHEN 'string' THEN (f.content #>> '{}')::jsonb
          ELSE NULL::jsonb
        END AS content
      ) field_content
      WHERE f.workspace_id = sd.workspace_id
        AND f.entity_version_id = e.current_version_id
        AND field_content.content ->> 'type' = 'file'
        AND nullif(field_content.content ->> 'mimeType', '') IS NOT NULL
`;

/** Every file type a document holds, without choosing the file it opens. */
const fileMimeTypesJoin = sql`
  CROSS JOIN LATERAL (
    SELECT coalesce(
      array_agg(DISTINCT field_content.content ->> 'mimeType'),
      ARRAY[]::text[]
    ) AS mime_types
    ${currentFileFields}
  ) document_files
`;

/**
 * Whether a document holds a file of the given types, as `file_field` like
 * the join below. `LIMIT` keeps it a lookup per ranked row: as a plain
 * `EXISTS` the planner reads the files of every document up front.
 */
const heldMimeTypeJoin = (mimeTypes: readonly string[]) => sql`
  LEFT JOIN LATERAL (
    SELECT f.id AS field_id
    ${currentFileFields}
      AND field_content.content ->> 'mimeType' = ANY(${typedPgArray(mimeTypes, "text")})
    LIMIT 1
  ) file_field ON true
`;

const fileFieldJoin = (mimeTypes: readonly string[]) => {
  const mimeFilter =
    mimeTypes.length > 0
      ? sql`AND files.mime_type = ANY(${typedPgArray(mimeTypes, "text")})`
      : sql``;

  return sql`
  LEFT JOIN LATERAL (
    WITH files AS (
      SELECT
        f.id AS field_id,
        f.property_id,
        field_content.content ->> 'mimeType' AS mime_type,
        EXISTS (
          SELECT 1
          FROM extracted_content ec
          WHERE ec.entity_id = sd.entity_id
            AND ec.organization_id = sd.organization_id
            AND ec.workspace_id = sd.workspace_id
            AND ec.source_entity_version_id = e.current_version_id
            AND ec.source_field_id = f.id
        ) AS is_extracted_source
      ${currentFileFields}
    )
    SELECT
      files.field_id,
      files.property_id,
      files.mime_type
    FROM files
    WHERE TRUE
      ${mimeFilter}
    ORDER BY
      files.is_extracted_source DESC,
      (files.mime_type = ANY(${typedPgArray(NATIVE_PREVIEW_MIME_TYPES, "text")})) DESC,
      files.field_id ASC
    LIMIT 1
  ) file_field ON true
`;
};

const headlineRegconfig = sql`
  'public.stella_unaccent'::regconfig
`;

const mapMatterHit = (row: RawRow): ScoredGlobalSearchHit => {
  const workspaceId = String(row["id"]);
  const resource = resourceRef({
    type: RESOURCE_TYPE.WORKSPACE,
    id: brandPersistedWorkspaceId(workspaceId),
  });
  const hit: MatterGlobalSearchHit = {
    ...globalSearchIdentity(resource),
    id: `matter:${workspaceId}`,
    type: "matter",
    workspaceId,
    workspaceName: String(row["title"]),
    title: String(row["title"]),
    headline: toHeadline(row["headline"]),
    updatedAt: toIso(row["updated_at"]),
    color: toNullableString(row["color"]),
  };

  return {
    hit,
    tier: searchRankingTier(row["tier"]),
    score: Number(row["score"]),
  };
};

const mapContactHit = (row: RawRow): ScoredGlobalSearchHit => {
  const contactId = String(row["id"]);
  const contactType = String(row["contact_type"]);
  const resource = resourceRef({
    type: RESOURCE_TYPE.CONTACT,
    id: brandPersistedContactId(contactId),
  });
  const hit: ContactGlobalSearchHit = {
    ...globalSearchIdentity(resource),
    id: `contact:${contactId}`,
    type: "contact",
    contactId,
    contactType: contactType === "organization" ? "organization" : "person",
    title: String(row["title"]),
    headline: toHeadline(row["headline"]),
    updatedAt: toIso(row["updated_at"]),
  };

  return {
    hit,
    tier: searchRankingTier(row["tier"]),
    score: Number(row["score"]),
  };
};

const mapChatHit = (row: RawRow): ScoredGlobalSearchHit => {
  const threadId = String(row["id"]);
  const resource = resourceRef({
    type: RESOURCE_TYPE.CHAT_THREAD,
    id: brandPersistedChatThreadId(threadId),
  });
  const hit: ChatGlobalSearchHit = {
    ...globalSearchIdentity(resource),
    id: `chat:${threadId}`,
    type: "chat",
    threadId,
    workspaceId: toNullableString(row["workspace_id"]),
    workspaceName: toNullableString(row["workspace_name"]),
    title: String(row["title"]),
    headline: toHeadline(row["headline"]),
    updatedAt: toIso(row["updated_at"]),
  };

  return {
    hit,
    tier: searchRankingTier(row["tier"]),
    score: Number(row["score"]),
  };
};

const facetBuckets = (
  map: Map<string, { label?: string | undefined; count: number }>,
): FacetBucket[] =>
  [...map.entries()]
    .map(([value, data]) => {
      const bucket: FacetBucket = { value, count: data.count };
      if (data.label !== undefined) {
        bucket.label = data.label;
      }
      return bucket;
    })
    // facet value is a raw filter key (id/enum), a count tiebreak, not display text
    .toSorted((a, b) => b.count - a.count || compareCodeUnit(a.value, b.value));

const totalFrom = (rows: CountRow[]): number => Number(rows.at(0)?.total ?? 0);

const readChatLeg = async (
  condition: boolean,
  read: () => Promise<ChatCandidateRead>,
): Promise<ChatCandidateRead> =>
  condition
    ? await read()
    : { rows: [], coverage: GLOBAL_SEARCH_CHAT_COVERAGE.COMPLETE };

const rowsWhen = async <Row extends RawRow>(
  condition: boolean,
  query: () => Promise<Row[]>,
) => {
  if (!condition) {
    return [];
  }
  return await query();
};

const countWhen = async (
  condition: boolean,
  query: () => Promise<CountRow[]>,
): Promise<CountRow[]> => {
  if (!condition) {
    return [{ total: 0 }];
  }
  return await query();
};

const sqlWhen = (condition: boolean, fragment: () => SQL): SQL =>
  condition ? fragment() : sql``;

const emptyWorkspaceFacetQuery = sql`
  SELECT NULL::uuid AS value, NULL::text AS label WHERE false
`;

const toStringFacetMap = (
  rows: RawRow[],
): Map<string, { label: string; count: number }> => {
  const map = new Map<string, { label: string; count: number }>();
  for (const row of rows) {
    const value = row["value"];
    const label = row["label"];
    if (typeof value !== "string" || typeof label !== "string") {
      continue;
    }
    map.set(value, { label, count: Number(row["count"]) });
  }
  return map;
};

const toMimeTypeFacetMap = (
  rows: RawRow[],
): Map<string, { label: string; count: number }> => {
  const map = new Map<string, { label: string; count: number }>();
  for (const row of rows) {
    const value = row["value"];
    if (typeof value !== "string") {
      continue;
    }
    map.set(value, { label: value, count: Number(row["count"]) });
  }
  return map;
};

type TypedTsQuery = { match: SQL; candidate: SQL | null };

/**
 * The typed text as PostgreSQL parses it, worked out once and handed on as a
 * value. Written into a search it would be parsed again for every row.
 */
const readTypedTsQuery = async (
  database: SearchReadTransaction,
  query: string,
): Promise<TypedTsQuery | null> => {
  if (query.trim().length === 0) {
    return null;
  }
  const candidate = buildSearchCandidateTsQuery(query);
  const row = (
    await database.execute<{ match: string; candidate: string | null }>(
      sql`SELECT (${buildSearchTsQuery(query)})::text AS match, (${candidate ?? sql`NULL`})::text AS candidate`,
      "objects",
    )
  ).at(0);
  if (row === undefined) {
    return panic("The typed text gave no search query");
  }
  return {
    match: sql`${row.match}::tsquery`,
    candidate: row.candidate === null ? null : sql`${row.candidate}::tsquery`,
  };
};

type FilterFragmentInput = {
  query: string;
  typedTsQuery: TypedTsQuery | null;
  types: readonly GlobalSearchResultType[];
  permittedTypes: readonly GlobalSearchResultType[];
  editedByUserIds: readonly string[];
  mimeTypes: readonly string[];
  updatedFrom?: string | undefined;
  updatedTo?: string | undefined;
};

/**
 * Build the SQL fragments shared by all global-search code paths
 * (the main hit/count/facet queries and per-facet bucket lookup).
 *
 * Each call site picks the fragments it needs and embeds them in
 * its own outer query — the helper itself runs no SQL.
 */
const buildSearchFilterFragments = ({
  query,
  typedTsQuery,
  types,
  permittedTypes,
  editedByUserIds,
  mimeTypes,
  updatedFrom,
  updatedTo,
}: FilterFragmentInput) => {
  const selected = selectedTypes(types, permittedTypes);
  const hasEditorFilter = editedByUserIds.length > 0;
  const hasMimeTypeFilter = mimeTypes.length > 0;
  const hasSearchQuery = query.trim().length > 0;
  const restrictToEntities = hasEditorFilter || hasMimeTypeFilter;
  const tsQuery = typedTsQuery?.match ?? sql`''::tsquery`;
  const normalizedUpdatedFrom =
    updatedFrom === undefined
      ? undefined
      : Temporal.Instant.from(updatedFrom).toString({
          fractionalSecondDigits: 3,
        });
  const normalizedUpdatedTo =
    updatedTo === undefined
      ? undefined
      : Temporal.Instant.from(updatedTo).toString({
          fractionalSecondDigits: 3,
        });

  const entityTypes = [...selected.searched].filter(isEntityKind);
  const permittedEntityTypes = [...selected.permitted].filter(isEntityKind);
  const entityEditorFilter = sqlWhen(
    hasEditorFilter,
    () =>
      sql`AND e.last_edited_by = ANY(${typedPgArray(editedByUserIds, "text")})`,
  );
  const entityMimeFilter = sqlWhen(
    hasMimeTypeFilter,
    () => sql`AND file_field.field_id IS NOT NULL`,
  );
  const updatedRangeFilter = (column: SQL): SQL => {
    const fragments: SQL[] = [];
    if (normalizedUpdatedFrom !== undefined) {
      fragments.push(sql`AND ${column} >= ${normalizedUpdatedFrom}`);
    }
    if (normalizedUpdatedTo !== undefined) {
      fragments.push(sql`AND ${column} <= ${normalizedUpdatedTo}`);
    }
    return fragments.length > 0 ? sql.join(fragments, sql` `) : sql``;
  };
  const entityUpdatedFilter = updatedRangeFilter(sql`sd.updated_at`);
  const matterUpdatedFilter = updatedRangeFilter(sql`wsd.updated_at`);
  const contactUpdatedFilter = updatedRangeFilter(sql`csd.updated_at`);
  const chatUpdatedFilter = updatedRangeFilter(sql`t.updated_at`);
  const entityTextSearchFilter = sqlWhen(
    hasSearchQuery,
    () => sql`AND sd.tsv @@ ${tsQuery}`,
  );
  const matterTextSearchFilter = sqlWhen(
    hasSearchQuery,
    () => sql`AND wsd.tsv @@ ${tsQuery}`,
  );
  const contactTextSearchFilter = sqlWhen(
    hasSearchQuery,
    () => sql`AND csd.tsv @@ ${tsQuery}`,
  );
  const chatCandidateTsQuery = typedTsQuery?.candidate ?? null;
  const chatTextSearchFilter =
    hasSearchQuery && chatCandidateTsQuery !== null
      ? sql`AND cst.tsv @@ ${chatCandidateTsQuery}`
      : sql``;
  // The truncation belongs here, not at the call sites: `ts_headline` cost
  // grows with the document it is handed, and a per-branch `left(...)` is a
  // bound each new branch has to remember. Snippets come from the head of the
  // text either way.
  const searchHeadline = (document: SQL): SQL =>
    hasSearchQuery
      ? sql`ts_headline(
          ${headlineRegconfig},
          left(${document}, ${LIMITS.searchHeadlineDocumentMaxChars}),
          ${tsQuery},
          ${TS_HEADLINE_CONFIG}
        ) AS headline`
      : sql`NULL::text AS headline`;
  const searchScoreValue = ({
    tsv,
    updatedAt,
    relevanceBoost,
  }: {
    tsv: SQL;
    updatedAt: SQL;
    relevanceBoost?: number | undefined;
  }): SQL => {
    if (!hasSearchQuery) {
      return sql`extract(epoch from ${updatedAt})::float8 * 1000`;
    }
    if (relevanceBoost === undefined) {
      return sql`ts_rank(${tsv}, ${tsQuery})::float8`;
    }
    return sql`ts_rank(${tsv}, ${tsQuery})::float8 + ${relevanceBoost}::float8`;
  };
  const searchScore = (options: {
    tsv: SQL;
    updatedAt: SQL;
    relevanceBoost?: number | undefined;
  }): SQL => sql`${searchScoreValue(options)} AS score`;
  const searchTierValue = (title: SQL): SQL => searchTitleTierSql(title, query);
  const searchTier = (title: SQL): SQL =>
    sql`${searchTierValue(title)} AS tier`;
  const searchOrderBy = ({
    id,
    updatedAt,
  }: {
    id: SQL;
    updatedAt: SQL;
  }): SQL =>
    hasSearchQuery
      ? sql`tier DESC, score DESC, ${id} DESC`
      : sql`${updatedAt} DESC, ${id} DESC`;
  const entityTypeFilter = sqlWhen(
    selected.narrowed,
    () => sql`AND sd.kind = ANY(${typedPgArray(entityTypes, "text")})`,
  );
  // The type facet counts every kind the caller may see, so a text search can
  // offer the kinds it did not select; a kind outside the grant is never counted.
  const permittedEntityTypeFilter = sqlWhen(
    permittedEntityTypes.length < ENTITY_KINDS.length,
    () => sql`AND sd.kind = ANY(${typedPgArray(permittedEntityTypes, "text")})`,
  );
  const entityTypeFacetFilter =
    selected.narrowed && !hasSearchQuery && normalizedUpdatedFrom === undefined
      ? entityTypeFilter
      : permittedEntityTypeFilter;

  return {
    selected,
    hasEditorFilter,
    hasMimeTypeFilter,
    restrictToEntities,
    entityEditorFilter,
    entityMimeFilter,
    entityUpdatedFilter,
    matterUpdatedFilter,
    contactUpdatedFilter,
    chatUpdatedFilter,
    entityTextSearchFilter,
    matterTextSearchFilter,
    contactTextSearchFilter,
    chatTextSearchFilter,
    searchHeadline,
    searchScore,
    searchScoreValue,
    searchTier,
    searchTierValue,
    searchOrderBy,
    hasSearchQuery,
    entityTypeFilter,
    entityTypeFacetFilter,
  };
};

const AGGREGATION = {
  editor: "editor",
  mimeType: "mimeType",
  total: "total",
  type: "type",
  workspace: "workspace",
} as const;

type Aggregation = (typeof AGGREGATION)[keyof typeof AGGREGATION];

type AggregationRow = {
  aggregate: Aggregation;
  value: string | null;
  label: string | null;
  count: number;
};

type AggregationsSqlOptions = {
  entities: {
    /**
     * `FROM … WHERE …` of the readable documents some aggregate counts: it
     * applies no filter a facet leaves out, the matter selection included.
     */
    candidates: SQL;
    editorFilter: SQL;
    mimeFilter: SQL;
    typeFilter: SQL;
    /** Narrows to the selected matters; the workspace facet leaves it out. */
    workspaceFilter: SQL;
  } | null;
  /** `FROM … WHERE …` of the matters the workspace facet also counts. */
  matters: SQL | null;
};

/**
 * The entity total and every facet from one read of the matching documents.
 * Matching decompresses each readable document's word vector, so it runs once
 * into `matched`, counted per combination of the columns a facet groups or
 * filters by. Each facet then applies the filters it does not leave out.
 * `matched` keeps the `sd` alias, so the filters of the ranked read apply to it
 * unchanged.
 */
const aggregationsSql = ({
  entities,
  matters,
}: AggregationsSqlOptions): SQL => {
  const workspaceSources = [
    ...(entities === null
      ? []
      : [
          sql`
            SELECT sd.workspace_id AS value, w.name AS label, sd.documents
            FROM matched sd
            JOIN workspaces w ON w.id = sd.workspace_id
            WHERE TRUE
              ${entities.typeFilter}
              ${entities.editorFilter}
              ${entities.mimeFilter}
          `,
        ]),
    ...(matters === null
      ? []
      : [
          sql`SELECT wsd.workspace_id AS value, wsd.title AS label, 1 AS documents ${matters}`,
        ]),
  ];
  const workspaceFacet = sql`(
    SELECT ${AGGREGATION.workspace}::text AS aggregate, value::text AS value, label, sum(documents)::int AS count
    FROM (${sql.join(workspaceSources, sql` UNION ALL `)}) hits
    GROUP BY hits.value, label
    ORDER BY count DESC, hits.value ASC
    LIMIT ${GLOBAL_SEARCH_FACET_LIMIT}
  )`;
  const ordered = sql`ORDER BY aggregate, count DESC, value`;
  if (entities === null) {
    return sql`SELECT * FROM ${workspaceFacet} facet ${ordered}`;
  }
  const { candidates, editorFilter, mimeFilter, typeFilter, workspaceFilter } =
    entities;
  return sql`
    WITH matched AS MATERIALIZED (
      SELECT
        sd.kind,
        sd.workspace_id,
        e.last_edited_by,
        document_files.mime_types,
        count(*)::int AS documents
      ${candidates}
      GROUP BY sd.kind, sd.workspace_id, e.last_edited_by, document_files.mime_types
    )
    SELECT ${AGGREGATION.total}::text AS aggregate, NULL::text AS value, NULL::text AS label, coalesce(sum(sd.documents), 0)::int AS count
    FROM matched sd
    WHERE TRUE
      ${typeFilter}
      ${editorFilter}
      ${mimeFilter}
      ${workspaceFilter}
    UNION ALL
    SELECT ${AGGREGATION.type}::text, sd.kind::text, NULL::text, sum(sd.documents)::int
    FROM matched sd
    WHERE TRUE
      ${editorFilter}
      ${mimeFilter}
      ${workspaceFilter}
    GROUP BY sd.kind
    UNION ALL
    ${workspaceFacet}
    UNION ALL (
      -- The editor facet leaves out its own filter, so picking one editor still
      -- offers the others. The inner join leaves out documents whose editor
      -- profile the caller cannot see.
      SELECT ${AGGREGATION.editor}::text, editor.id::text, editor.name, sum(sd.documents)::int AS count
      FROM matched sd
      JOIN "user" editor ON editor.id = sd.last_edited_by
      WHERE TRUE
        ${typeFilter}
        ${mimeFilter}
        ${workspaceFilter}
      GROUP BY editor.id, editor.name
      ORDER BY count DESC, editor.name ASC, editor.id ASC
      LIMIT ${GLOBAL_SEARCH_FACET_LIMIT}
    )
    UNION ALL (
      -- The file type facet leaves out its own filter for the same reason.
      SELECT ${AGGREGATION.mimeType}::text, mime_type.value, mime_type.value, sum(sd.documents)::int AS count
      FROM matched sd
      CROSS JOIN LATERAL unnest(sd.mime_types) AS mime_type(value)
      WHERE TRUE
        ${typeFilter}
        ${editorFilter}
        ${workspaceFilter}
      GROUP BY mime_type.value
      ORDER BY count DESC, mime_type.value ASC
      LIMIT ${GLOBAL_SEARCH_FACET_LIMIT}
    )
    ${ordered}
  `;
};

type GlobalSearchMode = "full" | "hits" | "aggregations";

export type GlobalSearchAggregationsQuery = Omit<
  GlobalSearchQuery,
  "cursor" | "limit"
>;

const readGlobalSearch = async (
  {
    query,
    organizationId,
    userId,
    accessibleWorkspaceIds,
    selectedWorkspaceIds,
    types,
    grantedScopes,
    editedByUserIds,
    mimeTypes,
    updatedFrom,
    updatedTo,
    cursor,
    limit,
  }: GlobalSearchQuery,
  database: SearchReadTransaction,
  mode: GlobalSearchMode = "full",
): Promise<Result<GlobalSearchResult, ArtefactProvenanceDecodeError>> => {
  const parsedCursor = parseGlobalSearchCursor(cursor);
  const pagination = (() => {
    switch (parsedCursor.type) {
      case "initial":
        return {
          isFirstPage: true,
          searchCursor: null,
          seen: 0,
        };
      case "keyset":
        return {
          isFirstPage: false,
          searchCursor: parsedCursor.cursor,
          seen: parsedCursor.cursor.seen,
        };
      case "invalid":
        return panic("searchGlobal received an invalid cursor");
      default: {
        parsedCursor satisfies never;
        return panic(`Unhandled parsed cursor: ${String(parsedCursor)}`);
      }
    }
  })();
  const { isFirstPage, searchCursor, seen } = pagination;
  const includeHits = mode !== "aggregations";
  const includeAggregations =
    mode === "aggregations" || (mode === "full" && isFirstPage);
  const pageLimit = Math.min(limit, GLOBAL_SEARCH_RESULT_LIMIT - seen);
  const fetchLimit = pageLimit + 1;
  const typedTsQuery = await readTypedTsQuery(database, query);
  // Counts and facets are computed only on the first page: later pages reuse
  // the values the client already has.
  const {
    selected,
    restrictToEntities,
    entityEditorFilter,
    entityMimeFilter,
    entityUpdatedFilter,
    matterUpdatedFilter,
    contactUpdatedFilter,
    chatUpdatedFilter,
    entityTextSearchFilter,
    matterTextSearchFilter,
    contactTextSearchFilter,
    chatTextSearchFilter,
    searchHeadline,
    searchScore,
    searchScoreValue,
    searchTier,
    searchTierValue,
    searchOrderBy,
    hasSearchQuery,
    entityTypeFilter,
    entityTypeFacetFilter,
  } = buildSearchFilterFragments({
    query,
    typedTsQuery,
    types,
    permittedTypes: permittedSearchResultTypes(grantedScopes),
    editedByUserIds,
    mimeTypes,
    updatedFrom,
    updatedTo,
  });
  const entityWorkspaceFilter = searchDocumentsAccessSql({
    accessibleWorkspaceIds,
    selectedWorkspaceIds,
  });
  const entityWorkspaceFacetFilter = searchDocumentsAccessSql({
    accessibleWorkspaceIds,
    selectedWorkspaceIds: [],
  });
  const selectedFileFieldJoin = fileFieldJoin(mimeTypes);
  const matterWorkspaceFilter = workspaceSearchDocumentsAccessSql({
    accessibleWorkspaceIds,
    selectedWorkspaceIds,
  });
  const matterWorkspaceFacetFilter = workspaceSearchDocumentsAccessSql({
    accessibleWorkspaceIds,
    selectedWorkspaceIds: [],
  });
  const contactWorkspaceFilter = contactWorkspaceAccessSql({
    organizationId,
    accessibleWorkspaceIds,
    selectedWorkspaceIds,
  });

  // The page is ranked first; the matter's name, the editor, the file it opens
  // and the headline are read for its rows only. The subquery and the lateral
  // `LIMIT`s keep those reads a lookup per row: a plain join lets the planner
  // scan every matter or entity instead.
  // Without a text, a selection of matters joins their names while ranking: the
  // joined rows keep the read on the matters' own documents, where the planner
  // would otherwise walk the whole office by date until the page is full. A text
  // is ranked by its matches, so no order by date can tempt the planner there.
  const joinsSelectedMatters =
    selectedWorkspaceIds.length > 0 && !hasSearchQuery;
  const rankedDocuments = sql`
    SELECT
      sd.entity_id,
      sd.organization_id,
      sd.workspace_id,
      ${sqlWhen(joinsSelectedMatters, () => sql`w.name AS workspace_name,`)}
      sd.kind,
      sd.title,
      sd.searchable_text,
      sd.updated_at,
      ${searchTier(sql`sd.title`)},
      ${searchScore({ tsv: sql`sd.tsv`, updatedAt: sql`sd.updated_at` })}
    FROM search_documents sd
    ${sqlWhen(joinsSelectedMatters, () => sql`JOIN workspaces w ON w.id = sd.workspace_id`)}
    ${sqlWhen(
      restrictToEntities,
      () => sql`
    LEFT JOIN entities e
      ON e.id = sd.entity_id
      AND e.workspace_id = sd.workspace_id
    `,
    )}
    ${sqlWhen(mimeTypes.length > 0, () => heldMimeTypeJoin(mimeTypes))}
    WHERE sd.organization_id = ${organizationId}
      ${entityTypeFilter}
      ${entityEditorFilter}
      ${entityMimeFilter}
      ${entityUpdatedFilter}
      ${entityTextSearchFilter}
      ${globalSearchCursorSql({
        cursor: searchCursor,
        tier: searchTierValue(sql`sd.title`),
        score: searchScoreValue({
          tsv: sql`sd.tsv`,
          updatedAt: sql`sd.updated_at`,
        }),
        id: sql`'entity:' || sd.entity_id::text`,
      })}
      ${entityWorkspaceFilter}
    ORDER BY ${searchOrderBy({ id: sql`sd.entity_id`, updatedAt: sql`sd.updated_at` })}
    LIMIT ${fetchLimit}
  `;
  const entityPromise = rowsWhen(
    includeHits && hasSelectedEntityType(selected),
    () =>
      database.execute(
        sql`
      SELECT
        sd.entity_id AS id,
        sd.workspace_id,
        ${
          joinsSelectedMatters
            ? sql`sd.workspace_name`
            : sql`(SELECT w.name FROM workspaces w WHERE w.id = sd.workspace_id)
          AS workspace_name`
        },
        sd.kind AS type,
        sd.title,
        e.parent_id,
        e.last_edited_by_name,
        e.last_edited_by_image,
        file_field.field_id AS file_field_id,
        file_field.property_id AS file_property_id,
        file_field.mime_type,
        ${searchHeadline(sql`sd.title || ' ' || sd.searchable_text`)},
        sd.tier,
        sd.score,
        sd.updated_at
      FROM (
        ${rankedDocuments}
      ) sd
      LEFT JOIN LATERAL (
        SELECT
          document_entity.current_version_id,
          document_entity.parent_id,
          editor.name AS last_edited_by_name,
          editor.image AS last_edited_by_image
        FROM entities document_entity
        LEFT JOIN "user" editor ON editor.id = document_entity.last_edited_by
        WHERE document_entity.id = sd.entity_id
          AND document_entity.workspace_id = sd.workspace_id
        LIMIT 1
      ) e ON true
      ${selectedFileFieldJoin}
      ORDER BY ${searchOrderBy({ id: sql`sd.entity_id`, updatedAt: sql`sd.updated_at` })}
    `,
        "objects",
      ),
  );

  const matterPromise = rowsWhen(
    includeHits && !restrictToEntities && shouldSearchType(selected, "matter"),
    () =>
      database.execute(
        sql`
      SELECT
        wsd.workspace_id AS id,
        wsd.title,
        w.color,
        ${searchHeadline(sql`wsd.title || ' ' || wsd.searchable_text`)},
        ${searchTier(sql`wsd.title`)},
        ${searchScore({
          tsv: sql`wsd.tsv`,
          updatedAt: sql`wsd.updated_at`,
          relevanceBoost: MATTER_RELEVANCE_BOOST,
        })},
        wsd.updated_at
      FROM workspace_search_documents wsd
      JOIN workspaces w ON w.id = wsd.workspace_id
      WHERE wsd.organization_id = ${organizationId}
        ${matterUpdatedFilter}
        ${matterTextSearchFilter}
        ${matterWorkspaceFilter}
        ${globalSearchCursorSql({
          cursor: searchCursor,
          tier: searchTierValue(sql`wsd.title`),
          score: searchScoreValue({
            tsv: sql`wsd.tsv`,
            updatedAt: sql`wsd.updated_at`,
            relevanceBoost: MATTER_RELEVANCE_BOOST,
          }),
          id: sql`'matter:' || wsd.workspace_id::text`,
        })}
      ORDER BY ${searchOrderBy({ id: sql`wsd.workspace_id`, updatedAt: sql`wsd.updated_at` })}
      LIMIT ${fetchLimit}
    `,
        "objects",
      ),
  );

  const contactPromise = rowsWhen(
    includeHits &&
      !restrictToEntities &&
      accessibleWorkspaceIds.length > 0 &&
      shouldSearchType(selected, "contact"),
    () =>
      database.execute(
        sql`
      SELECT
        csd.contact_id AS id,
        csd.contact_type,
        csd.title,
        ${searchHeadline(sql`csd.title || ' ' || csd.searchable_text`)},
        ${searchTier(sql`csd.title`)},
        ${searchScore({ tsv: sql`csd.tsv`, updatedAt: sql`csd.updated_at` })},
        csd.updated_at
      FROM contact_search_documents csd
      WHERE csd.organization_id = ${organizationId}
        ${contactUpdatedFilter}
        ${contactTextSearchFilter}
        ${contactWorkspaceFilter}
        ${globalSearchCursorSql({
          cursor: searchCursor,
          tier: searchTierValue(sql`csd.title`),
          score: searchScoreValue({
            tsv: sql`csd.tsv`,
            updatedAt: sql`csd.updated_at`,
          }),
          id: sql`'contact:' || csd.contact_id::text`,
        })}
      ORDER BY ${searchOrderBy({ id: sql`csd.contact_id`, updatedAt: sql`csd.updated_at` })}
      LIMIT ${fetchLimit}
    `,
        "objects",
      ),
  );

  const chatScope = chatThreadScopeSql({
    userId,
    organizationId,
    accessibleWorkspaceIds,
    selectedWorkspaceIds,
  });

  const chatSourceOrder = hasSearchQuery
    ? sql`ms.created_at, ms.message_id`
    : sql`ms.created_at DESC, ms.message_id DESC`;
  const chatPromise = readChatLeg(
    includeHits && !restrictToEntities && shouldSearchType(selected, "chat"),
    async () => {
      const readPage = async (
        pageCursor: GlobalSearchCursor | null,
        rowLimit: number,
      ) =>
        await database.execute<ChatSearchCandidateRow>(
          sql`
      SELECT
        t.id AS id,
        t.workspace_id,
        (SELECT w.name FROM workspaces w WHERE w.id = t.workspace_id)
          AS workspace_name,
        t.title,
        t.title_source,
        t.generation_provenance,
        t.subject_decision_id,
        (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'role', source_message.role,
          'content', CASE WHEN source_message.source_bytes <= ${LIMITS.searchChatCandidateSourceBytesMax}
            AND source_message.source_position <= ${LIMITS.searchChatCandidateSourceMessagesMax}
            THEN source_message.content ELSE NULL END,
          'overflow', source_message.source_bytes > ${LIMITS.searchChatCandidateSourceBytesMax}
            OR source_message.source_position > ${LIMITS.searchChatCandidateSourceMessagesMax}
        ) ORDER BY source_message.source_position), '[]'::jsonb) FROM (
          SELECT m.role, m.content,
            sum(octet_length(m.content::text)) OVER (ORDER BY ${chatSourceOrder}) AS source_bytes,
            row_number() OVER (ORDER BY ${chatSourceOrder}) AS source_position
          FROM chat_message_search_documents ms
          JOIN chat_messages m ON m.id = ms.message_id AND m.thread_id = ms.thread_id
          WHERE ms.thread_id = t.id
          ORDER BY ${chatSourceOrder}
          LIMIT ${hasSearchQuery ? LIMITS.searchChatCandidateSourceMessagesMax + 1 : LIMITS.searchChatPreviewMessageLimit}
        ) source_message) AS source_messages,
        NULL::text AS headline,
        ${searchTier(sql`cst.title`)},

        ${searchScore({ tsv: sql`cst.tsv`, updatedAt: sql`t.updated_at` })},
        t.updated_at
      FROM chat_thread_search_documents cst
      JOIN chat_threads t ON t.id = cst.thread_id
      WHERE TRUE
        AND ${chatScope}
        AND cst.preview_generation =
          ${CHAT_SEARCH_DISPLAY_METADATA_GENERATION}::uuid
        ${chatUpdatedFilter}
        ${chatTextSearchFilter}
        ${globalSearchCursorSql({
          cursor: pageCursor,
          tier: searchTierValue(sql`cst.title`),
          score: searchScoreValue({
            tsv: sql`cst.tsv`,
            updatedAt: sql`t.updated_at`,
          }),
          id: sql`'chat:' || cst.thread_id::text`,
        })}
      ORDER BY ${searchOrderBy({ id: sql`t.id`, updatedAt: sql`t.updated_at` })}
      LIMIT ${rowLimit}
    `,
          "objects",
        );
      if (!hasSearchQuery) {
        return {
          rows: await readPage(searchCursor, fetchLimit),
          coverage: GLOBAL_SEARCH_CHAT_COVERAGE.COMPLETE,
        };
      }
      return await readChatCandidateBatches({
        readBatch: async (batchCursor) =>
          await readPage(batchCursor, LIMITS.searchChatCandidateThreadsMax + 1),
      });
    },
  );

  const hasAlternativeFacetPredicate =
    hasSearchQuery || updatedFrom !== undefined;
  const countPromises = [
    countWhen(
      includeAggregations &&
        !restrictToEntities &&
        shouldSearchType(selected, "matter"),
      () =>
        database.execute(
          sql`
        SELECT count(*)::int AS total
        FROM workspace_search_documents wsd
        WHERE wsd.organization_id = ${organizationId}
          ${matterUpdatedFilter}
          ${matterTextSearchFilter}
          ${matterWorkspaceFilter}
      `,
          "objects",
        ),
    ),
    countWhen(
      includeAggregations &&
        !restrictToEntities &&
        accessibleWorkspaceIds.length > 0 &&
        shouldSearchType(selected, "contact"),
      () =>
        database.execute(
          sql`
        SELECT count(*)::int AS total
        FROM contact_search_documents csd
        WHERE csd.organization_id = ${organizationId}
          ${contactUpdatedFilter}
          ${contactTextSearchFilter}
          ${contactWorkspaceFilter}
      `,
          "objects",
        ),
    ),
    countWhen(
      includeAggregations &&
        !restrictToEntities &&
        shouldSearchType(selected, "chat"),
      () =>
        database.execute(
          sql`
        SELECT count(*)::int AS total
        FROM chat_thread_search_documents cst
        JOIN chat_threads t ON t.id = cst.thread_id
        WHERE TRUE
          AND ${chatScope}
          AND cst.preview_generation =
            ${CHAT_SEARCH_DISPLAY_METADATA_GENERATION}::uuid
          ${chatUpdatedFilter}
          ${chatTextSearchFilter}
      `,
          "objects",
        ),
    ),
  ] as const;

  // The primary count already covers a selected type (or every type when no
  // type is selected). Only query alternative buckets for a text or lower-date
  // search, not for blank type-only or upper-bound-only browsing.
  const shouldCountAlternativeTypeFacet = (
    type: GlobalSearchResultType,
  ): boolean =>
    includeAggregations &&
    !restrictToEntities &&
    selected.permitted.has(type) &&
    !shouldSearchType(selected, type) &&
    hasAlternativeFacetPredicate;

  const matterTypeFacetCountPromise = countWhen(
    shouldCountAlternativeTypeFacet("matter"),
    () =>
      database.execute(
        sql`
      SELECT count(*)::int AS total
      FROM workspace_search_documents wsd
      WHERE wsd.organization_id = ${organizationId}
        ${matterUpdatedFilter}
        ${matterTextSearchFilter}
        ${matterWorkspaceFilter}
    `,
        "objects",
      ),
  );

  const contactTypeFacetCountPromise = countWhen(
    shouldCountAlternativeTypeFacet("contact") &&
      accessibleWorkspaceIds.length > 0,
    () =>
      database.execute(
        sql`
        SELECT count(*)::int AS total
        FROM contact_search_documents csd
        WHERE csd.organization_id = ${organizationId}
          ${contactUpdatedFilter}
          ${contactTextSearchFilter}
          ${contactWorkspaceFilter}
      `,
        "objects",
      ),
  );

  const chatTypeFacetCountPromise = countWhen(
    shouldCountAlternativeTypeFacet("chat"),
    () =>
      database.execute(
        sql`
      SELECT count(*)::int AS total
      FROM chat_thread_search_documents cst
      JOIN chat_threads t ON t.id = cst.thread_id
      WHERE TRUE
        AND ${chatScope}
        AND cst.preview_generation =
          ${CHAT_SEARCH_DISPLAY_METADATA_GENERATION}::uuid
        ${chatUpdatedFilter}
        ${chatTextSearchFilter}
    `,
        "objects",
      ),
  );

  const aggregatesEntities = hasSelectedEntityType(selected);
  const aggregatesMatters =
    !restrictToEntities && shouldSearchType(selected, "matter");
  const facetRowsPromise = rowsWhen(
    includeAggregations && (aggregatesEntities || aggregatesMatters),
    () =>
      database.execute<AggregationRow>(
        aggregationsSql({
          entities: aggregatesEntities
            ? {
                candidates: sql`
        FROM search_documents sd
        LEFT JOIN entities e
          ON e.id = sd.entity_id
          AND e.workspace_id = sd.workspace_id
        ${fileMimeTypesJoin}
        WHERE sd.organization_id = ${organizationId}
          ${entityTypeFacetFilter}
          ${entityUpdatedFilter}
          ${entityTextSearchFilter}
          ${entityWorkspaceFacetFilter}
      `,
                editorFilter: sqlWhen(
                  editedByUserIds.length > 0,
                  () =>
                    sql`AND sd.last_edited_by = ANY(${typedPgArray(editedByUserIds, "text")})`,
                ),
                mimeFilter: sqlWhen(
                  mimeTypes.length > 0,
                  () =>
                    sql`AND sd.mime_types && ${typedPgArray(mimeTypes, "text")}`,
                ),
                typeFilter: entityTypeFilter,
                workspaceFilter: sqlWhen(
                  selectedWorkspaceIds.length > 0,
                  () => entityWorkspaceFilter,
                ),
              }
            : null,
          matters: aggregatesMatters
            ? sql`
        FROM workspace_search_documents wsd
        WHERE wsd.organization_id = ${organizationId}
          ${matterUpdatedFilter}
          ${matterTextSearchFilter}
          ${matterWorkspaceFacetFilter}
      `
            : null,
        }),
        "objects",
      ),
  );

  const [
    entityRows,
    matterRows,
    contactRows,
    chatRead,
    matterCount,
    contactCount,
    chatCount,
    matterTypeFacetCount,
    contactTypeFacetCount,
    chatTypeFacetCount,
    facetRows,
  ] = await Promise.all([
    entityPromise,
    matterPromise,
    contactPromise,
    chatPromise,
    ...countPromises,
    matterTypeFacetCountPromise,
    contactTypeFacetCountPromise,
    chatTypeFacetCountPromise,
    facetRowsPromise,
  ]);

  const projectedChatRows = await projectChatSearchCandidates({
    database,
    rows: chatRead.rows,
    query,
    tsQuery: typedTsQuery?.match ?? null,
    cursor: searchCursor,
    limit: fetchLimit,
  });
  if (projectedChatRows.isErr()) {
    return Result.err(projectedChatRows.error);
  }
  const scoredHits = [
    ...entityRows.map(mapEntityHit),
    ...matterRows.map(mapMatterHit),
    ...contactRows.map(mapContactHit),
    ...projectedChatRows.value.map(mapChatHit),
    // hit.id tiebreak for deterministic ranking, not display text
  ].toSorted(compareScoredSearchHits);

  const page = paginateScoredSearchHits({
    scoredHits,
    limit: pageLimit,
    seen,
  });
  // One statement answers every aggregate, so one without rows counts nothing.
  const aggregatedRows = (wanted: Aggregation) =>
    facetRows.filter(({ aggregate }) => aggregate === wanted);
  const totalEntities = aggregatedRows(AGGREGATION.total).at(0)?.count ?? 0;
  const totalMatters = totalFrom(matterCount);
  const totalContacts = totalFrom(contactCount);
  const totalChat = totalFrom(chatCount);
  const totalCount = totalEntities + totalMatters + totalContacts + totalChat;

  const typeFacetMap = new Map<string, { count: number }>();
  for (const { count, value } of aggregatedRows(AGGREGATION.type)) {
    typeFacetMap.set(value ?? panic("A type facet row names no type"), {
      count,
    });
  }
  const matterFacetCount = shouldSearchType(selected, "matter")
    ? totalMatters
    : totalFrom(matterTypeFacetCount);
  const contactFacetCount = shouldSearchType(selected, "contact")
    ? totalContacts
    : totalFrom(contactTypeFacetCount);
  const chatFacetCount = shouldSearchType(selected, "chat")
    ? totalChat
    : totalFrom(chatTypeFacetCount);
  if (matterFacetCount > 0) {
    typeFacetMap.set("matter", { count: matterFacetCount });
  }
  if (contactFacetCount > 0) {
    typeFacetMap.set("contact", { count: contactFacetCount });
  }
  if (chatFacetCount > 0) {
    typeFacetMap.set("chat", { count: chatFacetCount });
  }

  const workspaceFacetMap = toStringFacetMap(
    aggregatedRows(AGGREGATION.workspace),
  );
  const editorFacetMap = toStringFacetMap(aggregatedRows(AGGREGATION.editor));
  const mimeTypeFacetMap = toMimeTypeFacetMap(
    aggregatedRows(AGGREGATION.mimeType),
  );

  return Result.ok({
    hits: page.items,
    facets: {
      type: facetBuckets(typeFacetMap),
      workspace: facetBuckets(workspaceFacetMap),
      editor: facetBuckets(editorFacetMap),
      mimeType: facetBuckets(mimeTypeFacetMap),
    },
    totalCount,
    nextCursor: page.nextCursor,
    chatCoverage: chatRead.coverage,
  });
};

/**
 * Tenant global search. Every statement runs in one transaction on the
 * request's scoped handle, so the database policies decide which rows,
 * editor profiles included, the caller can see.
 *
 * Case law is not searched here. `"case-law"` stays a result type for
 * contract compatibility, but the public corpus has one search engine, the
 * per-country case-law search, and ranking the whole corpus in this
 * transaction cannot be bounded: a common word makes most of it a candidate.
 * The palette's case-law section asks that engine through
 * `POST /v1/search/case-law`; a search here selecting only case law answers
 * no hits.
 */
export const searchGlobal = async (
  query: GlobalSearchQuery,
  { scopedDb }: SearchGlobalReaders,
): Promise<Result<GlobalSearchResult, ArtefactProvenanceDecodeError>> =>
  await scopedDb(async (tx) => await readGlobalSearch(query, tx, "full"));

/**
 * Ranked hits and pagination only, skipping facet and total-count queries.
 * Used by the web search dialog's critical path and AI search callers.
 */
export const searchGlobalHits = async (
  query: GlobalSearchQuery,
  { scopedDb }: SearchGlobalReaders,
): Promise<Result<GlobalSearchHitsResult, ArtefactProvenanceDecodeError>> =>
  await scopedDb(async (tx) => {
    const result = await readGlobalSearch(query, tx, "hits");
    if (result.isErr()) {
      return result;
    }
    return Result.ok({
      hits: result.value.hits,
      nextCursor: result.value.nextCursor,
      chatCoverage: result.value.chatCoverage,
    });
  });

/**
 * Facet buckets and total count only, skipping ranked hit queries.
 * Paired with `searchGlobalHits` so first-page hits render before facets settle.
 */
export const searchGlobalAggregations = async (
  query: GlobalSearchAggregationsQuery,
  { scopedDb }: SearchGlobalReaders,
): Promise<GlobalSearchAggregationsResult> =>
  await scopedDb(async (tx) => {
    const result = (
      await readGlobalSearch({ ...query, limit: 1 }, tx, "aggregations")
    ).unwrap("Global search aggregations do not decode chat hits");
    return {
      facets: result.facets,
      totalCount: result.totalCount,
    };
  });

// ---------------------------------------------------------------------------
// Per-facet bucket search — used when a user types in a facet's search box
// to look up bucket values that the top-N default may have hidden.
// ---------------------------------------------------------------------------

type GlobalFacetName = "editor" | "workspace" | "mimeType";

export type GlobalFacetSearchQuery = {
  facet: GlobalFacetName;
  /** Substring filter on the facet's bucket label. Empty = no filter. */
  search: string;
  query: string;
  organizationId: SafeId<"organization">;
  accessibleWorkspaceIds: readonly SafeId<"workspace">[];
  selectedWorkspaceIds: readonly SafeId<"workspace">[];
  types: readonly GlobalSearchResultType[];
  /** As on `GlobalSearchQuery`: the result types the buckets may count. */
  grantedScopes: readonly string[] | undefined;
  editedByUserIds: readonly string[];
  mimeTypes: readonly string[];
  updatedFrom?: string | undefined;
  updatedTo?: string | undefined;
  limit: number;
};

const labelLikeFilter = (column: SQL, search: string): SQL => {
  const trimmed = search.trim();
  if (!trimmed) {
    return sql``;
  }
  const pattern = `%${escapeLike(trimmed)}%`;
  // sql-perf-allow: bounded by one organization's accessible workspaces (search_documents_org_workspace_idx) and active facet filters
  return sql`AND ${column} ILIKE ${pattern}`;
};

const readGlobalFacet = async (
  {
    facet,
    search,
    query,
    organizationId,
    accessibleWorkspaceIds,
    selectedWorkspaceIds,
    types,
    grantedScopes,
    editedByUserIds,
    mimeTypes,
    updatedFrom,
    updatedTo,
    limit,
  }: GlobalFacetSearchQuery,
  database: SearchReadTransaction,
): Promise<{ buckets: FacetBucket[] }> => {
  const {
    selected,
    restrictToEntities,
    entityEditorFilter,
    entityMimeFilter,
    entityUpdatedFilter,
    matterUpdatedFilter,
    entityTextSearchFilter,
    matterTextSearchFilter,
    entityTypeFilter,
  } = buildSearchFilterFragments({
    query,
    typedTsQuery: await readTypedTsQuery(database, query),
    types,
    permittedTypes: permittedSearchResultTypes(grantedScopes),
    editedByUserIds,
    mimeTypes,
    updatedFrom,
    updatedTo,
  });
  const entityWorkspaceFilter = searchDocumentsAccessSql({
    accessibleWorkspaceIds,
    selectedWorkspaceIds,
  });
  // Workspace facets intentionally ignore the current workspace selection so
  // every accessible sibling remains available as a bucket.
  const entityWorkspaceFacetFilter = searchDocumentsAccessSql({
    accessibleWorkspaceIds,
    selectedWorkspaceIds: [],
  });
  const matterWorkspaceFacetFilter = workspaceSearchDocumentsAccessSql({
    accessibleWorkspaceIds,
    selectedWorkspaceIds: [],
  });
  // Only a file type selection needs the documents' files here.
  const selectedFileTypeJoin = sqlWhen(mimeTypes.length > 0, () =>
    heldMimeTypeJoin(mimeTypes),
  );

  if (facet === "editor") {
    if (!hasSelectedEntityType(selected)) {
      return { buckets: [] };
    }
    const rows = await database.execute(
      sql`
      SELECT editor.id AS value, editor.name AS label, edited.count
      FROM (
        SELECT e.last_edited_by, count(*)::int AS count
        FROM search_documents sd
        LEFT JOIN entities e
          ON e.id = sd.entity_id
          AND e.workspace_id = sd.workspace_id
        ${selectedFileTypeJoin}
        WHERE sd.organization_id = ${organizationId}
          ${entityTypeFilter}
          ${entityMimeFilter}
          ${entityUpdatedFilter}
          ${entityTextSearchFilter}
          ${entityWorkspaceFilter}
        GROUP BY e.last_edited_by
      ) edited
      JOIN "user" editor ON editor.id = edited.last_edited_by
      WHERE TRUE
        ${labelLikeFilter(sql`editor.name`, search)}
      ORDER BY edited.count DESC, editor.name ASC, editor.id ASC
      LIMIT ${limit}
    `,
      "objects",
    );
    return { buckets: facetBuckets(toStringFacetMap(rows)) };
  }

  if (facet === "mimeType") {
    if (!hasSelectedEntityType(selected)) {
      return { buckets: [] };
    }
    const rows = await database.execute(
      sql`
      SELECT mime_type.value AS value, mime_type.value AS label, count(*)::int AS count
      FROM search_documents sd
      LEFT JOIN entities e
        ON e.id = sd.entity_id
        AND e.workspace_id = sd.workspace_id
      ${fileMimeTypesJoin}
      CROSS JOIN LATERAL unnest(document_files.mime_types) AS mime_type(value)
      WHERE sd.organization_id = ${organizationId}
        ${entityTypeFilter}
        ${entityEditorFilter}
        ${entityUpdatedFilter}
        ${entityTextSearchFilter}
        ${labelLikeFilter(sql`mime_type.value`, search)}
        ${entityWorkspaceFilter}
      GROUP BY mime_type.value
      ORDER BY count DESC, mime_type.value ASC
      LIMIT ${limit}
    `,
      "objects",
    );
    return { buckets: facetBuckets(toMimeTypeFacetMap(rows)) };
  }

  // facet === "workspace"
  const includeEntities = hasSelectedEntityType(selected);
  const includeMatters =
    !restrictToEntities && shouldSearchType(selected, "matter");
  if (!includeEntities && !includeMatters) {
    return { buckets: [] };
  }

  const entityWorkspaceFacetQuery = includeEntities
    ? sql`
      SELECT sd.workspace_id AS value, w.name AS label
      FROM search_documents sd
      JOIN workspaces w ON w.id = sd.workspace_id
      LEFT JOIN entities e
        ON e.id = sd.entity_id
        AND e.workspace_id = sd.workspace_id
      ${selectedFileTypeJoin}
      WHERE sd.organization_id = ${organizationId}
        ${entityTypeFilter}
        ${entityEditorFilter}
        ${entityMimeFilter}
        ${entityUpdatedFilter}
        ${entityTextSearchFilter}
        ${entityWorkspaceFacetFilter}
    `
    : emptyWorkspaceFacetQuery;

  const matterWorkspaceFacetQuery = includeMatters
    ? sql`
      SELECT wsd.workspace_id AS value, wsd.title AS label
      FROM workspace_search_documents wsd
      WHERE wsd.organization_id = ${organizationId}
        ${matterUpdatedFilter}
        ${matterTextSearchFilter}
        ${matterWorkspaceFacetFilter}
    `
    : emptyWorkspaceFacetQuery;

  const rows = await database.execute(
    sql`
    SELECT value, label, count(*)::int AS count
    FROM (
      ${entityWorkspaceFacetQuery}
      UNION ALL
      ${matterWorkspaceFacetQuery}
    ) hits
    WHERE TRUE
      ${labelLikeFilter(sql`label`, search)}
    GROUP BY value, label
    ORDER BY count DESC, value ASC
    LIMIT ${limit}
  `,
    "objects",
  );
  return { buckets: facetBuckets(toStringFacetMap(rows)) };
};

/** Facet bucket lookup, read on the request's scoped handle. */
export const searchGlobalFacet = async (
  query: GlobalFacetSearchQuery,
  scopedDb: ScopedDb,
): Promise<{ buckets: FacetBucket[] }> =>
  await scopedDb(async (tx) => await readGlobalFacet(query, tx));

/**
 * The connection a contact or matter projection is rebuilt on. The caller
 * chooses it: the standing repair drain passes its own, and a request's
 * post-commit flush goes through `projection-repair-flush.ts`.
 */
type SearchDocumentDatabase = Pick<
  typeof rootDb,
  "query" | "select" | "transaction"
>;

type SupplementalProjectionPublication =
  | { type: "direct" }
  | {
      type: "repair";
      fence: SearchProjectionRepairFence<"contact" | "workspace">;
    };

/**
 * A contact edit locks the contact row before it re-marks the repair, so a
 * repair publication takes the same order: contact first, then its fence.
 * The projection insert's key check would otherwise wait on the contact while
 * the fence blocks the edit.
 */
const lockContactRepair = async (
  tx: Transaction,
  fence: SearchProjectionRepairFence<"contact" | "workspace">,
  projections: readonly {
    contact: { id: SafeId<"contact">; organizationId: SafeId<"organization"> };
  }[],
): Promise<boolean> => {
  const [projection, ...rest] = projections;
  if (projection === undefined || rest.length > 0) {
    return panic("A contact repair publishes exactly one contact");
  }
  const source = await withAggregateLock({
    aggregate: "contact",
    id: {
      id: projection.contact.id,
      organizationId: projection.contact.organizationId,
    },
    mode: "key share",
    tx,
  });
  return (
    source.status === "locked" &&
    (await lockCurrentSearchProjectionRepair(tx, fence))
  );
};

/** The projections whose contact is held and may be written now. */
const lockContactSources = async <
  Projection extends {
    contact: { id: SafeId<"contact">; organizationId: SafeId<"organization"> };
  },
>(
  tx: Transaction,
  publication: SupplementalProjectionPublication,
  projections: readonly Projection[],
): Promise<readonly Projection[]> => {
  switch (publication.type) {
    case "repair":
      return (await lockContactRepair(tx, publication.fence, projections))
        ? projections
        : [];
    case "direct": {
      const [organizationId, ...others] = new Set(
        projections.map(({ contact }) => contact.organizationId),
      );
      if (organizationId === undefined || others.length > 0) {
        return panic("A direct write holds the contacts of one organization");
      }
      const live = await lockContactsForSearchOnTx({
        contactIds: projections.map(({ contact }) => contact.id),
        organizationId,
        tx,
      });
      return projections.filter(({ contact }) => live.has(contact.id));
    }
    default:
      publication satisfies never;
      return panic("Unknown contact publication");
  }
};

// Contact and matter projections are rebuilt in batches of at most
// `REINDEX_BATCH_SIZE` sources. A batch is one read of the sources and their
// relations, then one transaction: parent locks, the projection upsert,
// the preview-passage delete and insert, and the generation stamp. The work a
// rebuild does grows with its number of batches, not its number of sources.
// Every source in a batch shares the batch's preview generation, so each
// source's projection and passages are replaced together, atomically.

const writeContactProjections = async (
  contactIds: readonly SafeId<"contact">[],
  database: SearchDocumentDatabase,
  publication: SupplementalProjectionPublication,
): Promise<void> => {
  if (contactIds.length === 0) {
    return;
  }
  const sources = await database.query.contacts.findMany({
    where: { id: { in: [...contactIds] } },
    columns: {
      id: true,
      organizationId: true,
      type: true,
      prefix: true,
      firstName: true,
      middleName: true,
      lastName: true,
      suffix: true,
      organizationName: true,
      displayName: true,
      notes: true,
      emails: true,
      phones: true,
      addresses: true,
      tags: true,
      registrationNumber: true,
      taxId: true,
      currency: true,
      updatedAt: true,
    },
    // Id order is the order the batch locks projection rows in.
    orderBy: { id: "asc" },
    limit: contactIds.length,
  });
  if (sources.length === 0) {
    return;
  }

  const builtProjections = sources.map((contact) => {
    const searchableText = compact([
      contact.prefix,
      contact.firstName,
      contact.middleName,
      contact.lastName,
      contact.suffix,
      contact.organizationName,
      contact.notes,
      emailsToText(contact.emails),
      phonesToText(contact.phones),
      addressesToText(contact.addresses),
      tagsToText(contact.tags),
      contact.registrationNumber,
      contact.taxId,
      contact.currency,
    ]);
    return {
      contact,
      searchableText,
      passages: buildSearchPreviewPassages(contact.displayName, searchableText),
    };
  });
  const previewGeneration = Bun.randomUUIDv7();

  await withAggregateSavepoint(database, async (tx) => {
    const parents = await lockForWrite(tx, {
      organizationIds: builtProjections.map(
        ({ contact }) => contact.organizationId,
      ),
    });
    const owned = builtProjections.filter(({ contact }) =>
      parents.organizationIds.has(contact.organizationId),
    );
    if (owned.length === 0) {
      return;
    }
    const projections = await lockContactSources(tx, publication, owned);
    if (projections.length === 0) {
      return;
    }
    const ids = projections.map(({ contact }) => contact.id);
    const contactPayload = projections.map(({ contact, searchableText }) => ({
      contact_id: contact.id,
      organization_id: contact.organizationId,
      contact_type: contact.type,
      title: contact.displayName,
      searchable_text: searchableText,
      updated_at:
        contact.updatedAt instanceof Date
          ? contact.updatedAt.toISOString()
          : contact.updatedAt,
    }));
    await tx.execute(sql`
      INSERT INTO contact_search_documents (
        contact_id, organization_id, contact_type,
        title, searchable_text, updated_at, tsv
      )
      SELECT
        v.contact_id,
        v.organization_id,
        v.contact_type,
        v.title,
        v.searchable_text,
        v.updated_at,
        to_tsvector(
          'simple',
          unaccent(arabic_normalize(
            coalesce(v.title, '') || ' ' ||
            coalesce(v.searchable_text, '')
          ))
        )
      FROM jsonb_to_recordset(${JSON.stringify(contactPayload)}::text::jsonb) AS v(
        contact_id uuid,
        organization_id text,
        contact_type text,
        title text,
        searchable_text text,
        updated_at timestamptz
      )
      ON CONFLICT (contact_id) DO UPDATE SET
        organization_id = EXCLUDED.organization_id,
        contact_type = EXCLUDED.contact_type,
        title = EXCLUDED.title,
        searchable_text = EXCLUDED.searchable_text,
        updated_at = EXCLUDED.updated_at,
        tsv = EXCLUDED.tsv
    `);
    await tx.execute(sql`
      DELETE FROM contact_search_document_preview_passages
      WHERE contact_id = ANY(${typedPgArray(ids, "uuid")})
    `);
    const contactPassagesPayload = projections.flatMap(
      ({ contact, passages }) =>
        passages.map(({ ordinal, content }) => ({
          contact_id: contact.id,
          organization_id: contact.organizationId,
          ordinal,
          content,
        })),
    );
    await tx.execute(sql`
      INSERT INTO contact_search_document_preview_passages (
        contact_id, organization_id, generation, ordinal, content, tsv
      )
      SELECT
        p.contact_id,
        p.organization_id,
        ${previewGeneration}::uuid,
        p.ordinal,
        p.content,
        to_tsvector('simple'::regconfig, unaccent(arabic_normalize(p.content)))
      FROM jsonb_to_recordset(${JSON.stringify(contactPassagesPayload)}::text::jsonb) AS p(
        contact_id uuid,
        organization_id text,
        ordinal integer,
        content text
      )
    `);
    await tx.execute(sql`
      UPDATE contact_search_documents
      SET preview_generation = ${previewGeneration}::uuid
      WHERE contact_id = ANY(${typedPgArray(ids, "uuid")})
    `);
  });
};

const writeWorkspaceProjections = async (
  workspaceIds: readonly SafeId<"workspace">[],
  database: SearchDocumentDatabase,
  publication: SupplementalProjectionPublication,
): Promise<void> => {
  if (workspaceIds.length === 0) {
    return;
  }
  const sources = await database.query.workspaces.findMany({
    where: { id: { in: [...workspaceIds] } },
    columns: {
      id: true,
      organizationId: true,
      name: true,
      reference: true,
      billingReference: true,
      lastActivityAt: true,
      createdAt: true,
    },
    with: {
      client: {
        columns: {
          displayName: true,
          organizationName: true,
          firstName: true,
          lastName: true,
          emails: true,
          phones: true,
          tags: true,
          updatedAt: true,
        },
      },
      workspaceContacts: {
        columns: {
          role: true,
          notes: true,
        },
        with: {
          contact: {
            columns: {
              displayName: true,
              organizationName: true,
              firstName: true,
              lastName: true,
              emails: true,
              phones: true,
              tags: true,
              updatedAt: true,
            },
          },
        },
      },
    },
    // Id order is the order the batch locks projection rows in.
    orderBy: { id: "asc" },
    limit: workspaceIds.length,
  });
  if (sources.length === 0) {
    return;
  }

  const builtProjections = sources.map((workspace) => {
    const client = workspace.client;
    const partyText = workspace.workspaceContacts.map(
      ({ role, notes, contact }) =>
        compact([
          role,
          notes,
          contact?.displayName,
          contact?.organizationName,
          contact?.firstName,
          contact?.lastName,
          emailsToText(contact?.emails),
          phonesToText(contact?.phones),
          tagsToText(contact?.tags),
        ]),
    );
    const searchableText = compact([
      workspace.reference,
      workspace.billingReference,
      client?.displayName,
      client?.organizationName,
      client?.firstName,
      client?.lastName,
      emailsToText(client?.emails),
      phonesToText(client?.phones),
      tagsToText(client?.tags),
      ...partyText,
    ]);
    const updatedAt =
      latestDate([
        workspace.createdAt,
        workspace.lastActivityAt,
        client?.updatedAt,
        ...workspace.workspaceContacts.map(({ contact }) => contact?.updatedAt),
      ]) ?? workspace.lastActivityAt;
    return {
      workspace,
      searchableText,
      updatedAt,
      passages: buildSearchPreviewPassages(workspace.name, searchableText),
    };
  });
  const previewGeneration = Bun.randomUUIDv7();

  await withAggregateSavepoint(database, async (tx) => {
    const parents = await lockForWrite(tx, {
      organizationIds: builtProjections.map(
        ({ workspace }) => workspace.organizationId,
      ),
      workspaceIds: builtProjections.map(({ workspace }) => workspace.id),
    });
    const projections = builtProjections.filter(
      ({ workspace }) =>
        parents.organizationIds.has(workspace.organizationId) &&
        parents.workspaceIds.has(workspace.id),
    );
    if (projections.length === 0) {
      return;
    }
    if (
      publication.type === "repair" &&
      !(await lockCurrentSearchProjectionRepair(tx, publication.fence))
    ) {
      return;
    }
    const ids = projections.map(({ workspace }) => workspace.id);
    const workspacePayload = projections.map(
      ({ workspace, searchableText, updatedAt }) => ({
        workspace_id: workspace.id,
        organization_id: workspace.organizationId,
        title: workspace.name,
        searchable_text: searchableText,
        updated_at:
          updatedAt instanceof Date ? updatedAt.toISOString() : updatedAt,
      }),
    );
    await tx.execute(sql`
      INSERT INTO workspace_search_documents (
        workspace_id, organization_id,
        title, searchable_text, updated_at, tsv
      )
      SELECT
        v.workspace_id,
        v.organization_id,
        v.title,
        v.searchable_text,
        v.updated_at,
        to_tsvector(
          'simple',
          unaccent(arabic_normalize(
            coalesce(v.title, '') || ' ' ||
            coalesce(v.searchable_text, '')
          ))
        )
      FROM jsonb_to_recordset(${JSON.stringify(workspacePayload)}::text::jsonb)
        AS v(workspace_id uuid, organization_id text, title text, searchable_text text, updated_at timestamptz)
      ON CONFLICT (workspace_id) DO UPDATE SET
        organization_id = EXCLUDED.organization_id,
        title = EXCLUDED.title,
        searchable_text = EXCLUDED.searchable_text,
        updated_at = EXCLUDED.updated_at,
        tsv = EXCLUDED.tsv
    `);
    await tx.execute(sql`
      DELETE FROM workspace_search_document_preview_passages
      WHERE workspace_id = ANY(${typedPgArray(ids, "uuid")})
    `);
    const workspacePassagesPayload = projections.flatMap(
      ({ workspace, passages }) =>
        passages.map(({ ordinal, content }) => ({
          workspace_id: workspace.id,
          organization_id: workspace.organizationId,
          ordinal,
          content,
        })),
    );
    await tx.execute(sql`
      INSERT INTO workspace_search_document_preview_passages (
        workspace_id, organization_id, generation, ordinal, content, tsv
      )
      SELECT p.workspace_id, p.organization_id, ${previewGeneration}::uuid, p.ordinal, p.content,
        to_tsvector('simple'::regconfig, unaccent(arabic_normalize(p.content)))
      FROM jsonb_to_recordset(${JSON.stringify(workspacePassagesPayload)}::text::jsonb)
        AS p(workspace_id uuid, organization_id text, ordinal integer, content text)
    `);
    await tx.execute(sql`
      UPDATE workspace_search_documents
      SET preview_generation = ${previewGeneration}::uuid
      WHERE workspace_id = ANY(${typedPgArray(ids, "uuid")})
    `);
  });
};

export const upsertContactSearchDocument = async (
  contactId: SafeId<"contact">,
  database: SearchDocumentDatabase,
): Promise<void> => {
  await writeContactProjections([contactId], database, { type: "direct" });
};

export const repairContactSearchDocument = async (
  fence: SearchProjectionRepairFence<"contact">,
  database: SearchDocumentDatabase,
): Promise<void> => {
  await writeContactProjections(
    [toSafeId<"contact">(fence.sourceId)],
    database,
    { fence, type: "repair" },
  );
};

export const upsertWorkspaceSearchDocuments = async (
  workspaceIds: readonly SafeId<"workspace">[],
  database: SearchDocumentDatabase,
): Promise<void> => {
  // Sorted, so every writer locks projection rows in one order (the keyset
  // order) and two overlapping cascades wait on each other instead of
  // deadlocking.
  const pending = [...new Set(workspaceIds)].toSorted(compareCodeUnit);
  for (const itemBatch of chunkItems(pending, REINDEX_BATCH_SIZE)) {
    await writeWorkspaceProjections(itemBatch, database, { type: "direct" });
  }
};

export const upsertWorkspaceSearchDocument = async (
  workspaceId: SafeId<"workspace">,
  database: SearchDocumentDatabase,
): Promise<void> => {
  await writeWorkspaceProjections([workspaceId], database, { type: "direct" });
};

export const repairWorkspaceSearchDocument = async (
  fence: SearchProjectionRepairFence<"workspace">,
  database: SearchDocumentDatabase,
): Promise<void> => {
  await writeWorkspaceProjections(
    [toSafeId<"workspace">(fence.sourceId)],
    database,
    { fence, type: "repair" },
  );
};

type SearchActivityDatabase = {
  execute: (query: SQL) => Promise<unknown>;
};

export const syncWorkspaceSearchActivity = async (
  workspaceId: SafeId<"workspace">,
  db: SearchActivityDatabase = rootDb,
): Promise<void> => {
  await db.execute(sql`
    UPDATE workspace_search_documents wsd
    SET updated_at = w.last_activity_at
    FROM workspaces w
    WHERE w.id = ${workspaceId}
      AND wsd.workspace_id = w.id
      AND wsd.updated_at < w.last_activity_at
  `);
};

export const reindexWorkspacesForContact = async (
  contactId: SafeId<"contact">,
  database: SearchDocumentDatabase,
): Promise<void> => {
  const contact = await database.query.contacts.findFirst({
    where: { id: { eq: contactId } },
    columns: { organizationId: true },
  });

  if (!contact) {
    return;
  }

  const rows = await database
    .select({ id: workspaces.id })
    .from(workspaces)
    .leftJoin(
      workspaceContacts,
      eq(workspaceContacts.workspaceId, workspaces.id),
    )
    .where(
      and(
        eq(workspaces.organizationId, contact.organizationId),
        or(
          eq(workspaces.clientId, contactId),
          eq(workspaceContacts.contactId, contactId),
        ),
      ),
    )
    .groupBy(workspaces.id);

  await upsertWorkspaceSearchDocuments(
    rows.map(({ id }) => id),
    database,
  );
};

export const rebuildSupplementalSearchIndex = async (
  organizationId: SafeId<"organization">,
): Promise<void> => {
  // The owner connection reads contacts inside their organization only, so
  // each page commits in its own organization-scoped transaction.
  await rebuildSupplementalSearchDocuments(
    organizationId,
    rootDb,
    async (database, run) =>
      await withOwnerOrganizationScope(database, organizationId, run),
  );
};

type KeysetPage<Id extends string> = { last: Id | null; more: boolean };

/**
 * Runs one page's read and projection writes; a caller that must scope them
 * (the owner connection) wraps each page in its own transaction.
 */
type PageScope = <T>(
  database: SearchDocumentDatabase,
  run: (pageDatabase: SearchDocumentDatabase) => Promise<T>,
) => Promise<T>;

// One keyset page of an organization's contacts, rebuilt as one batch.
const rebuildContactPage = async (
  organizationId: SafeId<"organization">,
  after: SafeId<"contact"> | null,
  database: SearchDocumentDatabase,
  inPage: PageScope,
): Promise<KeysetPage<SafeId<"contact">>> =>
  await inPage(database, async (pageDatabase) => {
    const page = await pageDatabase
      .select({ id: contacts.id })
      .from(contacts)
      .where(
        after
          ? and(
              eq(contacts.organizationId, organizationId),
              gt(contacts.id, after),
            )
          : eq(contacts.organizationId, organizationId),
      )
      .orderBy(asc(contacts.id))
      .limit(REINDEX_BATCH_SIZE);
    await writeContactProjections(
      page.map(({ id }) => id),
      pageDatabase,
      { type: "direct" },
    );
    return {
      last: page.at(-1)?.id ?? after,
      more: page.length === REINDEX_BATCH_SIZE,
    };
  });

// One keyset page of an organization's matters, rebuilt as one batch.
const rebuildWorkspacePage = async (
  organizationId: SafeId<"organization">,
  after: SafeId<"workspace"> | null,
  database: SearchDocumentDatabase,
  inPage: PageScope,
): Promise<KeysetPage<SafeId<"workspace">>> =>
  await inPage(database, async (pageDatabase) => {
    const page = await pageDatabase
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        after
          ? and(
              eq(workspaces.organizationId, organizationId),
              gt(workspaces.id, after),
            )
          : eq(workspaces.organizationId, organizationId),
      )
      .orderBy(asc(workspaces.id))
      .limit(REINDEX_BATCH_SIZE);
    await writeWorkspaceProjections(
      page.map(({ id }) => id),
      pageDatabase,
      { type: "direct" },
    );
    return {
      last: page.at(-1)?.id ?? after,
      more: page.length === REINDEX_BATCH_SIZE,
    };
  });

// Keyset pages of one organization's contacts, then its matters. Each page
// is one batch: a read of its sources and one projection transaction.
export const rebuildSupplementalSearchDocuments = async (
  organizationId: SafeId<"organization">,
  database: SearchDocumentDatabase,
  inPage: PageScope = async (pageDatabase, run) => await run(pageDatabase),
): Promise<void> => {
  let contactPage: KeysetPage<SafeId<"contact">> = { last: null, more: true };
  while (contactPage.more) {
    // db-await-in-loop: keyset page per iteration; the page is the batch
    contactPage = await rebuildContactPage(
      organizationId,
      contactPage.last,
      database,
      inPage,
    );
  }

  let workspacePage: KeysetPage<SafeId<"workspace">> = {
    last: null,
    more: true,
  };
  while (workspacePage.more) {
    // db-await-in-loop: keyset page per iteration; the page is the batch
    workspacePage = await rebuildWorkspacePage(
      organizationId,
      workspacePage.last,
      database,
      inPage,
    );
  }
};

import { Result } from "better-result";
import { asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db-types";
import { clauses, clauseVersions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { isClauseBody, normalizeClauseBody } from "@/api/lib/clauses/types";
import {
  paginationCursorSchema,
  resourceIdSchema,
  searchQueryParamSchema,
} from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { escapeLike } from "@/api/lib/escape-like";
import {
  LIBRARY_EDITOR_COLUMNS,
  libraryEditorJoins,
  toLibraryEditor,
} from "@/api/lib/library/last-editor";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedClauseId } from "@/api/lib/safe-id-boundaries";

import { clauseVariantReadLimit } from "./variant-read";

// ── Cursor helpers ───────────────────────────────────

const clauseCursor = createTimestampIdCursorCodec({
  column: clauses.createdAt,
  brandId: brandPersistedClauseId,
});

// ── List ────────────────────────────────────────────

export const listClausesQuerySchema = v.object({
  categoryId: v.exactOptional(
    resourceIdSchema("clauseCategory", {
      description: "List only clauses filed under this category (list mode)",
    }),
  ),
  q: v.exactOptional(
    v.pipe(
      searchQueryParamSchema,
      v.minLength(1),
      v.description(
        "Filter clauses by a text query over title and body (list mode)",
      ),
    ),
  ),
  limit: v.exactOptional(
    numberFromString(
      v.pipe(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(LIMITS.clausesPageSizeMax),
        ),
        v.description("Max clauses to return"),
      ),
    ),
  ),
  cursor: v.exactOptional(paginationCursorSchema()),
});

type ListClausesProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  query: {
    categoryId?: SafeId<"clauseCategory">;
    q?: string;
    limit?: number;
    cursor?: string;
  };
  /** Keep the page to these clauses. */
  ids?: readonly SafeId<"clause">[] | undefined;
};

/** Build a prefix `tsquery` (`term:* & term:* …`) from raw user input so
 *  search-as-you-type matches partial words: typing "gov" must hit "Governing".
 *  `websearch_to_tsquery` only matches whole stemmed words, so a partial query
 *  returns nothing until a word is complete. Split on every non-alphanumeric run
 *  (not just whitespace) so a separator like `-` or `/` yields separate prefix
 *  terms — `non-compete` → `non:* & compete:*`, matching the FTS lexemes — rather
 *  than one mashed-together token; the separators are also `tsquery` operators
 *  that would otherwise throw. */
const toClausePrefixTsQuery = (raw: string): string =>
  raw
    .split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length > 0)
    .map((term) => `${term}:*`)
    .join(" & ");

export const listClausesHandler = async function* ({
  safeDb,
  organizationId,
  query,
  ids,
}: ListClausesProps) {
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.clausesPageSizeDefault,
  );

  const conditions = [eq(clauses.organizationId, organizationId)];

  if (ids !== undefined) {
    conditions.push(inArray(clauses.id, [...ids]));
  }

  if (query.categoryId) {
    conditions.push(eq(clauses.categoryId, query.categoryId));
  }

  // Search-as-you-type: match the title directly (substring, so a typed prefix
  // filters immediately and it works even when `search_vector` is not populated)
  // OR the full-text vector with a prefix query (content matches). Stays
  // server-side with a LIMIT, so it scales with the library.
  const tsQuery = query.q ? toClausePrefixTsQuery(query.q) : "";
  const isSearching = !!query.q;

  if (isSearching && query.q) {
    // sql-perf-allow: bounded by one organization's clause library via clauses_organization_id_idx (and clauses_org_category_idx when categoryId is set)
    const titleMatch = ilike(clauses.title, `%${escapeLike(query.q)}%`);
    const ftsMatch =
      tsQuery.length > 0
        ? sql`${clauses.searchVector} @@ to_tsquery('english', ${tsQuery})`
        : null;
    conditions.push(
      ftsMatch ? (or(titleMatch, ftsMatch) ?? titleMatch) : titleMatch,
    );
  }

  // Cursor pagination only applies to date-ordered
  // browsing; search results ignore the cursor.
  if (query.cursor && !isSearching) {
    const parsed = clauseCursor.decode(query.cursor);
    if (parsed === null) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }
    // Compound cursor: (createdAt < cursorDate) OR
    // (createdAt = cursorDate AND id < cursorId)
    const cursorCondition = clauseCursor.keysetAfter({
      cursor: parsed,
      idColumn: clauses.id,
      direction: "descending",
    });
    if (cursorCondition) {
      conditions.push(cursorCondition);
    }
  }

  const selectColumns = {
    id: clauses.id,
    title: clauses.title,
    categoryId: clauses.categoryId,
    language: clauses.language,
    description: clauses.description,
    // Use the short description first. Only the opening line of a paragraph
    // crosses the database boundary, even when the clause spans many pages.
    preview: sql<string>`left(split_part(coalesce(
      nullif(btrim(${clauses.description}), ''),
      btrim(${clauses.body}->0->>'text'), ''
    ), chr(10), 1), 160)`,
    currentVersion: clauses.currentVersion,
    createdAt: clauses.createdAt,
    createdAtCursor: clauseCursor.cursorValue.as("created_at_cursor"),
    updatedAt: clauses.updatedAt,
    ...LIBRARY_EDITOR_COLUMNS,
  };
  const {
    member: [editorMember, editorMemberCondition],
    user: [editorUser, editorUserCondition],
  } = libraryEditorJoins(clauses.updatedBy, organizationId);

  const rows = yield* Result.await(
    safeDb((tx) =>
      tx
        .select(selectColumns)
        .from(clauses)
        .leftJoin(editorMember, editorMemberCondition)
        .leftJoin(editorUser, editorUserCondition)
        .where(allOf(conditions))
        .orderBy(() => [
          ...(isSearching
            ? [asc(clauses.title)]
            : [desc(clauses.createdAt), desc(clauses.id)]),
        ])
        .limit(limit + 1),
    ),
  );

  // Cursor pagination is incompatible with search
  // ordering; disable it when searching.
  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) => clauseCursor.encode(item.createdAtCursor, item.id),
  });

  return Result.ok({
    ...page,
    items: page.items.map(
      ({
        createdAtCursor: _createdAtCursor,
        updatedById,
        updatedByName,
        updatedByImage,
        ...item
      }) => ({
        ...item,
        updatedBy: toLibraryEditor({
          updatedById,
          updatedByName,
          updatedByImage,
        }),
      }),
    ),
    nextCursor: isSearching ? null : page.nextCursor,
  });
};

// ── Get ─────────────────────────────────────────────

type GetClauseProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
};

export const getClauseHandler = async function* ({
  safeDb,
  organizationId,
  clauseId,
}: GetClauseProps) {
  const clause = yield* Result.await(
    safeDb(async (tx) => {
      const variantLimit = await clauseVariantReadLimit({
        tx,
        organizationId,
        clauseId,
      });
      const detail = await tx.query.clauses.findFirst({
        where: {
          id: { eq: clauseId },
          organizationId: { eq: organizationId },
        },
        columns: {
          id: true,
          title: true,
          categoryId: true,
          description: true,
          usageNotes: true,
          language: true,
          body: true,
          metadata: true,
          currentVersion: true,
          createdBy: true,
          createdAt: true,
          updatedAt: true,
        },
        with: {
          variants: {
            columns: {
              id: true,
              label: true,
              body: true,
              sortOrder: true,
              updatedAt: true,
              createdAt: true,
            },
            orderBy: { sortOrder: "asc", createdAt: "asc", id: "asc" },
            limit: variantLimit,
          },
          versions: {
            columns: {
              kind: true,
              bodyUpdatedAt: true,
              id: true,
              version: true,
              createdAt: true,
            },
            orderBy: { version: "desc" },
            // Publications are positive and autosaves are negative. Read both
            // bounded sets before returning each in newest-first order.
            limit:
              LIMITS.clauseVersionsPerClause + LIMITS.clauseAutosavesPerClause,
          },
        },
      });
      if (!detail) {
        return undefined;
      }
      const { versions, ...fields } = detail;
      const saved = versions
        .filter((row) => row.kind === "autosave")
        .slice(-LIMITS.clauseAutosavesPerClause);
      const joins = libraryEditorJoins(
        clauseVersions.bodyUpdatedBy,
        organizationId,
      );
      const authors =
        saved.length === 0
          ? []
          : await tx
              .select({
                id: clauseVersions.id,
                name: LIBRARY_EDITOR_COLUMNS.updatedByName,
              })
              .from(clauseVersions)
              .leftJoin(joins.member[0], joins.member[1])
              .leftJoin(joins.user[0], joins.user[1])
              .where(
                allOf([
                  eq(clauseVersions.organizationId, organizationId),
                  eq(clauseVersions.clauseId, clauseId),
                  inArray(
                    clauseVersions.id,
                    saved.map((row) => row.id),
                  ),
                ]),
              );
      const names = new Map(authors.map((row) => [row.id, row.name]));
      return {
        ...fields,
        versions: versions
          .filter((row) => row.kind === null)
          .slice(0, LIMITS.clauseVersionsPerClause)
          .map(({ id, version, createdAt }) => ({ id, version, createdAt })),
        ...(saved.length
          ? {
              autosaves: saved
                .toReversed()
                .map(({ id, bodyUpdatedAt, createdAt }) => ({
                  id,
                  bodyUpdatedAt,
                  createdAt,
                  authorName: names.get(id) ?? null,
                })),
            }
          : {}),
      };
    }),
  );

  if (!clause) {
    return Result.err(
      new HandlerError({ status: 404, message: "Clause not found" }),
    );
  }

  for (const variant of clause.variants) {
    if (isClauseBody(variant.body)) {
      variant.body = normalizeClauseBody(variant.body);
    }
  }

  return Result.ok({
    ...clause,
    body: isClauseBody(clause.body)
      ? normalizeClauseBody(clause.body)
      : clause.body,
  });
};

// ── Get version body ─────────────────────────────────

type GetClauseVersionProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
  versionId: SafeId<"clauseVersion">;
};

export const getClauseVersionHandler = async function* ({
  safeDb,
  organizationId,
  clauseId,
  versionId,
}: GetClauseVersionProps) {
  // Verify clause belongs to this org (tenant isolation)
  const clause = yield* Result.await(
    safeDb((tx) =>
      tx.query.clauses.findFirst({
        where: {
          id: { eq: clauseId },
          organizationId: { eq: organizationId },
        },
        columns: { id: true },
      }),
    ),
  );

  if (!clause) {
    return Result.err(
      new HandlerError({ status: 404, message: "Clause not found" }),
    );
  }

  const version = yield* Result.await(
    safeDb((tx) =>
      tx.query.clauseVersions.findFirst({
        where: {
          id: { eq: versionId },
          clauseId: { eq: clauseId },
          organizationId: { eq: organizationId },
        },
        columns: {
          id: true,
          version: true,
          kind: true,
          body: true,
          createdAt: true,
        },
      }),
    ),
  );

  if (!version) {
    return Result.err(
      new HandlerError({ status: 404, message: "Version not found" }),
    );
  }

  return Result.ok({
    ...version,
    body: isClauseBody(version.body)
      ? normalizeClauseBody(version.body)
      : version.body,
  });
};

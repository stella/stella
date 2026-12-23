import { Result } from "better-result";
import { and, asc, eq, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { entityContextId } from "@/api/db/entity-feature-policies";
import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db-types";
import { entities, entityVersions, fields } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  searchQueryParamSchema,
} from "@/api/lib/custom-schema";
import {
  decodeEntityFileListCursor,
  encodeEntityFileListCursor,
  entityFileListCursorCondition,
  entityListTimestampCursorExpr,
} from "@/api/lib/entities/list-cursor";
import { findTermMatches } from "@/api/lib/entity-filters";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

const listFilesQuerySchema = v.object({
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.entitiesWindowSizeMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
  search: v.optional(
    v.pipe(
      searchQueryParamSchema,
      v.description(
        "Keep only documents whose file name or name contains this text, " +
          "ignoring case and accents. Blank lists every document.",
      ),
    ),
  ),
});
type ListFilesQuery = v.InferOutput<typeof listFilesQuerySchema>;

type ListFilesHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  query: ListFilesQuery;
};

const listFilesHandler = async function* ({
  query,
  safeDb,
  workspaceId,
}: ListFilesHandlerProps) {
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.entitiesWindowSizeDefault,
  );
  const cursor = decodeEntityFileListCursor(query.cursor);
  const cursorCondition = entityFileListCursorCondition(cursor);
  const search = query.search?.trim() ?? "";
  // Literal containment through `search_fold`, the comparison a table find
  // makes, so a typed `%` or `_` matches itself.
  const searchCondition =
    search === ""
      ? undefined
      : or(
          findTermMatches(sql`${fields.content}->>'fileName'`, search),
          findTermMatches(sql`${entities.name}`, search),
        );
  const rows = yield* Result.await(
    safeDb((tx) =>
      tx
        .select({
          createdAt: entityListTimestampCursorExpr(sql`${entities.createdAt}`),
          entityId: entities.id,
          fieldId: fields.id,
          name: entities.name,
          parentId: entityContextId(entities.parentId),
          fieldContent: fields.content,
          uploadedAt: entityVersions.createdAt,
        })
        .from(entities)
        .innerJoin(
          entityVersions,
          and(
            eq(entityVersions.id, entities.currentVersionId),
            eq(entityVersions.workspaceId, workspaceId),
          ),
        )
        .innerJoin(
          fields,
          and(
            eq(fields.entityVersionId, entities.currentVersionId),
            eq(fields.workspaceId, workspaceId),
            sql`${fields.content}->>'type' = 'file'`,
          ),
        )
        .where(
          allOf([
            eq(entities.workspaceId, workspaceId),
            eq(entities.kind, "document"),
            ...(cursorCondition ? [cursorCondition] : []),
            ...(searchCondition ? [searchCondition] : []),
          ]),
        )
        .orderBy(asc(entities.createdAt), asc(entities.id), asc(fields.id))
        .limit(limit + 1),
    ),
  );

  type FileRow = {
    entityId: SafeId<"entity">;
    name: string | null;
    parentId: SafeId<"entity"> | null;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    /** When the version the file belongs to was added. */
    uploadedAt: string;
  };

  const files: (FileRow & {
    createdAt: string;
    fieldId: SafeId<"field">;
  })[] = [];
  for (const row of rows) {
    const content = row.fieldContent;
    if (content.type !== "file") {
      continue;
    }
    files.push({
      entityId: row.entityId,
      name: row.name,
      parentId: row.parentId,
      createdAt: row.createdAt,
      fieldId: row.fieldId,
      fileName: content.fileName,
      mimeType: content.mimeType,
      sizeBytes: content.sizeBytes,
      uploadedAt: row.uploadedAt.toISOString(),
    });
  }

  const page = createCursorPage({
    rows: files,
    limit,
    cursorForItem: (item) =>
      encodeEntityFileListCursor({
        createdAt: item.createdAt,
        fieldId: item.fieldId,
        id: item.entityId,
      }),
  });

  return Result.ok({
    ...page,
    items: page.items.map(({ createdAt: _createdAt, ...file }) => file),
  });
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List every document in a matter that has an uploaded file, oldest first " +
    "with cursor pagination, each with its entity id, name, parent folder, " +
    "file field id, file name, media type, and size in bytes. search " +
    "narrows the list to " +
    "documents whose file name or name contains the text. Documents without a file, " +
    "and folders and tasks, are left out; use entities.list for the full " +
    "table with column values.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "list_documents" },
  access: "read",
  query: listFilesQuerySchema,
} satisfies WorkspaceHandlerConfig;

const listFiles = createSafeHandler(
  config,
  async function* ({ query, safeDb, workspaceId }) {
    return yield* listFilesHandler({ query, safeDb, workspaceId });
  },
);

export default listFiles;

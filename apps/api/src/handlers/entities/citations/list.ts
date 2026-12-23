import { Result } from "better-result";
import { and, asc, eq, gt } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import { documentCitations, extractedContent } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { attachDocumentCitationLinks } from "@/api/lib/document-citations/read-links";
import {
  CITATION_PREVIEW_LIMIT,
  selectCurrentExtractedContent,
} from "@/api/lib/document-content-provenance";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

export const encodeCitationCursor = (ordinal: number): string =>
  encodePaginationCursor([ordinal]);

export const decodeCitationCursor = (cursor: string): number | null => {
  const parts = decodePaginationCursor(cursor);
  if (parts === null || parts.length !== 1) {
    return null;
  }
  const ordinal = parts.at(0);
  return typeof ordinal === "number" &&
    Number.isInteger(ordinal) &&
    ordinal >= 0
    ? ordinal
    : null;
};

const listEntityCitationsParamsSchema = workspaceParams({
  entityId: resourceIdSchema("entity", { description: "Document entity ID" }),
});

const listEntityCitationsQuerySchema = v.object({
  cursor: v.optional(paginationCursorSchema()),
  limit: v.optional(
    v.pipe(
      v.union([v.number(), v.pipe(v.string(), v.maxLength(10))]),
      v.transform(Number),
      v.integer(),
      v.minValue(1),
      v.maxValue(CITATION_PREVIEW_LIMIT),
    ),
  ),
});

type ListEntityCitationsHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  cursor?: string | undefined;
  limit?: number | undefined;
};

export const listEntityCitationsHandler = async function* ({
  safeDb,
  workspaceId,
  entityId,
  cursor,
  limit = CITATION_PREVIEW_LIMIT,
}: ListEntityCitationsHandlerProps) {
  const afterOrdinal =
    cursor === undefined ? null : decodeCitationCursor(cursor);
  if (cursor !== undefined && afterOrdinal === null) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "invalid_cursor",
        message: "Invalid cursor",
      }),
    );
  }

  const pageSize = Math.min(
    normalizeTenantPageLimit(limit),
    CITATION_PREVIEW_LIMIT,
  );

  const read = yield* Result.await(
    safeDb(async (tx) => {
      const entity = await tx.query.entities.findFirst({
        where: {
          id: { eq: entityId },
          workspaceId: { eq: workspaceId },
        },
        columns: {
          kind: true,
        },
        with: {
          extractedContent: {
            columns: {
              extractedAt: true,
              citationsOutcome: true,
              sourceEntityVersionId: true,
              sourceFieldId: true,
              sourceFileId: true,
              sourceSha256Hex: true,
            },
          },
          currentVersion: {
            columns: {
              id: true,
              createdAt: true,
            },
            with: {
              fields: {
                columns: {
                  id: true,
                  content: true,
                },
                orderBy: { id: "asc" },
                limit: 100,
              },
            },
          },
          versions: {
            columns: { id: true },
            orderBy: { id: "desc", versionNumber: "desc" },
            limit: 1,
          },
        },
      });
      if (!entity?.currentVersion) {
        return null;
      }

      const currentExtracted = selectCurrentExtractedContent({
        extracted: entity.extractedContent,
        allowLegacy: entity.versions.at(0)?.id === entity.currentVersion.id,
        currentVersionCreatedAt: entity.currentVersion.createdAt,
        currentVersionId: entity.currentVersion.id,
        fields: entity.currentVersion.fields,
      });
      const citationsStatus =
        entity.kind === "document"
          ? (currentExtracted?.citationsOutcome ?? "not_indexed")
          : undefined;
      if (!currentExtracted) {
        return {
          rows: [],
          citationsStatus,
        };
      }

      const rows = await tx
        .select({
          ordinal: documentCitations.ordinal,
          kind: documentCitations.kind,
          rawText: documentCitations.rawText,
          start: documentCitations.start,
          end: documentCitations.end,
          page: documentCitations.page,
          jurisdiction: documentCitations.jurisdiction,
          eli: documentCitations.eli,
          anchor: documentCitations.anchor,
          resolution: documentCitations.resolution,
          decisionId: documentCitations.decisionId,
          legislationDocumentId: documentCitations.legislationDocumentId,
        })
        .from(documentCitations)
        .innerJoin(
          extractedContent,
          and(
            eq(extractedContent.entityId, documentCitations.entityId),
            eq(extractedContent.workspaceId, documentCitations.workspaceId),
            // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- column-to-column SQL join in Postgres preserves full microsecond precision
            eq(extractedContent.extractedAt, documentCitations.extractedAt),
          ),
        )
        .where(
          and(
            eq(documentCitations.workspaceId, workspaceId),
            eq(documentCitations.entityId, entityId),
            eq(documentCitations.entityVersionId, entity.currentVersion.id),
            afterOrdinal === null
              ? undefined
              : gt(documentCitations.ordinal, afterOrdinal),
          ),
        )
        .orderBy(asc(documentCitations.ordinal))
        .limit(pageSize + 1);

      return {
        rows,
        citationsStatus,
      };
    }),
  );

  if (read === null) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "entity_not_found",
        message: "Entity not found",
      }),
    );
  }

  const page = createCursorPage({
    rows: read.rows,
    limit: pageSize,
    cursorForItem: (row) => encodeCitationCursor(row.ordinal),
  });
  const items =
    page.items.length > 0 ? await attachDocumentCitationLinks(page.items) : [];

  return Result.ok({
    ...(read.citationsStatus === undefined
      ? {}
      : { citationsStatus: read.citationsStatus }),
    items,
    nextCursor: page.nextCursor,
    hasMore: page.nextCursor !== null,
  });
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List legal citations extracted from a document's current version with " +
    "cursor pagination beyond the initial preview page.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "read_document" },
  access: "read",
  params: listEntityCitationsParamsSchema,
  query: listEntityCitationsQuerySchema,
} satisfies WorkspaceHandlerConfig;

const listEntityCitations = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, params, query }) {
    return yield* listEntityCitationsHandler({
      safeDb,
      workspaceId,
      entityId: params.entityId,
      cursor: query.cursor,
      limit: query.limit,
    });
  },
);

export default listEntityCitations;

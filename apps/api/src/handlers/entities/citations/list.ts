import { Result } from "better-result";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { documentCitations } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { attachDocumentCitationLinks } from "@/api/lib/document-citations/read-links";
import type { CITATION_COLUMNS } from "@/api/lib/document-content-provenance";
import {
  BEFORE_FIRST_CITATION,
  CITATION_PAGE_SELECTION,
  CITATION_PREVIEW_LIMIT,
  EXTRACTION_TOKEN_SELECTION,
  selectCurrentExtractedContent,
} from "@/api/lib/document-content-provenance";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

export type CitationCursor = {
  entityVersionId: string;
  extractedAtToken: string;
  ordinal: number;
};

const uuidStringSchema = v.pipe(v.string(), v.uuid());

export const encodeCitationCursor = ({
  entityVersionId,
  extractedAtToken,
  ordinal,
}: CitationCursor): string =>
  encodePaginationCursor([entityVersionId, extractedAtToken, ordinal]);

export const decodeCitationCursor = (cursor: string): CitationCursor | null => {
  const parts = decodePaginationCursor(cursor);
  if (parts?.length !== 3) {
    return null;
  }
  const [rawVersionId, rawExtractedAtToken, rawOrdinal] = parts;
  const parsedVersionId = v.safeParse(uuidStringSchema, rawVersionId);
  if (
    !parsedVersionId.success ||
    typeof rawExtractedAtToken !== "string" ||
    rawExtractedAtToken.length === 0 ||
    rawExtractedAtToken.length > 64 ||
    typeof rawOrdinal !== "number" ||
    !Number.isInteger(rawOrdinal) ||
    rawOrdinal < 0
  ) {
    return null;
  }
  return {
    entityVersionId: parsedVersionId.output,
    extractedAtToken: rawExtractedAtToken,
    ordinal: rawOrdinal,
  };
};

const listEntityCitationsParamsSchema = workspaceParams({
  entityId: resourceIdSchema("entity", { description: "Document entity ID" }),
});

const listEntityCitationsQuerySchema = v.object({
  cursor: v.optional(paginationCursorSchema()),
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(CITATION_PREVIEW_LIMIT),
      ),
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

const STALE_CURSOR_MESSAGE =
  "Citation cursor is stale because the document changed; restart pagination from the beginning.";

type DocumentCitationRow = typeof documentCitations.$inferSelect;
const UNPROJECTED_CITATION_COLUMNS = [
  // Internal RLS feature gate is never exposed to clients.
  "entityFeatureGate",
  // Tenant, matter, entity, and version identity are already fixed by the route.
  "organizationId",
  "workspaceId",
  "entityId",
  "entityVersionId",
  // Internal extraction timestamp is used only for cursor CAS validation.
  "extractedAt",
  // Raw parsed identifier and reference blobs stay internal to resolution.
  "identifier",
  "reference",
] as const satisfies readonly (keyof DocumentCitationRow)[];

type MissingProjectedCitationColumn = UnprojectedColumns<
  DocumentCitationRow,
  typeof CITATION_COLUMNS,
  (typeof UNPROJECTED_CITATION_COLUMNS)[number]
>;
type UnexpectedProjectedCitationColumn = UnbackedProjectionKeys<
  DocumentCitationRow,
  typeof CITATION_COLUMNS,
  (typeof UNPROJECTED_CITATION_COLUMNS)[number]
>;

true satisfies MissingProjectedCitationColumn extends never ? true : never;
true satisfies UnexpectedProjectedCitationColumn extends never ? true : never;

export const listEntityCitationsHandler = async function* ({
  safeDb,
  workspaceId,
  entityId,
  cursor,
  limit = CITATION_PREVIEW_LIMIT,
}: ListEntityCitationsHandlerProps) {
  const decodedCursor =
    cursor === undefined ? null : decodeCitationCursor(cursor);
  if (cursor !== undefined && decodedCursor === null) {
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
            extras: EXTRACTION_TOKEN_SELECTION,
            with: {
              citations: {
                ...CITATION_PAGE_SELECTION,
                where: {
                  ordinal: {
                    gt: decodedCursor?.ordinal ?? BEFORE_FIRST_CITATION,
                  },
                },
                limit: pageSize + 1,
              },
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
                limit: LIMITS.propertiesCount,
              },
            },
          },
          versions: {
            columns: { id: true },
            orderBy: { versionNumber: "desc", id: "desc" },
            limit: 1,
          },
        },
      });
      if (!entity?.currentVersion) {
        return { type: "not_found" as const };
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
        if (decodedCursor !== null) {
          return { type: "stale_cursor" as const };
        }
        return {
          type: "ok" as const,
          entityVersionId: entity.currentVersion.id,
          extractedAtToken: null,
          rows: [],
          citationsStatus,
        };
      }

      const { extractedAtToken } = currentExtracted;
      if (
        decodedCursor !== null &&
        (decodedCursor.entityVersionId !== entity.currentVersion.id ||
          decodedCursor.extractedAtToken !== extractedAtToken)
      ) {
        return { type: "stale_cursor" as const };
      }
      const versionId = entity.currentVersion.id;
      const rows = currentExtracted.citations.filter(
        (citation) => citation.entityVersionId === versionId,
      );

      return {
        type: "ok" as const,
        entityVersionId: entity.currentVersion.id,
        extractedAtToken,
        rows,
        citationsStatus,
      };
    }),
  );

  if (read.type === "not_found") {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "entity_not_found",
        message: "Entity not found",
      }),
    );
  }
  if (read.type === "stale_cursor") {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "invalid_cursor",
        message: STALE_CURSOR_MESSAGE,
      }),
    );
  }

  const page = createCursorPage({
    rows: read.rows,
    limit: pageSize,
    cursorForItem: (row) =>
      encodeCitationCursor({
        entityVersionId: read.entityVersionId,
        extractedAtToken: read.extractedAtToken ?? "",
        ordinal: row.ordinal,
      }),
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

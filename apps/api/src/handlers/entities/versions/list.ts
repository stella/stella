import { Result } from "better-result";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  type UnscannedContentReason,
  unscannedContentReasons,
} from "@stll/api-contract/file-scan-warnings";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db-types";
import { desktopEditSessions, entityVersions, fields } from "@/api/db/schema";
import {
  decodeVersionCursor,
  encodeVersionCursor,
} from "@/api/handlers/entities/version-cursor";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import {
  findUncountedVersions,
  readVersionWordCountStates,
  requestUncountedVersions,
} from "@/api/lib/entity-versions/version-word-count-request";
import type { VersionWordCountState } from "@/api/lib/entity-versions/version-word-count-request";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { importOriginOf } from "@/api/lib/uploads/import-origin";

const readVersionsParamsSchema = workspaceParams({
  entityId: resourceIdSchema("entity"),
});

const readVersionsQuerySchema = v.object({
  before: v.optional(v.pipe(v.string(), v.maxLength(128))),
  filePropertyId: v.optional(resourceIdSchema("property")),
});

type ReadVersionsHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  before: string | undefined;
  filePropertyId: SafeId<"property"> | undefined;
};

type ReadVersionFileMetadataOptions = {
  workspaceId: SafeId<"workspace">;
  pageVersionIds: SafeId<"entityVersion">[];
  filePropertyId: SafeId<"property"> | undefined;
  pageSize: number;
};

export const readVersionFileMetadata = (
  tx: Transaction,
  {
    workspaceId,
    pageVersionIds,
    filePropertyId,
    pageSize,
  }: ReadVersionFileMetadataOptions,
) =>
  tx
    .selectDistinctOn([fields.entityVersionId], {
      id: fields.id,
      entityVersionId: fields.entityVersionId,
      propertyId: fields.propertyId,
      fileName: sql<string>`${fields.content}->>'fileName'`,
      mimeType: sql<string>`${fields.content}->>'mimeType'`,
      sizeBytes: sql<number>`(${fields.content}->>'sizeBytes')::double precision`,
      scanWarnings: sql<string[] | null>`${fields.content}->'scanWarnings'`,
    })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(
      and(
        inArray(fields.entityVersionId, pageVersionIds),
        eq(fields.workspaceId, workspaceId),
        sql`${fields.content}->>'type' = 'file'`,
        isNull(entityVersions.deletedAt),
        filePropertyId === undefined
          ? undefined
          : eq(fields.propertyId, filePropertyId),
      ),
    )
    .orderBy(fields.entityVersionId, fields.id)
    .limit(pageSize);

export const readVersionsHandler = async function* ({
  safeDb,
  organizationId,
  workspaceId,
  entityId,
  before,
  filePropertyId,
}: ReadVersionsHandlerProps) {
  const cursor = before !== undefined ? decodeVersionCursor(before) : null;
  if (before !== undefined && cursor === null) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid cursor" }),
    );
  }

  const pageSize = normalizeTenantPageLimit(LIMITS.versionsPageSizeDefault);

  const keyset = cursor
    ? or(
        lt(entityVersions.versionNumber, cursor.versionNumber),
        and(
          eq(entityVersions.versionNumber, cursor.versionNumber),
          lt(entityVersions.id, cursor.id),
        ),
      )
    : undefined;

  // One shared scoped transaction for the whole read-only sequence, in the
  // same dependency order as before: entity (also the entity-level author
  // fallback), the version page, finalized edit sessions for that page
  // (version → author for v2+), the author users those two sources collect
  // (skipped when neither produced an id), and the page's file fields. All
  // reads are scoped by workspaceId/entityId directly, so one transaction is
  // semantically identical to the independent transactions this replaced,
  // while paying for a single `set_config`. The missing-entity 404 is
  // threaded out via `kind` instead of returning early from inside the tx.
  const reads = yield* Result.await(
    safeDb(async (tx) => {
      const entity = await tx.query.entities.findFirst({
        where: {
          id: { eq: entityId },
          workspaceId: { eq: workspaceId },
        },
        columns: {
          id: true,
          name: true,
          kind: true,
          createdBy: true,
          currentVersionId: true,
        },
      });

      if (!entity) {
        return { kind: "not-found" as const };
      }

      const rows = await tx
        .select({
          id: entityVersions.id,
          versionNumber: entityVersions.versionNumber,
          stamp: entityVersions.stamp,
          label: entityVersions.label,
          description: entityVersions.description,
          diffWordsAdded: entityVersions.diffWordsAdded,
          diffWordsRemoved: entityVersions.diffWordsRemoved,
          source: entityVersions.source,
          createdBy: entityVersions.createdBy,
          createdAt: entityVersions.createdAt,
        })
        .from(entityVersions)
        .where(
          and(
            eq(entityVersions.entityId, entityId),
            eq(entityVersions.workspaceId, workspaceId),
            isNull(entityVersions.deletedAt),
            keyset,
          ),
        )
        .orderBy(desc(entityVersions.versionNumber), desc(entityVersions.id))
        .limit(pageSize + 1);

      const hasOlder = rows.length > pageSize;
      const versions = rows.slice(0, pageSize);

      if (versions.length === 0) {
        return {
          kind: "ok" as const,
          entity,
          versions,
          hasOlder,
          sessionAuthorMap: new Map<string, string>(),
          userMap: new Map<
            string,
            { id: string; name: string; image: string | null }
          >(),
          versionFields: [],
          wordCountStates: new Map<
            SafeId<"entityVersion">,
            VersionWordCountState | null
          >(),
          uncounted: [],
        };
      }

      const pageVersionIds = versions.map((version) => version.id);

      // Get finalized sessions for this page to map version → author (for v2+).
      const sessions = await tx
        .select({
          finalizedVersionId: desktopEditSessions.finalizedVersionId,
          createdBy: desktopEditSessions.createdBy,
        })
        .from(desktopEditSessions)
        .where(
          and(
            eq(desktopEditSessions.entityId, entityId),
            eq(desktopEditSessions.workspaceId, workspaceId),
            eq(desktopEditSessions.status, "finalized"),
            inArray(desktopEditSessions.finalizedVersionId, pageVersionIds),
          ),
        );

      // Build session author lookup: versionId → userId
      const sessionAuthorMap = new Map<string, string>();
      for (const s of sessions) {
        if (s.finalizedVersionId) {
          sessionAuthorMap.set(s.finalizedVersionId, s.createdBy);
        }
      }

      // Collect all unique author user IDs.
      // Priority: version.createdBy > session author > entity.createdBy
      const authorUserIds = new Set<string>();
      for (const version of versions) {
        if (version.createdBy) {
          authorUserIds.add(version.createdBy);
        } else {
          const sessionAuthor = sessionAuthorMap.get(version.id);
          if (sessionAuthor) {
            authorUserIds.add(sessionAuthor);
          }
        }
      }
      if (entity.createdBy) {
        authorUserIds.add(entity.createdBy);
      }

      // Fetch all author user details in one query
      const authorUsers =
        authorUserIds.size > 0
          ? await tx.query.user.findMany({
              where: { id: { in: [...authorUserIds] } },
              columns: { id: true, name: true, image: true },
              limit: authorUserIds.size,
            })
          : [];

      const userMap = new Map(authorUsers.map((u) => [u.id, u]));

      // Fetch file fields for this page's versions, joined to entity_versions
      // and filtered to live (non-tombstoned) versions in the same query. The
      // pageVersionIds already come from the deletedAt-filtered list above, but
      // pinning the fields read to a live version too closes the same-tx window
      // where a version tombstoned mid-request could still surface its field
      // content here.
      const versionFields = await readVersionFileMetadata(tx, {
        workspaceId,
        pageVersionIds,
        filePropertyId,
        pageSize,
      });

      const wordCountStates = await readVersionWordCountStates(tx, {
        workspaceId,
        versionIds: pageVersionIds,
      });
      // The row past the page is the predecessor of the page's last version.
      const uncounted = await findUncountedVersions(tx, {
        entityId,
        workspaceId,
        versions: rows,
        states: wordCountStates,
      });

      return {
        kind: "ok" as const,
        entity,
        versions,
        hasOlder,
        sessionAuthorMap,
        userMap,
        versionFields,
        wordCountStates,
        uncounted,
      };
    }),
  );

  if (reads.kind === "not-found") {
    return Result.err(
      new HandlerError({ status: 404, message: "Entity not found" }),
    );
  }

  const {
    entity,
    versions,
    hasOlder,
    sessionAuthorMap,
    userMap,
    versionFields,
    wordCountStates,
    uncounted,
  } = reads;

  const oldest = versions.at(-1);
  const olderCursor =
    hasOlder && oldest
      ? encodeVersionCursor({
          versionNumber: oldest.versionNumber,
          id: oldest.id,
        })
      : null;

  if (versions.length === 0) {
    return Result.ok({
      entityId: entity.id,
      entityName: entity.name,
      kind: entity.kind,
      currentVersionId: entity.currentVersionId,
      versions: [],
      olderCursor,
    });
  }

  const requested = await requestUncountedVersions({
    safeDb,
    organizationId,
    requests: uncounted,
  });
  if (Result.isError(requested)) {
    captureError(
      requested.error,
      handlerErrorContext("versionWordCount.requestUncounted", { entityId }),
    );
  }
  const requestedIds = new Set(
    Result.isOk(requested)
      ? uncounted.map(({ entityVersionId }) => entityVersionId)
      : [],
  );
  const diffWordsState = (version: (typeof versions)[number]) => {
    if (version.diffWordsAdded !== null) {
      return "counted";
    }
    return requestedIds.has(version.id)
      ? "pending"
      : (wordCountStates.get(version.id) ?? null);
  };

  // One deterministic file per version; a selected property narrows that file.
  const versionFileMap = new Map<
    string,
    {
      fieldId: string;
      propertyId: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      /** Why some of the file's content was not scanned; empty when all was. */
      unscannedContent: UnscannedContentReason[];
    }
  >();

  for (const f of versionFields) {
    versionFileMap.set(f.entityVersionId, {
      fieldId: f.id,
      propertyId: f.propertyId,
      fileName: f.fileName,
      mimeType: f.mimeType,
      sizeBytes: f.sizeBytes,
      unscannedContent: unscannedContentReasons(f.scanWarnings),
    });
  }

  // Assemble response
  const versionsList = versions.map((version) => {
    const sessionAuthorId = sessionAuthorMap.get(version.id);
    const authorId = version.createdBy ?? sessionAuthorId ?? entity.createdBy;
    const authorUser = authorId ? userMap.get(authorId) : null;
    const file = versionFileMap.get(version.id) ?? null;

    return {
      id: version.id,
      versionNumber: version.versionNumber,
      stamp: version.stamp,
      label: version.label,
      description: version.description,
      diffWordsAdded: version.diffWordsAdded,
      diffWordsRemoved: version.diffWordsRemoved,
      diffWordsState: diffWordsState(version),
      sourceKind: version.source?.kind ?? null,
      importOrigin:
        version.source?.kind === "import"
          ? importOriginOf(version.source)
          : null,
      browserDownload:
        version.source?.kind === "browser-download"
          ? {
              sourceUrl: version.source.sourceUrl,
              pageUrl: version.source.pageUrl,
              downloadedAt: version.source.downloadedAt,
            }
          : null,
      createdAt: version.createdAt.toISOString(),
      author: authorUser
        ? { id: authorUser.id, name: authorUser.name, image: authorUser.image }
        : null,
      file,
    };
  });

  return Result.ok({
    entityId: entity.id,
    entityName: entity.name,
    kind: entity.kind,
    currentVersionId: entity.currentVersionId,
    versions: versionsList,
    olderCursor,
  });
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List one document's version history, newest first, with a before cursor " +
    "for older pages. Each version carries its number, stamp, label, " +
    "description, the words added and removed against its predecessor with " +
    "their state (counted, pending, failed when they could not be counted, " +
    "or null when there is nothing to count or the count is not asked for yet), its author, the file attached " +
    "to it, and, for a file imported from another " +
    "system, its importOrigin (source, id, original dates and author), and, " +
    "for a file the member's browser downloaded for a chat, its " +
    "browserDownload (the file's address, the page it came from when known, " +
    "and when it arrived); " +
    "tombstoned versions are left out. " +
    "The response also names the entity's current version.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "read_document" },
  access: "read",
  params: readVersionsParamsSchema,
  query: readVersionsQuerySchema,
} satisfies WorkspaceHandlerConfig;

const readVersions = createSafeHandler(
  config,
  async function* ({ safeDb, session, workspaceId, params, query }) {
    return yield* readVersionsHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      workspaceId,
      entityId: params.entityId,
      before: query.before,
      filePropertyId: query.filePropertyId,
    });
  },
);

export default readVersions;

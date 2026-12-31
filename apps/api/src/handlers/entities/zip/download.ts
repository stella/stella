import { Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";
import { streamWithConcurrency } from "@stll/concurrency";
import { createZipStream } from "@stll/docx-core/zip/stream";
import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";

import type { SafeDb } from "@/api/db/safe-db-types";
import { entities, entityVersions, fields } from "@/api/db/schema";
import {
  buildArchivePaths,
  groupFileContentsByEntityId,
  uniquePath,
} from "@/api/handlers/entities/zip-archive";
import type { ArchiveNode } from "@/api/handlers/entities/zip-archive";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/files/utils";
import { buildErrorManifest } from "@/api/lib/files/zip-error-manifest";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { getS3 } from "@/api/lib/s3";
import { brandPersistedEntityId } from "@/api/lib/safe-id-boundaries";
import {
  fileNameWithExtension,
  sanitizeFilename,
} from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { withTimeout } from "@/api/lib/with-timeout";

const downloadZipParamsSchema = workspaceParams({
  entityId: resourceIdSchema("entity"),
});

// At most this many files are fetched from S3 at once. Bounds the
// archive's memory footprint (≈ this many files) and the load on storage.
const FETCH_CONCURRENCY = 6;
const PRESIGN_TTL_SECONDS = 900;
const FETCH_TIMEOUT_MS = 30_000;
const ERROR_MANIFEST_NAME = "_DOWNLOAD ERRORS.txt";

type DownloadZipHandlerProps = {
  signal: AbortSignal;
  safeDb: SafeDb;
  entityId: SafeId<"entity">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
};

// A document descendant with an uploaded file, placed at `path`.
type ArchiveFile = {
  path: string;
  fileId: string;
  mimeType: string;
};

type FetchedFile =
  | { type: "file"; path: string; data: Uint8Array }
  | { type: "error"; path: string; fileId: string };

type FetchArchiveFileOptions = {
  file: ArchiveFile;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  signal: AbortSignal;
};

const fetchArchiveFile = async ({
  file,
  organizationId,
  workspaceId,
  signal: requestSignal,
}: FetchArchiveFileOptions): Promise<FetchedFile> => {
  const key = createFileKey({
    organizationId,
    workspaceId,
    fileId: file.fileId,
    mimeType: file.mimeType,
  });
  const presignedUrl = getS3().presign(key, {
    expiresIn: PRESIGN_TTL_SECONDS,
  });
  // A failed file becomes an entry in the archive's error manifest, so
  // the failure itself carries nothing further.
  const failed: FetchedFile = {
    type: "error",
    path: file.path,
    fileId: file.fileId,
  };
  const fetched = await Result.tryPromise(
    async () =>
      await withTimeout(
        async (signal): Promise<FetchedFile> => {
          const response = await fetchWithTimeout(presignedUrl, {
            timeout: { type: "headers", ms: FETCH_TIMEOUT_MS },
            signal,
          });
          if (!response.ok) {
            await response.body?.cancel();
            return failed;
          }
          const data = await readBodyWithIdleDeadline(response, {
            idleMs: FETCH_TIMEOUT_MS,
            maxBytes: FILE_SIZE_LIMIT_BYTES.document,
            signal,
          });
          return { type: "file", path: file.path, data };
        },
        {
          label: "ZIP entry storage read",
          timeoutMs: FETCH_TIMEOUT_MS,
          signal: requestSignal,
        },
      ),
  );
  return fetched.unwrapOr(failed);
};

/**
 * Collect every descendant of `parentId` with the fields needed to
 * rebuild the folder tree, in one recursive CTE.
 */
const collectDescendantsInTx = async (
  tx: Parameters<Parameters<SafeDb>[0]>[0],
  parentId: SafeId<"entity">,
  workspaceId: SafeId<"workspace">,
) =>
  await tx.execute<ArchiveNode>(sql`
    WITH RECURSIVE descendants AS (
      SELECT ${entities.id}, ${entities.parentId}, ${entities.kind}, ${entities.name}
      FROM ${entities}
      WHERE ${entities.parentId} = ${parentId}
        AND ${entities.workspaceId} = ${workspaceId}
      UNION ALL
      SELECT e.id, e.parent_id, e.kind, e.name
      FROM ${entities} e
      INNER JOIN descendants d ON e.parent_id = d.id
      WHERE e.workspace_id = ${workspaceId}
    )
    SELECT id, parent_id AS "parentId", kind, name FROM descendants
  `);

const ZIP_FETCH_KEY = "zip.archiveEntries";

const downloadZipHandler = async function* ({
  signal: requestSignal,
  safeDb,
  entityId,
  organizationId,
  workspaceId,
  recordAuditEvent,
}: DownloadZipHandlerProps) {
  const folder = yield* Result.await(
    safeDb(async (tx) => {
      const folderRows = await tx
        .select({ id: entities.id, kind: entities.kind, name: entities.name })
        .from(entities)
        .where(
          and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
        )
        .limit(1);
      const f = folderRows.at(0);
      if (!f || f.kind !== "folder") {
        return f ?? null;
      }
      // Audit the download grant in the same tx as the lookup so the
      // record exists whether or not streaming later succeeds.
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: entityId,
        metadata: {
          archiveType: "zip",
          rootFolderName: f.name,
        },
      });
      return f;
    }),
  );

  if (!folder) {
    return Result.err(
      new HandlerError({ status: 404, message: "Folder not found" }),
    );
  }

  if (folder.kind !== "folder") {
    return Result.err(
      new HandlerError({ status: 400, message: "Entity is not a folder" }),
    );
  }

  const { descendants, uploadedFiles } = yield* Result.await(
    safeDb(async (tx) => {
      const nodes = await collectDescendantsInTx(tx, entityId, workspaceId);
      if (nodes.length === 0) {
        return { descendants: nodes, uploadedFiles: [] };
      }
      const descendantIds = nodes.map((node) =>
        brandPersistedEntityId(node.id),
      );
      const fieldRows = await tx
        .select({
          entityId: entityVersions.entityId,
          fileId: sql<string | null>`${fields.content}->>'id'`,
          fileName: sql<string | null>`${fields.content}->>'fileName'`,
          mimeType: sql<string | null>`${fields.content}->>'mimeType'`,
        })
        .from(fields)
        .innerJoin(
          entityVersions,
          eq(fields.entityVersionId, entityVersions.id),
        )
        .innerJoin(
          entities,
          and(
            eq(entityVersions.entityId, entities.id),
            eq(entityVersions.id, entities.currentVersionId),
            eq(entities.workspaceId, workspaceId),
          ),
        )
        .where(
          and(
            inArray(entityVersions.entityId, descendantIds),
            sql`${fields.content}->>'type' = 'file'`,
          ),
        );
      return {
        descendants: nodes,
        uploadedFiles: fieldRows.flatMap((row) =>
          row.fileId !== null && row.fileName !== null && row.mimeType !== null
            ? [
                {
                  entityId: String(row.entityId),
                  content: {
                    fileId: row.fileId,
                    fileName: row.fileName,
                    mimeType: row.mimeType,
                  },
                },
              ]
            : [],
        ),
      };
    }),
  );
  const fileContentsByEntityId = groupFileContentsByEntityId(uploadedFiles);

  // Rebuild the tree → archive paths, rooted at the folder's own name.
  const rootId = String(entityId);
  const paths = buildArchivePaths({
    rootId,
    rootName: folder.name,
    nodes: descendants,
  });
  const rootPath = paths.get(rootId) ?? sanitizeFilename(folder.name);
  const zipFileName = fileNameWithExtension({
    name: folder.name,
    extension: ".zip",
  });

  // Every folder becomes a directory entry, so empty folders survive.
  const folderPaths = [rootPath];
  for (const node of descendants) {
    if (node.kind !== "folder") {
      continue;
    }
    const path = paths.get(node.id);
    if (path !== undefined) {
      folderPaths.push(path);
    }
  }
  folderPaths.sort();

  // Order files, then de-duplicate, so the archive is deterministic
  // regardless of the recursive CTE's row order.
  const rawFiles = descendants.flatMap((node) => {
    const contents = fileContentsByEntityId.get(node.id);
    if (contents === undefined) {
      return [];
    }
    const directory = paths.get(node.parentId) ?? rootPath;
    return contents.map((content) => ({
      rawPath: `${directory}/${sanitizeFilename(content.fileName)}`,
      fileId: content.fileId,
      mimeType: content.mimeType,
    }));
  });
  rawFiles.sort(
    (a, b) =>
      compareCodeUnit(a.rawPath, b.rawPath) ||
      compareCodeUnit(a.fileId, b.fileId),
  );

  // A file and a folder of one name cannot be unpacked side by side.
  const seenPaths = new Set(folderPaths);
  const files: ArchiveFile[] = rawFiles.map((file) => ({
    path: uniquePath(seenPaths, file.rawPath),
    fileId: file.fileId,
    mimeType: file.mimeType,
  }));

  // --- Everything below runs lazily, as the response stream is consumed.

  const archiveEntries = async function* () {
    for (const folderPath of folderPaths) {
      yield { path: `${folderPath}/` };
    }

    const failedPaths: string[] = [];
    const failedFileIds: string[] = [];
    for await (const result of streamWithConcurrency({
      items: files,
      limit: FETCH_CONCURRENCY,
      operation: async (file) =>
        await fetchArchiveFile({
          file,
          organizationId,
          workspaceId,
          signal: requestSignal,
        }),
    })) {
      if (result.type === "error") {
        failedPaths.push(result.path);
        failedFileIds.push(result.fileId);
        continue;
      }
      yield { path: result.path, data: result.data };
    }

    // Report missing entries in the archive and capture only their IDs.
    if (failedPaths.length > 0) {
      const message = `${failedPaths.length} file(s) failed to fetch from S3`;
      const error = new Error(message);
      const context = { entityId, fileIds: failedFileIds.join(",") };
      captureError(error, handlerErrorContext(ZIP_FETCH_KEY, context));
      yield {
        path: uniquePath(seenPaths, `${rootPath}/${ERROR_MANIFEST_NAME}`),
        data: buildErrorManifest(failedPaths),
      };
    }
  };

  return Result.ok(
    secureDocumentResponse({
      body: createZipStream(archiveEntries()),
      contentType: "application/zip",
      disposition: "attachment",
      fileName: zipFileName,
    }),
  );
};

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  description:
    "Stream one folder of a matter, with every descendant folder and every " +
    "document file below it, as a ZIP archive named after the folder. Empty " +
    "folders are kept as directory entries and colliding file names are " +
    "de-duplicated. Files that could not be fetched from storage do not fail " +
    "the download: they are listed in a notice file inside the archive. " +
    "Refused when the entity is not a folder; the grant is recorded in the " +
    "audit trail.",
  permissions: { workspace: ["read"] },
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "document_processing",
    consumesServices: false,
  },
  access: "read",
  transport: {
    type: "file-response",
    response: { mediaTypes: ["application/zip"] as const },
    alternative: {
      type: "none",
      reason:
        "no capability hands out stored file bytes or a download URL; the folder listing is reachable via entities.files.list, the contents are not",
    },
  },
  params: downloadZipParamsSchema,
} satisfies WorkspaceHandlerConfig;

const downloadZip = createSafeHandler(
  config,
  async function* ({
    safeDb,
    session,
    workspaceId,
    params,
    recordAuditEvent,
    request,
  }) {
    return yield* downloadZipHandler({
      signal: request.signal,
      safeDb,
      entityId: params.entityId,
      organizationId: session.activeOrganizationId,
      workspaceId,
      recordAuditEvent,
    });
  },
);

export default downloadZip;

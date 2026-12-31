import { panic, Result } from "better-result";
import { and, desc, eq, lt } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";

import { member, user } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db";
import { templateVersions } from "@/api/db/schema";
import { status } from "@/api/http/status";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import { extractDocxDocument } from "@/api/lib/docx/extract-text";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { describeFileDelivery } from "@/api/lib/file-delivery/delivery";
import { fileDeliveryOutputAliases } from "@/api/lib/file-delivery/output-aliases";
import { storedKeyForOrganization } from "@/api/lib/file-key";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { readDownloadFileMetadata } from "@/api/lib/files/existing-object";
import { LIMITS } from "@/api/lib/limits";
import type { RequestBudget } from "@/api/lib/load/request-budget";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import type { SignedDownloadSource } from "@/api/lib/s3-presign";
import {
  readStoredTemplateFile,
  STORED_TEMPLATE_FILE_COLUMNS,
} from "@/api/lib/templates/stored-template-file";

/** Presigned download URLs expire after 15 minutes, matching every
 *  other read path (`templates/get.ts`, `files/read-by-id.ts`). */
const PRESIGN_EXPIRES_IN = 900;

export const TEMPLATE_VERSIONS_PAGE_SIZE_DEFAULT = 20;

// ── Helpers ──────────────────────────────────────────

const verifyTemplateOwnership = async (
  scopedDb: ScopedDb,
  templateId: SafeId<"template">,
  organizationId: SafeId<"organization">,
) => {
  const template = await scopedDb((tx) =>
    tx.query.templates.findFirst({
      where: { id: { eq: templateId }, organizationId: { eq: organizationId } },
      columns: { id: true },
    }),
  );

  return template;
};

const encodeVersionCursor = (version: number): string =>
  encodePaginationCursor([version]);

const decodeVersionCursor = (cursor: string): number | null => {
  const parts = decodePaginationCursor(cursor);
  const version = parts?.at(0);
  return typeof version === "number" && Number.isInteger(version) && version > 0
    ? version
    : null;
};

// ── List versions ────────────────────────────────────

type ListVersionsProps = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  cursor: string | undefined;
  limit: number;
};

export const listTemplateVersionsHandler = async ({
  scopedDb,
  organizationId,
  templateId,
  cursor,
  limit: requestedLimit,
}: ListVersionsProps) => {
  const limit = normalizeTenantPageLimit(requestedLimit);
  const template = await verifyTemplateOwnership(
    scopedDb,
    templateId,
    organizationId,
  );

  if (!template) {
    return status(404, {
      message: "Template not found",
    });
  }

  const cursorVersion =
    cursor === undefined ? null : decodeVersionCursor(cursor);
  if (cursor !== undefined && cursorVersion === null) {
    return status(400, {
      message: "Invalid cursor",
    });
  }

  const conditions = [eq(templateVersions.templateId, templateId)];
  if (cursorVersion !== null) {
    conditions.push(lt(templateVersions.version, cursorVersion));
  }

  // Author resolves through the org membership so names of users
  // outside the organization never leak; versions saved by departed
  // members simply show no author.
  const rows = await scopedDb((tx) =>
    tx
      .select({
        id: templateVersions.id,
        version: templateVersions.version,
        fieldCount: templateVersions.fieldCount,
        createdAt: templateVersions.createdAt,
        authorName: user.name,
        authorImage: user.image,
      })
      .from(templateVersions)
      .leftJoin(
        member,
        and(
          eq(member.userId, templateVersions.createdBy),
          eq(member.organizationId, organizationId),
        ),
      )
      .leftJoin(user, eq(user.id, member.userId))
      .where(allOf(conditions))
      .orderBy(desc(templateVersions.version))
      .limit(limit + 1),
  );

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) => encodeVersionCursor(item.version),
  });

  return {
    items: page.items.map((row) => ({
      id: row.id,
      version: row.version,
      fieldCount: row.fieldCount,
      createdAt: row.createdAt,
      author:
        row.authorName === null
          ? null
          : { name: row.authorName, image: row.authorImage },
    })),
    nextCursor: page.nextCursor,
    limit: page.limit,
  };
};

// ── Get version ──────────────────────────────────────

type GetVersionProps = {
  signal: AbortSignal;
  userId: SafeId<"user">;
  source: SignedDownloadSource;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  versionId: SafeId<"templateVersion">;
  recordAuditEvent: AuditRecorder;
};

export const getTemplateVersionHandler = async ({
  signal,
  userId,
  source,
  scopedDb,
  organizationId,
  templateId,
  versionId,
  recordAuditEvent,
}: GetVersionProps) => {
  const result = await scopedDb(async (tx) => {
    const template = await tx.query.templates.findFirst({
      where: { id: { eq: templateId }, organizationId: { eq: organizationId } },
      columns: { id: true, fileName: true },
    });

    if (!template) {
      return { type: "template-not-found" as const };
    }

    const version = await tx.query.templateVersions.findFirst({
      where: { id: { eq: versionId }, templateId: { eq: templateId } },
      columns: {
        id: true,
        version: true,
        s3Key: true,
        fieldCount: true,
        createdAt: true,
      },
    });

    if (!version) {
      return { type: "version-not-found" as const };
    }
    const s3Key = storedKeyForOrganization(version.s3Key, organizationId);
    if (s3Key === null) {
      return { type: "version-not-found" as const };
    }

    const signedUrl = await auditedPresignDownload({
      readSessionAuthority: ownerSyntheticSessionAuthorityReader,
      tx,
      recordAuditEvent,
      resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
      resourceId: templateId,
      userId,
      source,
      s3Key,
      expiresInSeconds: PRESIGN_EXPIRES_IN,
      fileName: template.fileName,
      organizationId,
      metadata: { versionId: version.id, version: version.version },
    });

    return {
      type: "found" as const,
      id: version.id,
      version: version.version,
      fieldCount: version.fieldCount,
      createdAt: version.createdAt,
      signedUrl,
      fileName: template.fileName,
      s3Key,
    };
  });

  switch (result.type) {
    case "found": {
      const metadata = await readDownloadFileMetadata({
        key: result.s3Key,
        signal,
        message: "Failed to verify the template version file.",
      });
      if (Result.isError(metadata)) {
        return metadata.error;
      }
      if (metadata.value === null) {
        return status(404, { message: "Version file not found" });
      }
      const described = await describeFileDelivery({
        ...metadata.value,
        fileName: result.fileName,
        contentType: DOCX_MIME_TYPE,
        downloadUrl: result.signedUrl,
        owner: {
          organizationId,
          userId,
          source: {
            type: "stored",
            workspaceId: null,
            requiredWorkspaceIds: [],
            key: result.s3Key,
            keyspace: "tenant",
          },
        },
        expiresAt: Temporal.Now.instant()
          .add({ seconds: PRESIGN_EXPIRES_IN })
          .toString(),
      });
      if (Result.isError(described)) {
        return described.error;
      }
      const download = described.value;
      return {
        id: result.id,
        version: result.version,
        fieldCount: result.fieldCount,
        createdAt: result.createdAt,
        download,
        ...fileDeliveryOutputAliases.downloadUrl.project(download),
      };
    }
    case "template-not-found":
      return status(404, { message: "Template not found" });
    case "version-not-found":
      return status(404, { message: "Version not found" });
    default: {
      result satisfies never;
      return panic(`Unhandled result: ${String(result)}`);
    }
  }
};

// ── Diff sources ─────────────────────────────────────

type TemplateVersionDiffSources =
  | { type: "not-found" }
  | { type: "unreadable"; error: HandlerError<404 | 422 | 500 | 503> }
  | { type: "ok"; prevText: string; currentText: string };

type DiffSourcesProps = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  versionId: SafeId<"templateVersion">;
  budget?: RequestBudget | undefined;
};

const extractDocxText = async (
  file: ScannedFile,
  options: {
    readonly signal?: AbortSignal | undefined;
    readonly deadlineAtMs: number;
  },
): Promise<string> => {
  const extracted = await extractDocxDocument(file, options);
  return extracted.paragraphs.map((p) => p.text).join("\n");
};

/**
 * Resolve a version and its predecessor to plain text for diffing.
 * Ownership is checked here so diff/summarize endpoints never touch
 * S3 content the caller's organization does not own. The first
 * version of a template diffs against the empty document.
 */
export const loadTemplateVersionDiffSources = async ({
  scopedDb,
  organizationId,
  templateId,
  versionId,
  budget,
}: DiffSourcesProps): Promise<TemplateVersionDiffSources> => {
  const loaded = await scopedDb(async (tx) => {
    const template = await tx.query.templates.findFirst({
      where: {
        id: { eq: templateId },
        organizationId: { eq: organizationId },
      },
      columns: { id: true },
    });
    if (!template) {
      return null;
    }

    const version = await tx.query.templateVersions.findFirst({
      where: { id: { eq: versionId }, templateId: { eq: templateId } },
      columns: { ...STORED_TEMPLATE_FILE_COLUMNS, version: true },
    });
    if (!version) {
      return null;
    }

    const previous = await tx
      .select({
        s3Key: templateVersions.s3Key,
        scanState: templateVersions.scanState,
      })
      .from(templateVersions)
      .where(
        and(
          eq(templateVersions.templateId, templateId),
          lt(templateVersions.version, version.version),
        ),
      )
      .orderBy(desc(templateVersions.version))
      .limit(1);

    return { version, previousRow: previous.at(0) ?? null };
  });

  if (loaded === null) {
    return { type: "not-found" };
  }
  const { version, previousRow } = loaded;

  const safeDb = safeDbFromScoped(scopedDb);
  const [currentFile, prevFile] = await Promise.all([
    readStoredTemplateFile({
      safeDb,
      organizationId,
      row: version,
      signal: budget?.signal,
    }),
    previousRow === null
      ? Promise.resolve(null)
      : readStoredTemplateFile({
          safeDb,
          organizationId,
          row: previousRow,
          signal: budget?.signal,
        }),
  ]);
  if (Result.isError(currentFile)) {
    return { type: "unreadable", error: currentFile.error };
  }
  if (prevFile !== null && Result.isError(prevFile)) {
    return { type: "unreadable", error: prevFile.error };
  }

  let sharedDeadlineAtMs: number;
  if (budget === undefined) {
    sharedDeadlineAtMs =
      performance.now() + LIMITS.docxLightInteractiveTotalDeadlineMs;
  } else {
    const remaining = budget.remaining();
    if (Result.isError(remaining)) {
      return { type: "unreadable", error: remaining.error };
    }
    sharedDeadlineAtMs = performance.now() + remaining.value;
  }

  const parseOptions = {
    signal: budget?.signal,
    deadlineAtMs: sharedDeadlineAtMs,
  };
  const currentText = await extractDocxText(currentFile.value, parseOptions);
  const prevText =
    prevFile === null
      ? ""
      : await extractDocxText(prevFile.value, parseOptions);

  return { type: "ok", prevText, currentText };
};

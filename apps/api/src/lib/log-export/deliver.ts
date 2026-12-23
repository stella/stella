import { Result } from "better-result";

import { classifyFailure } from "@stll/errors";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { AUDIT_RESOURCE_TYPE, AuditRecorder } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuditLogWalk } from "@/api/lib/db/read-all-pages";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { DOCUMENT_BYTES_ADMISSION } from "@/api/lib/load/document-bytes-admission";
import { openS3StreamingUpload } from "@/api/lib/s3";
import type { S3StreamingUpload } from "@/api/lib/s3";
import { callerDownloadSource } from "@/api/lib/s3-presign";
import { STREAMING_UPLOAD_PART_BYTES } from "@/api/lib/s3/multipart-sink";

const LOG_EXPORT_URL_TTL_SECONDS = 300;

export type LogExportError = HandlerError | SafeDbError;

/** What a test puts in place of storage and the clock. */
export type LogExportDependencies = {
  openUpload?: typeof openS3StreamingUpload;
  signDownload?: NonNullable<
    Parameters<typeof auditedPresignDownload>[0]["signDownload"]
  >;
  /** Milliseconds of a clock that never goes back. */
  monotonic?: () => number;
};

type LogExportPages<TRow> = {
  onPage: (rows: readonly TRow[]) => Promise<Result<void, LogExportError>>;
  mayContinue: () => boolean;
};

type DeliverLogExportOptions<TRow> = {
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
  organizationId: SafeId<"organization">;
  /** The matter whose log this is, or null for the organization's. */
  workspaceId: SafeId<"workspace"> | null;
  userId: SafeId<"user">;
  session: { readonly id: string | null };
  resource: {
    resourceType:
      | typeof AUDIT_RESOURCE_TYPE.AUDIT_LOG
      | typeof AUDIT_RESOURCE_TYPE.WORKSPACE;
    resourceId: string;
  };
  content: "audit_log" | "matter_activity";
  format: "csv" | "json";
  /** Which file of the export this is, counted from 1. */
  part: number;
  file: {
    contentType: string;
    opening: string;
    /** The rows as text; `offset` counts the rows already in the file. */
    page: (rows: readonly TRow[], offset: number) => string;
    closing: string;
  };
  /** Walks the entries with `walkAuditLogPages`. */
  walk: (
    pages: LogExportPages<TRow>,
  ) => Promise<Result<AuditLogWalk, LogExportError>>;
  /** Whether the person may still read this log, asked as the link is given. */
  mayReceive: (tx: Transaction) => Promise<boolean>;
  dependencies: LogExportDependencies;
};

const FILE_BASE_NAME = {
  audit_log: "audit-logs",
  matter_activity: "matter-activity",
} as const satisfies Record<
  DeliverLogExportOptions<unknown>["content"],
  string
>;

const storing = async (
  write: () => Promise<void>,
): Promise<Result<void, HandlerError>> =>
  await Result.tryPromise({
    try: write,
    catch: (cause) =>
      classifyFailure(
        new HandlerError({
          status: 502,
          code: "internal_error",
          message: "The export could not be stored.",
          hint: "Repeat the export in a moment.",
          cause,
        }),
        "tagged_failure",
      ),
  });

const writeFile = async <TRow>(
  upload: S3StreamingUpload,
  {
    file,
    monotonic,
    walk,
  }: Pick<DeliverLogExportOptions<TRow>, "file" | "walk"> & {
    monotonic: () => number;
  },
): Promise<Result<AuditLogWalk, LogExportError>> => {
  const encoder = new TextEncoder();
  const write = async (text: string) =>
    await storing(async () => await upload.write(encoder.encode(text)));
  const opened = await write(file.opening);
  if (Result.isError(opened)) {
    return Result.err(opened.error);
  }
  const startedAt = monotonic();
  let offset = 0;
  const walked = await walk({
    onPage: async (rows) => {
      const text = file.page(rows, offset);
      offset += rows.length;
      return await write(text);
    },
    mayContinue: () => monotonic() - startedAt < LIMITS.logExportReadBudgetMs,
  });
  if (Result.isError(walked)) {
    return walked;
  }
  const closed = await write(file.closing);
  if (Result.isError(closed)) {
    return Result.err(closed.error);
  }
  // The object exists only from here on: a walk that failed leaves none, and
  // the bucket lifecycle removes the parts it uploaded.
  const stored = await storing(async () => await upload.end());
  return stored.map(() => walked.value);
};

/**
 * Writes one file of a log export to temporary storage page by page, and
 * answers with a short-lived link to it, the entries it holds and where the
 * next file goes on. The start and the delivery are separate audit events; the
 * second carries the count and is recorded only for a file that was stored.
 */
export async function* deliverLogExport<TRow>({
  safeDb,
  recordAuditEvent,
  organizationId,
  workspaceId,
  userId,
  session,
  resource,
  content,
  format,
  part,
  file,
  walk,
  mayReceive,
  dependencies: {
    openUpload,
    monotonic = () => performance.now(),
    signDownload,
  },
}: DeliverLogExportOptions<TRow>) {
  const release = await DOCUMENT_BYTES_ADMISSION.acquire(
    LIMITS.logExportBytesInFlight,
    LIMITS.documentBytesAdmissionWaitMs,
  );
  if (release === null) {
    return Result.err(
      new HandlerError({
        status: 429,
        code: "rate_limited",
        message: "Exports are busy.",
        hint: "Repeat the export in a moment.",
        retryAfterMs: LIMITS.documentBytesAdmissionWaitMs,
        retryable: true,
      }),
    );
  }
  try {
    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.ACCESS,
          ...resource,
          metadata: { content, format, part, export: "started" },
        });
      }),
    );
    const scope =
      workspaceId === null
        ? organizationId
        : `${organizationId}/${workspaceId}`;
    const key = `exports/${scope}/logs/${Bun.randomUUIDv7()}.${format}`;
    const object = {
      key,
      contentType: file.contentType,
      partBytes: STREAMING_UPLOAD_PART_BYTES,
      ownership: { type: "lifecycle-prefix", prefix: "exports/" },
    } as const;
    const upload = openUpload?.(object) ?? openS3StreamingUpload(object);
    const { rowCount, nextCursor } = yield* Result.await(
      writeFile(upload, { file, monotonic, walk }),
    );
    const fileName =
      part === 1 && nextCursor === null
        ? `${FILE_BASE_NAME[content]}.${format}`
        : `${FILE_BASE_NAME[content]}-${String(part)}.${format}`;
    const downloadUrl = yield* Result.await(
      safeDb(async (tx) =>
        (await mayReceive(tx))
          ? await auditedPresignDownload({
              readSessionAuthority: ownerSyntheticSessionAuthorityReader,
              tx,
              recordAuditEvent,
              ...resource,
              userId,
              source: callerDownloadSource(session),
              s3Key: key,
              s3Keyspace: "exports",
              expiresInSeconds: LOG_EXPORT_URL_TTL_SECONDS,
              fileName,
              organizationId,
              workspaceId,
              metadata: { content, format, part, rowCount },
              ...(signDownload === undefined ? {} : { signDownload }),
            })
          : null,
      ),
    );
    if (downloadUrl === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Export unavailable",
        }),
      );
    }
    return Result.ok({ downloadUrl, fileName, rowCount, nextCursor });
  } finally {
    release();
  }
}

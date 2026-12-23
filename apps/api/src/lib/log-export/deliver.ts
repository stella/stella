import { Result } from "better-result";

import { classifyFailure } from "@stll/errors";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { SafeHandlerGenerator } from "@/api/lib/api-handlers";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { AUDIT_RESOURCE_TYPE, AuditRecorder } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuditLogWalk } from "@/api/lib/db/read-all-pages";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { callerAbortRefusal } from "@/api/lib/errors/request-abort";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { DOCUMENT_BYTES_ADMISSION } from "@/api/lib/load/document-bytes-admission";
import { withLogExportTurn } from "@/api/lib/log-export/turn";
import { openS3StreamingUpload } from "@/api/lib/s3";
import type { S3StreamingUpload } from "@/api/lib/s3";
import { callerDownloadSource } from "@/api/lib/s3-presign";
import { STREAMING_UPLOAD_PART_BYTES } from "@/api/lib/s3/multipart-sink";

/** The person may save each file of a long export again once the last is there. */
const LOG_EXPORT_URL_TTL_SECONDS = 15 * 60;

export type LogExportError = ActionAdmissionError | HandlerError | SafeDbError;

type LogExportFile = {
  downloadUrl: string;
  fileName: string;
  rowCount: number;
  nextCursor: string | null;
};

/** What a test puts in place of storage, the shared turn and the clock. */
export type LogExportDependencies = {
  openUpload?: typeof openS3StreamingUpload;
  signDownload?: NonNullable<
    Parameters<typeof auditedPresignDownload>[0]["signDownload"]
  >;
  /** Milliseconds of a clock that never goes back. */
  monotonic?: () => number;
  withTurn?: typeof withLogExportTurn;
};

/** Runs one read in a transaction of its own. */
export type LogExportReader = <T>(
  read: (tx: Transaction) => Promise<T>,
) => Promise<Result<T, LogExportError>>;

type LogExportPages<TRow> = {
  /** Refuses the read once the person may no longer read this log. */
  safeDb: LogExportReader;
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
  /** Whether the person may still read this log, asked with every page. */
  mayRead: (tx: Transaction) => Promise<boolean>;
  /** Whether the person may still read all the file holds, asked before the
   *  file is stored and again as its link is given. */
  mayReceive: (tx: Transaction) => Promise<boolean>;
  /** Aborted when nobody waits for the file any more. */
  signal: AbortSignal;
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

/** The same answer for a log that is not there and one the person may not read. */
const unavailable = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "Export unavailable",
  });

type WriteFileOptions<TRow> = Pick<
  DeliverLogExportOptions<TRow>,
  "file" | "mayRead" | "mayReceive" | "safeDb" | "signal" | "walk"
> & {
  upload: S3StreamingUpload;
  monotonic: () => number;
  /** Aborted when another export may have begun. */
  turn: AbortSignal;
};

const writeFile = async <TRow>({
  file,
  mayRead,
  mayReceive,
  monotonic,
  safeDb,
  signal,
  turn,
  upload,
  walk,
}: WriteFileOptions<TRow>): Promise<Result<AuditLogWalk, LogExportError>> => {
  const encoder = new TextEncoder();
  const write = async (text: string) =>
    await storing(async () => await upload.write(encoder.encode(text)));
  const readWhile =
    (allowed: (tx: Transaction) => Promise<boolean>): LogExportReader =>
    async (read) => {
      if (signal.aborted) {
        return Result.err(callerAbortRefusal(signal.reason));
      }
      const outcome = await safeDb(async (tx) =>
        (await allowed(tx))
          ? ({ type: "read", value: await read(tx) } as const)
          : ({ type: "refused" } as const),
      );
      if (Result.isError(outcome)) {
        return Result.err(outcome.error);
      }
      return outcome.value.type === "read"
        ? Result.ok(outcome.value.value)
        : Result.err(unavailable());
    };
  const opened = await write(file.opening);
  if (Result.isError(opened)) {
    return Result.err(opened.error);
  }
  const startedAt = monotonic();
  let offset = 0;
  const walked = await walk({
    safeDb: readWhile(mayRead),
    onPage: async (rows) => {
      const text = file.page(rows, offset);
      offset += rows.length;
      return await write(text);
    },
    mayContinue: () =>
      !turn.aborted && monotonic() - startedAt < LIMITS.logExportReadBudgetMs,
  });
  if (Result.isError(walked)) {
    return walked;
  }
  const closed = await write(file.closing);
  if (Result.isError(closed)) {
    return Result.err(closed.error);
  }
  // The object exists only once the upload ends: a walk that failed or a
  // person who lost access leaves none, and the bucket lifecycle removes the
  // parts. The API role cannot delete under `exports/`, so an object stored
  // before access ends stays without a link until the lifecycle rule removes
  // it after 7 days.
  const admitted = await readWhile(mayReceive)(
    async () => await Promise.resolve(),
  );
  if (Result.isError(admitted)) {
    return Result.err(admitted.error);
  }
  const stored = await storing(async () => await upload.end());
  return stored.map(() => walked.value);
};

const busy = (message: string, retryAfterMs: number) =>
  new HandlerError({
    status: 429,
    code: "rate_limited",
    message,
    hint: "Repeat the export in a moment.",
    retryAfterMs,
    retryable: true,
  });

const turnFailure = (cause: unknown): LogExportError => {
  if (!ActionAdmissionError.is(cause)) {
    return classifyFailure(
      new HandlerError({
        status: 500,
        code: "internal_error",
        message: "The export could not be written.",
        cause,
      }),
      "tagged_failure",
    );
  }
  return cause.retryAfterMs === undefined
    ? cause
    : busy("Another export is still running.", cause.retryAfterMs);
};

async function* writeAndSign<TRow>(
  {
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
    mayRead,
    mayReceive,
    signal,
    dependencies: {
      openUpload,
      monotonic = () => performance.now(),
      signDownload,
    },
  }: DeliverLogExportOptions<TRow>,
  turn: AbortSignal,
): SafeHandlerGenerator<LogExportFile> {
  const release = await DOCUMENT_BYTES_ADMISSION.acquire(
    LIMITS.logExportBytesInFlight,
    LIMITS.documentBytesAdmissionWaitMs,
    signal,
  );
  if (signal.aborted) {
    release?.();
    return Result.err(callerAbortRefusal(signal.reason));
  }
  if (release === null) {
    return Result.err(
      busy("Exports are busy.", LIMITS.documentBytesAdmissionWaitMs),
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
      writeFile({
        file,
        mayRead,
        mayReceive,
        monotonic,
        safeDb,
        signal,
        turn,
        upload,
        walk,
      }),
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
      return Result.err(unavailable());
    }
    return Result.ok({ downloadUrl, fileName, rowCount, nextCursor });
  } finally {
    release();
  }
}

/**
 * Writes one file of a log export to temporary storage page by page, and
 * answers with a short-lived link to it, the entries it holds and where the
 * next file goes on. The start and the delivery are separate audit events; the
 * second carries the count and is recorded only for a file that was stored.
 */
export async function* deliverLogExport<TRow>(
  options: DeliverLogExportOptions<TRow>,
): SafeHandlerGenerator<LogExportFile> {
  const {
    organizationId,
    userId,
    dependencies: { withTurn = withLogExportTurn },
  } = options;
  const outcome = await withTurn({
    organizationId,
    userId,
    run: async (turn) => await Result.gen(() => writeAndSign(options, turn)),
  });
  const written = yield* outcome.mapError(turnFailure);
  return Result.ok(yield* written);
}

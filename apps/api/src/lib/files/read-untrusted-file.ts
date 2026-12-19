import type { Result } from "better-result";

import { SubprocessError } from "@/api/lib/errors/tagged-errors";

import type { ScannedFile } from "../file-scan/scanned-file";
import { PDF_WORKER_PARSE_ERROR_EXIT_CODE } from "./pdf-worker-protocol";

/** The memory one reading worker may hold. */
const READ_WORKER_RSS_BYTES = 512 * 1024 * 1024;

type ReadWorkerOptions = { signal: AbortSignal; maxRssBytes: number };

export type UntrustedFileRead<T> =
  | { status: "read"; value: T }
  /** The server had no capacity yet; the file is fine. */
  | { status: "deferred"; reason: "busy" | "memory"; retryAfterMs: number }
  | {
      status: "failed";
      stage: "scan" | "read";
      /** Whether the file itself was refused, which a retry never changes. */
      isFinal: boolean;
    };

type ReadUntrustedFileOptions<T> = {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
  /** Names the work in the pool's metrics. */
  kind: string;
  read: (
    file: ScannedFile,
    worker: ReadWorkerOptions,
  ) => Promise<Result<T, unknown>>;
};

/**
 * Reads a file nobody vouches for: scanned first, then read in a worker the
 * server has room for.
 */
export const readUntrustedFile = async <T>({
  bytes,
  mimeType,
  fileName,
  kind,
  read,
}: ReadUntrustedFileOptions<T>): Promise<UntrustedFileRead<T>> => {
  const { FileScanRejectedError, scanUpload } =
    await import("@/api/lib/file-scan/scan-upload");
  // Loaded on use, like the scan: admission reads the server environment.
  const { admitWork, WorkRefusal } =
    await import("@/api/lib/load/work-admission");
  const refused = (
    error: unknown,
    stage: "scan" | "read",
  ): UntrustedFileRead<T> =>
    WorkRefusal.is(error) && error.reason !== "aborted"
      ? {
          status: "deferred",
          reason: error.reason,
          retryAfterMs: error.retryAfterMs,
        }
      : { status: "failed", stage, isFinal: false };

  const scanned = await scanUpload({
    bytes,
    declaredMimeType: mimeType,
    fileName,
  });
  if (scanned.isErr()) {
    return FileScanRejectedError.is(scanned.error)
      ? { status: "failed", stage: "scan", isFinal: true }
      : refused(scanned.error.cause, "scan");
  }
  const worked = await admitWork({
    pool: "heavy-sidecar",
    kind,
    bytes: bytes.byteLength,
    run: async ({ signal }) =>
      await read(scanned.value, {
        signal,
        maxRssBytes: READ_WORKER_RSS_BYTES,
      }),
  });
  if (worked.isErr()) {
    return refused(worked.error, "read");
  }
  if (worked.value.isErr()) {
    const { error } = worked.value;
    return {
      status: "failed",
      stage: "read",
      isFinal:
        SubprocessError.is(error) &&
        error.exitCode === PDF_WORKER_PARSE_ERROR_EXIT_CODE,
    };
  }
  return { status: "read", value: worked.value.value };
};

import { Result, TaggedError } from "better-result";

import type { RecordingPiece, RecordingRefusal } from "@stll/recording-wasm";

import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";

import type {
  RecordingReaderMessage,
  RecordingReaderReply,
} from "./recording-reader-protocol";

/**
 * The reader's worker thread failed or stopped without answering: a fault of
 * this service, not a verdict on the recording. `code` names how it ended
 * (`exit_1`, `worker_error`) for the failure log, which keeps no message.
 */
export class RecordingReaderWorkerError extends TaggedError(
  "RecordingReaderWorkerError",
)<{
  message: string;
  code: string;
  cause?: unknown;
}> {}

export type RecordingReaderFailure =
  RecordingRefusal | RecordingReaderWorkerError;

export type RecordingReader = {
  durationMs: number | null;
  next: () => Promise<Result<RecordingPiece | null, RecordingReaderFailure>>;
  close: () => Promise<void>;
};

const workerFailure = (cause: unknown): RecordingReaderWorkerError =>
  cause instanceof RecordingReaderWorkerError
    ? cause
    : new RecordingReaderWorkerError({
        message: "The recording reader worker failed",
        code: "worker_error",
        cause,
      });

const exchange = async (
  worker: Worker,
  message: RecordingReaderMessage,
  transfer: ArrayBuffer[] = [],
): Promise<RecordingReaderReply> =>
  await new Promise((resolve, reject) => {
    const settle = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      worker.removeEventListener("close", onClose);
    };
    const onMessage = (event: MessageEvent<RecordingReaderReply>) => {
      settle();
      resolve(event.data);
    };
    const onError = (event: ErrorEvent) => {
      settle();
      reject(
        new RecordingReaderWorkerError({
          message: event.message,
          code: "worker_error",
          cause: event.error,
        }),
      );
    };
    // A worker that exits without replying would otherwise leave the caller
    // waiting for a piece forever.
    const onClose = (event: CloseEvent) => {
      settle();
      reject(
        new RecordingReaderWorkerError({
          message: "Recording reader worker stopped without replying",
          code: `exit_${event.code}`,
        }),
      );
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.addEventListener("close", onClose);
    worker.postMessage(message, transfer);
  });

/**
 * Opens a recording in its own worker thread, which decodes one piece each
 * time `next` asks for it. The bytes are handed to the worker, not copied.
 */
export const openRecordingReader = async ({
  bytes,
  extension,
}: {
  bytes: ArrayBuffer;
  extension: string | null;
}): Promise<Result<RecordingReader, RecordingReaderFailure>> => {
  const worker = new Worker(
    resolveRuntimeWorkerPath({
      outputFile: RUNTIME_WORKER_FILES.recordingReader,
      sourceDir: import.meta.dir,
      sourceFile: "recording-reader-worker.ts",
    }),
  );
  const close = async () => {
    worker.terminate();
    await Promise.resolve();
  };
  const opened = await Result.tryPromise({
    try: async () =>
      await exchange(worker, { type: "open", bytes, extension }, [bytes]),
    catch: workerFailure,
  });
  if (Result.isError(opened)) {
    await close();
    return Result.err(opened.error);
  }
  if (opened.value.type !== "opened") {
    await close();
    return Result.err(
      opened.value.type === "refused" ? opened.value.refusal : "unreadable",
    );
  }
  return Result.ok({
    durationMs: opened.value.durationMs,
    next: async () => {
      const read = await Result.tryPromise({
        try: async () => await exchange(worker, { type: "next" }),
        catch: workerFailure,
      });
      if (Result.isError(read)) {
        return Result.err(read.error);
      }
      if (read.value.type === "piece") {
        return Result.ok(read.value.piece);
      }
      if (read.value.type === "end") {
        return Result.ok(null);
      }
      return Result.err(
        read.value.type === "refused" ? read.value.refusal : "unreadable",
      );
    },
    close,
  });
};

import { panic, Result } from "better-result";

import { MBOX_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";

import {
  EXTRACTION_WORKER_ERROR_CODE,
  ExtractionWorkerError,
} from "@/api/lib/errors/tagged-errors";
import type { FileKey } from "@/api/lib/file-key";
import { openS3ObjectStream, type S3ObjectStream } from "@/api/lib/s3";
import {
  openTenantS3ObjectStream,
  type S3SigningScope,
} from "@/api/lib/s3-presign";
import {
  extractMailboxStreamText,
  type StreamedMailboxFormat,
} from "@/api/lib/search/extract-content";

type OpenWithinDeadlineOptions = {
  open: (signal: AbortSignal) => Promise<S3ObjectStream>;
  /** Cancels the open and the whole read. */
  signal: AbortSignal;
  /** How long the store may take to start answering; the read then runs on. */
  openTimeoutMs: number | undefined;
};

const openWithinDeadline = async ({
  open,
  signal,
  openTimeoutMs,
}: OpenWithinDeadlineOptions): Promise<S3ObjectStream> => {
  const read = new AbortController();
  const forward = () => {
    read.abort(signal.reason);
  };
  if (signal.aborted) {
    forward();
  }
  signal.addEventListener("abort", forward, { once: true });
  const deadline =
    openTimeoutMs === undefined
      ? null
      : setTimeout(() => {
          read.abort(
            new DOMException("The store did not answer", "TimeoutError"),
          );
        }, openTimeoutMs);
  try {
    return await open(read.signal);
  } finally {
    if (deadline !== null) {
      clearTimeout(deadline);
    }
  }
};

/**
 * Streams a stored mailbox, one network chunk in memory at a time. A live
 * file's object is never removed while the file is live, so one the store
 * does not hold is a broken invariant, never an answer to pass on.
 */
export const openStoredMailbox = async ({
  key,
  signal,
}: {
  key: FileKey;
  /** Cancels the open and the whole read. */
  signal: AbortSignal;
}): Promise<S3ObjectStream> =>
  (await openS3ObjectStream({ key, signal })) ??
  panic("The stored mailbox is missing from the store");

/**
 * Chunks as a stream that pulls one at a time; cancelling stops the source.
 * A source that fails errors the stream and is remembered, so a reader
 * that saw only part of the file is never taken as having read all of it.
 */
export const streamOf = (chunks: AsyncIterable<Uint8Array>) => {
  const iterator = chunks[Symbol.asyncIterator]();
  const state: { failure: unknown } = { failure: undefined };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await Result.tryPromise(async () => await iterator.next());
      if (next.isErr()) {
        state.failure = next.error.cause;
        controller.error(next.error.cause);
        return;
      }
      if (next.value.done === true) {
        controller.close();
        return;
      }
      controller.enqueue(next.value.value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
  return { stream, state };
};

type MailboxTextOptions = {
  key: FileKey;
  fileName: string;
  /** The mailbox's format: a `.mbox` unless named. */
  format?: StreamedMailboxFormat;
  maxChars?: number;
  signal: AbortSignal;
  timeoutMs?: number;
};

const mailboxTextFrom = async (
  opened: S3ObjectStream,
  {
    fileName,
    format = MBOX_FILE_FORMAT,
    maxChars,
    signal,
    timeoutMs,
  }: MailboxTextOptions,
): Promise<Result<string | null, ExtractionWorkerError>> => {
  const { stream, state } = streamOf(opened.chunks);
  const text = await extractMailboxStreamText({
    stream,
    sizeBytes: opened.sizeBytes,
    fileName,
    format,
    signal,
    ...(maxChars === undefined ? {} : { maxChars }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (state.failure === undefined) {
    return text;
  }
  return Result.err(
    new ExtractionWorkerError({
      code: EXTRACTION_WORKER_ERROR_CODE.external,
      message: "The stored mailbox could not be read to its end",
      exitCode: null,
      mimeType: format.mimeType,
      sizeBytes: opened.sizeBytes,
      termination: null,
      workerErrorClass: null,
    }),
  );
};

/**
 * A stored mailbox's text for search, chat, workflows and agents: the stored
 * object is streamed straight into the extraction worker, which reads one
 * message at a time, so neither side ever holds the mailbox whole.
 */
export const readStoredMailboxText = async (
  options: MailboxTextOptions & {
    /** This read is not confined to a tenant; {@link readTenantMailboxText} is. */
    scope?: never;
  },
): Promise<Result<string | null, ExtractionWorkerError>> =>
  await mailboxTextFrom(await openStoredMailbox(options), options);

/**
 * {@link readStoredMailboxText} through a session confined to one
 * organization or workspace: the store itself refuses a key outside `scope`.
 */
export const readTenantMailboxText = async ({
  openTimeoutMs,
  scope,
  ...options
}: MailboxTextOptions & {
  openTimeoutMs?: number;
  /** The organization and workspace the key must lie in. */
  scope: S3SigningScope;
}): Promise<Result<string | null, ExtractionWorkerError>> =>
  await mailboxTextFrom(
    await openWithinDeadline({
      open: async (signal) =>
        await openTenantS3ObjectStream({ key: options.key, scope, signal }),
      openTimeoutMs,
      signal: options.signal,
    }),
    options,
  );

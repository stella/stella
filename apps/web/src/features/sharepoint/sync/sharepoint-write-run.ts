import { panic, Result } from "better-result";

import { SHAREPOINT_WRITE_RUN_STATUS } from "@stll/api-contract/sharepoint";
import { sleep } from "@stll/concurrency/sleep";

import { api } from "@/lib/api";
import { type APIError, toAPIError } from "@/lib/errors/api";
import type { SafeId } from "@/lib/safe-id";

const POLL_INTERVAL_MS = 1000;
/** Ten minutes of reads: longer than the server lets one upload take. */
const MAX_READS = 600;

const HTTP_STATUS = {
  tooManyRequests: 429,
  serverError: 500,
} as const;

type WriteRunRef = {
  workspaceId: SafeId<"workspace">;
  runId: SafeId<"sharepointWriteRun">;
};

const readWriteRun = async ({ workspaceId, runId }: WriteRunRef) => {
  const { data, error } = await api.sharepoint["write-runs"]({ workspaceId })({
    runId,
  }).get();
  return error ? Result.err(toAPIError(error)) : Result.ok(data);
};

type WriteRunRead = NonNullable<
  Awaited<ReturnType<typeof readWriteRun>>["value"]
>;

/** A read that failed on the way says nothing about the write. */
const mayReadAgain = ({ status, transportKind }: APIError) =>
  transportKind !== undefined ||
  status === HTTP_STATUS.tooManyRequests ||
  status >= HTTP_STATUS.serverError;

/** The write was sent, or may have been, and nothing says how it ended. */
const unansweredError = () =>
  toAPIError({
    status: HTTP_STATUS.serverError,
    value: { message: "The SharePoint write ended without an answer" },
  });

const refusedError = ({ run: { error } }: WriteRunRead) =>
  toAPIError({
    status: error?.status ?? HTTP_STATUS.serverError,
    value: {
      message: error?.message ?? "The SharePoint write was refused",
      ...(error?.code ? { code: error.code } : {}),
      ...(error?.hint ? { hint: error.hint } : {}),
    },
  });

export const SHAREPOINT_WRITE_WAIT = {
  ended: "ended",
  /** The caller no longer waits; the write goes on. */
  left: "left",
} as const;

type WaitForWriteRunOptions = WriteRunRef & {
  stillWaiting?: () => boolean;
  /** Waits between two reads. */
  pause?: () => Promise<void>;
};

/**
 * Waits for a write to SharePoint the member started, and answers as if the
 * request had waited: how it landed with the link it left, or its refusal.
 */
export const waitForSharepointWriteRun = async ({
  workspaceId,
  runId,
  stillWaiting = () => true,
  pause = async () => await sleep(POLL_INTERVAL_MS),
}: WaitForWriteRunOptions) => {
  for (let reads = 0; reads < MAX_READS; reads += 1) {
    if (!stillWaiting()) {
      return Result.ok({ type: SHAREPOINT_WRITE_WAIT.left });
    }
    const read = await readWriteRun({ workspaceId, runId });
    if (Result.isError(read)) {
      if (!mayReadAgain(read.error)) {
        return Result.err(read.error);
      }
      await pause();
      continue;
    }
    const { run, link } = read.value;
    switch (run.status) {
      case SHAREPOINT_WRITE_RUN_STATUS.queued:
      case SHAREPOINT_WRITE_RUN_STATUS.running:
        await pause();
        break;
      case SHAREPOINT_WRITE_RUN_STATUS.completed:
        return Result.ok({
          type: SHAREPOINT_WRITE_WAIT.ended,
          outcome: run.outcome ?? panic("A completed write has its outcome"),
          link,
        });
      case SHAREPOINT_WRITE_RUN_STATUS.refused:
        return Result.err(refusedError(read.value));
      case SHAREPOINT_WRITE_RUN_STATUS.unknown:
        return Result.err(unansweredError());
      default:
        run.status satisfies never;
        return panic("Unhandled SharePoint write run status");
    }
  }
  return Result.err(unansweredError());
};

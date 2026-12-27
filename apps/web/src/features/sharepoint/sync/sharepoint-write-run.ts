import { type InferOk, panic, Result } from "better-result";

import {
  SHAREPOINT_WRITE_RUN_LIMIT_MS,
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
  type SharepointWriteRunOutcome,
} from "@stll/api-contract/sharepoint";
import { sleep } from "@stll/concurrency/sleep";

import { api } from "@/lib/api";
import { type APIError, toAPIError } from "@/lib/errors/api";
import type { SafeId } from "@/lib/safe-id";

/** Most writes end within the first reads; a long one is read less often. */
const QUICK_READS = 60;
const QUICK_PAUSE_MS = 1000;
const SLOW_PAUSE_MS = 5000;
/** The server may still be writing until then, so no fewer reads give up. */
const WAIT_LIMIT_MS =
  SHAREPOINT_WRITE_RUN_LIMIT_MS.queued +
  SHAREPOINT_WRITE_RUN_LIMIT_MS.running +
  SHAREPOINT_WRITE_RUN_LIMIT_MS.closing;

const HTTP_STATUS = {
  tooManyRequests: 429,
  serverError: 500,
} as const;

type WriteRunRef = {
  workspaceId: string;
  runId: SafeId<"sharepointWriteRun">;
};

const readWriteRun = async ({ workspaceId, runId }: WriteRunRef) => {
  const { data, error } = await api.sharepoint["write-runs"]({ workspaceId })({
    runId,
  }).get();
  return error ? Result.err(toAPIError(error)) : Result.ok(data);
};

type WriteRunRead = InferOk<Awaited<ReturnType<typeof readWriteRun>>>;

/** A read that failed on the way says nothing about the write. */
const mayReadAgain = ({ status, transportKind }: APIError) =>
  transportKind !== undefined ||
  status === HTTP_STATUS.tooManyRequests ||
  status >= HTTP_STATUS.serverError;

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
  /**
   * Nothing says how the write ended, or whether it did: SharePoint may hold
   * the version. Neither a save nor a failure.
   */
  unconfirmed: "unconfirmed",
} as const;

const UNCONFIRMED = { type: SHAREPOINT_WRITE_WAIT.unconfirmed } as const;

/** What the API answers to a started write, as far as this build knows it. */
type StartedWrite = { run?: { id: SafeId<"sharepointWriteRun"> } | undefined };

type SharepointWriteWait =
  | {
      type: typeof SHAREPOINT_WRITE_WAIT.ended;
      outcome: SharepointWriteRunOutcome;
      link: WriteRunRead["link"];
    }
  | { type: typeof SHAREPOINT_WRITE_WAIT.left }
  | { type: typeof SHAREPOINT_WRITE_WAIT.unconfirmed };

type WaitForWriteRunOptions = {
  workspaceId: string;
  /** An API of another release may answer without a run. */
  started: StartedWrite;
  /** False once the member left the page or signed out. */
  stillWaiting: () => boolean;
  /** Waits between two reads. */
  pause?: (milliseconds: number) => Promise<void>;
};

/**
 * Waits for a write to SharePoint the member started, and answers as if the
 * request had waited: how it landed with the link it left, or its refusal.
 * Only a run that says so counts as written.
 */
export const waitForSharepointWriteRun = async ({
  workspaceId,
  started,
  stillWaiting,
  pause = async (milliseconds) => await sleep(milliseconds),
}: WaitForWriteRunOptions): Promise<Result<SharepointWriteWait, APIError>> => {
  const runId = started.run?.id;
  if (runId === undefined) {
    return Result.ok(UNCONFIRMED);
  }
  let waited = 0;
  for (let reads = 0; waited <= WAIT_LIMIT_MS; reads += 1) {
    if (!stillWaiting()) {
      return Result.ok({ type: SHAREPOINT_WRITE_WAIT.left });
    }
    const read = await readWriteRun({ workspaceId, runId });
    if (Result.isError(read)) {
      // The write was started; losing sight of it does not undo it.
      if (!mayReadAgain(read.error)) {
        return Result.ok(UNCONFIRMED);
      }
    } else {
      const { run, link } = read.value;
      const status = Object.values(SHAREPOINT_WRITE_RUN_STATUS).find(
        (known) => known === run.status,
      );
      if (status === undefined) {
        // A status of a later release: it says nothing this build can read.
        return Result.ok(UNCONFIRMED);
      }
      switch (status) {
        case SHAREPOINT_WRITE_RUN_STATUS.queued:
        case SHAREPOINT_WRITE_RUN_STATUS.running:
          break;
        case SHAREPOINT_WRITE_RUN_STATUS.completed: {
          const outcome = Object.values(SHAREPOINT_WRITE_RUN_OUTCOME).find(
            (known) => known === run.outcome,
          );
          return outcome === undefined
            ? Result.ok(UNCONFIRMED)
            : Result.ok({ type: SHAREPOINT_WRITE_WAIT.ended, outcome, link });
        }
        case SHAREPOINT_WRITE_RUN_STATUS.refused:
          return Result.err(refusedError(read.value));
        case SHAREPOINT_WRITE_RUN_STATUS.unknown:
          return Result.ok(UNCONFIRMED);
        default:
          status satisfies never;
          return panic("Unhandled SharePoint write run status");
      }
    }
    const next = reads < QUICK_READS ? QUICK_PAUSE_MS : SLOW_PAUSE_MS;
    await pause(next);
    waited += next;
  }
  return Result.ok(UNCONFIRMED);
};

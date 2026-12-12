import { panic, Result, type UnhandledException } from "better-result";
import {
  mkdir,
  opendir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_STEP_CONTENT_KINDS,
  type ChatLocalRunStepContentKind,
  chatLocalRunStepContentUploadedSchema,
  chatLocalRunStepContentUploadPath,
  chatLocalRunStepKeySchema,
  type ChatLocalRunStepsAwaited,
} from "@stll/api-contract/chat-local-run-step-content";

import { readKeptStepOutput } from "./step-outputs";

/**
 * Sends what a run's steps produced to stella, where it is stored with the
 * conversation. A step's kept file (`step-outputs.ts`) is what is sent; what
 * is still to send is a folder of markers on disk, one small file per step,
 * so nothing waits in memory: a computer that is offline for hours of a run
 * holds a folder of markers, and one step's bytes while they are sent.
 *
 * One step is sent at a time. A step the API settled, or refused for good,
 * leaves the folder; one that could not be sent (no network, the API away, a
 * token being renewed) stays and is sent with the next.
 *
 * A run that is over takes nothing more, except the steps it named while it
 * was still going. So a run's end stops the sending and names what is left
 * (`leave`): the folder of those markers is handed over under another name
 * (`awaitedDir`), and with their kept files they stay on this computer for
 * the desktop app to send once the API can be reached again. The folder's
 * name says whose it is: this module's while the run goes, the desktop
 * app's after. A run that ends without naming anything leaves no folder.
 */

const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_FOLDER_MODE = 0o700;
/** One step's request; a 10 MiB image on a slow line needs this long. */
const UPLOAD_TIMEOUT_MS = 60_000;

/** A step waiting to be sent, as its marker names it. */
type SpooledStep = {
  /** SHA-256 hex of the step's chat call id. */
  stepKey: string;
  kind: ChatLocalRunStepContentKind;
};

/** What is sent for one step. */
export type StepContentUpload = SpooledStep & {
  /** How many bytes the step produced. */
  totalBytes: number;
  /** The kept bytes; `null` for an image past its cap, which sends its size. */
  content: Uint8Array | null;
};

/**
 * How sending one step ended: `done` once the API settled it or refused it
 * for good (it is not sent again); `retry` when the API answered and could
 * not take it now; `away` when the API could not be reached at all.
 */
export type StepUploadOutcome = "done" | "retry" | "away";

export type UploadStepContent = (
  step: StepContentUpload,
  signal: AbortSignal,
) => Promise<StepUploadOutcome>;

/** Statuses after which the same step may still be stored by a later try. */
const isRetryableStatus = (status: number) =>
  status === 401 || status === 408 || status === 429 || status >= 500;

type StepUploadTarget = {
  /** The stella API origin, from the desktop's own configuration. */
  apiOrigin: string;
  runId: string;
  /** The run's current agent token; `null` once the run holds none. */
  token: () => string | null;
};

/** Puts one step's content to the API with the run's own agent token. */
export const stepContentUploader =
  ({ apiOrigin, runId, token }: StepUploadTarget): UploadStepContent =>
  async ({ stepKey, kind, totalBytes, content }, signal) => {
    const bearer = token();
    if (bearer === null) {
      // The run holds no token: there is nothing to ask the API with.
      return "away";
    }
    const url = new URL(
      chatLocalRunStepContentUploadPath(runId, stepKey),
      apiOrigin,
    );
    url.searchParams.set("kind", kind);
    url.searchParams.set("totalBytes", String(totalBytes));
    const body = new FormData();
    if (content !== null) {
      body.set("content", new File([new Uint8Array(content)], "content"));
    }
    const response = await Result.tryPromise(
      async () =>
        await fetch(url, {
          method: "PUT",
          headers: { authorization: `Bearer ${bearer}` },
          body,
          // A redirect would move the token to another URL.
          redirect: "error",
          signal,
        }),
    );
    if (Result.isError(response)) {
      return "away";
    }
    if (!response.value.ok) {
      await response.value.body?.cancel();
      return isRetryableStatus(response.value.status) ? "retry" : "done";
    }
    const answer = await Result.tryPromise(
      async (): Promise<unknown> => await response.value.json(),
    );
    // An answer that is not the API's is not a settled step.
    return Result.isOk(answer) &&
      v.safeParse(chatLocalRunStepContentUploadedSchema, answer.value).success
      ? "done"
      : "retry";
  };

const kindSchema = v.picklist(CHAT_LOCAL_RUN_STEP_CONTENT_KINDS);

/** A wait of `ms` that resolves as `waited`, with the way to stop it. */
export type StepUploadTimer = (ms: number) => {
  promise: Promise<"waited">;
  cancel: () => void;
};

const systemTimer: StepUploadTimer = (ms) => {
  const waited = Promise.withResolvers<"waited">();
  const timer = setTimeout(() => {
    waited.resolve("waited");
  }, ms);
  return {
    promise: waited.promise,
    cancel: () => {
      clearTimeout(timer);
    },
  };
};

type StepUploadsOptions = {
  /** The folder of markers, one per step still to send; the run's own. */
  pendingDir: string;
  /** What the folder is renamed to once the run named what is left in it. */
  awaitedDir: string;
  /** The kept file of a step (`stepOutputPath` by step key). */
  keptFile: (stepKey: string) => string;
  upload: UploadStepContent;
  /** One line in the holder's log; never a step's content. */
  log: (line: string) => void;
  /** How a wait is timed; the system's timer by default. */
  timer?: StepUploadTimer;
};

type DrainOptions = {
  waitMs: number;
  retryEveryMs: number;
  /** Ends the wait early: a run that is stopped does not wait to send. */
  signal?: AbortSignal;
};

export type StepUploads = {
  /**
   * Note a kept step as still to send and send what is waiting. The caller
   * waits for it at most `waitMs`, and only while sending is healthy: once a
   * wait has passed, or steps were left waiting, later steps do not wait at
   * all until everything waiting has been sent again.
   */
  send: (step: SpooledStep, waitMs: number) => Promise<void>;
  /**
   * Send what is waiting, asking again every `retryEveryMs` while the API
   * answers that it cannot take a step now, until nothing waits, the API
   * cannot be reached, `waitMs` passed or `signal` is aborted.
   */
  drain: (options: DrainOptions) => Promise<void>;
  /**
   * The run ends: stop sending and answer the steps still waiting, at most
   * `max` of them and a count of the rest. The steps answered are handed
   * over in `awaitedDir`, to be sent after the run; the rest are dropped.
   * Nothing is sent from here afterwards. A folder that cannot be listed or
   * handed over is an error, and is dropped with the run.
   */
  leave: (
    max: number,
  ) => Promise<Result<ChatLocalRunStepsAwaited, UnhandledException>>;
  /**
   * Take back what `leave` handed over: its announcement was not taken, so
   * nothing awaits those steps and nobody is to send them.
   */
  withdraw: () => Promise<void>;
  /** End for good: nothing more is sent, and what still waited is dropped. */
  close: () => Promise<void>;
};

/**
 * Keep at most `max` markers in `pendingDir`, drop every other entry, count
 * them, and hand the folder over as `awaitedDir` when it still holds a marker.
 */
const handOverMarkers = async ({
  pendingDir,
  awaitedDir,
  max,
}: {
  pendingDir: string;
  awaitedDir: string;
  max: number;
}): Promise<ChatLocalRunStepsAwaited> => {
  await mkdir(pendingDir, { recursive: true, mode: PRIVATE_FOLDER_MODE });
  const stepKeys: string[] = [];
  let more = 0;
  for await (const entry of await opendir(pendingDir)) {
    const isMarker =
      entry.isFile() && v.is(chatLocalRunStepKeySchema, entry.name);
    if (isMarker && stepKeys.length < max) {
      stepKeys.push(entry.name);
      continue;
    }
    more += isMarker ? 1 : 0;
    await rm(path.join(pendingDir, entry.name), {
      recursive: true,
      force: true,
    });
  }
  if (stepKeys.length > 0) {
    // A run's id is its own: nothing else is ever handed over there.
    await rm(awaitedDir, { recursive: true, force: true });
    await rename(pendingDir, awaitedDir);
  } else {
    await rm(pendingDir, { recursive: true, force: true });
  }
  return { stepKeys, more };
};

/** Publish a step marker atomically so concurrent scans never read a partial write. */
const publishMarker = async ({
  pendingDir,
  stepKey,
  kind,
  seq,
}: {
  pendingDir: string;
  stepKey: string;
  kind: ChatLocalRunStepContentKind;
  seq: number;
}): Promise<Result<void, UnhandledException>> =>
  await Result.tryPromise(async () => {
    await mkdir(pendingDir, { recursive: true, mode: PRIVATE_FOLDER_MODE });
    const tempPath = path.join(pendingDir, `.${stepKey}.${String(seq)}.tmp`);
    const published = await Result.tryPromise(async () => {
      await writeFile(tempPath, kind, { mode: PRIVATE_FILE_MODE });
      await rename(tempPath, path.join(pendingDir, stepKey));
    });
    if (Result.isError(published)) {
      await rm(tempPath, { force: true });
      await Promise.reject(published.error);
    }
  });

/** Send the step one marker names; `retry` leaves the marker. */
const sendOneMarker = async ({
  markerPath,
  stepKey,
  keptFile,
  upload,
  closedSignal,
}: {
  markerPath: string;
  stepKey: string;
  keptFile: (stepKey: string) => string;
  upload: StepUploadsOptions["upload"];
  closedSignal: AbortSignal;
}): Promise<StepUploadOutcome> => {
  const marker = await readFile(markerPath, "utf-8");
  const kind = v.safeParse(kindSchema, marker.trim());
  if (!kind.success) {
    // Not a marker written here: nothing to send for it.
    return "done";
  }
  const kept = await readKeptStepOutput(keptFile(stepKey));
  switch (kept.type) {
    case "none":
      // A marker that names no kept step.
      return "done";
    case "unreadable":
      return "retry";
    case "kept":
      if (closedSignal.aborted) {
        return "away";
      }
      return await upload(
        {
          stepKey,
          kind: kind.output,
          totalBytes: kept.totalBytes,
          // An image is kept whole or not at all: none kept is one past
          // its cap.
          content:
            kind.output === "image" && kept.bytes.length === 0
              ? null
              : kept.bytes,
        },
        AbortSignal.any([closedSignal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]),
      );
    default:
      kept satisfies never;
      return panic("Unhandled kept step output");
  }
};

/** Sends a run's kept steps, one at a time, from a folder of markers. */
export const createStepUploads = ({
  pendingDir,
  awaitedDir,
  keptFile,
  upload,
  log,
  timer: after = systemTimer,
}: StepUploadsOptions): StepUploads => {
  const closed = new AbortController();
  const isClosed = () => closed.signal.aborted;
  /** Marker writes currently in flight, so `leave` and `close` wait for them. */
  const marking = new Set<Promise<unknown>>();
  let markerSeq = 0;
  /** Serializes `leave` and `close` so `close` never deletes `pendingDir` mid-handover. */
  let ending: Promise<void> = Promise.resolve();
  /** The sending that is running, if any. */
  let flight: Promise<void> | null = null;
  /** Set by each request to send: a marker may have been written meanwhile. */
  let requested = false;
  /** Whether a request to send came since this was last asked. */
  const takeRequest = () => {
    const was = requested;
    requested = false;
    return was;
  };

  const markerOf = (stepKey: string) => path.join(pendingDir, stepKey);

  /**
   * One pass over the folder, one step at a time. Answers how many steps
   * left it, or how the step that could not be sent ended: the rest wait
   * for the next request to send.
   */
  const pass = async (): Promise<number | "retry" | "away"> => {
    if (isClosed()) {
      return "away";
    }
    await mkdir(pendingDir, { recursive: true, mode: PRIVATE_FOLDER_MODE });
    let sent = 0;
    for await (const entry of await opendir(pendingDir)) {
      if (closed.signal.aborted) {
        return "away";
      }
      if (!v.is(chatLocalRunStepKeySchema, entry.name)) {
        continue;
      }
      const outcome = await sendOneMarker({
        markerPath: markerOf(entry.name),
        stepKey: entry.name,
        keptFile,
        upload,
        closedSignal: closed.signal,
      });
      if (outcome !== "done") {
        return outcome;
      }
      await rm(markerOf(entry.name), { force: true });
      sent += 1;
    }
    return sent;
  };

  /**
   * Pass until a pass finds nothing left and nothing was queued meanwhile.
   * Answers why steps are left waiting, or `null` when none are.
   */
  const sendAll = async (): Promise<"retry" | "away" | null> => {
    let sent: number | "retry" | "away";
    do {
      takeRequest();
      sent = await pass();
    } while (typeof sent === "number" && (sent > 0 || takeRequest()));
    return typeof sent === "number" ? null : sent;
  };

  /** Why the last sending left steps waiting; `null` when it left none. */
  let blocked: "retry" | "away" | null = null;
  /**
   * Whether a step's event waits for its content. Sending is healthy until a
   * step's wait passes before its content is sent, or a sending leaves steps
   * waiting; it is healthy again once a sending has left none. While it is
   * not, steps queue their content and go on at once, so trouble costs a run
   * one wait, not one per step.
   */
  let healthy = true;

  const fly = async () => {
    const passed = await Result.tryPromise(sendAll);
    flight = null;
    blocked = Result.isError(passed) ? "away" : passed.value;
    healthy = blocked === null;
    if (Result.isError(passed)) {
      log("sending a run's step content stopped early");
    }
  };

  /** Join the sending that runs, or start one. */
  const sending = async () => {
    requested = true;
    flight ??= fly();
    await flight;
  };

  const drain = async ({ waitMs, retryEveryMs, signal }: DrainOptions) => {
    const deadline = after(waitMs);
    const stopped = Promise.withResolvers<"stopped">();
    const stop = () => {
      stopped.resolve("stopped");
    };
    const stops = AbortSignal.any(
      signal === undefined ? [closed.signal] : [closed.signal, signal],
    );
    stops.addEventListener("abort", stop, { once: true });
    if (stops.aborted) {
      deadline.cancel();
      stops.removeEventListener("abort", stop);
      return;
    }
    const ends = [deadline.promise, stopped.promise];
    for (;;) {
      const sent = await Promise.race([
        sending().then(() => "sent" as const),
        ...ends,
      ]);
      // An API that cannot be reached is not waited for: the run's own
      // connection is down with it, and its end would only be held.
      if (sent !== "sent" || blocked !== "retry") {
        break;
      }
      // The API answered and could not take a step now: ask again after a
      // pause, while the wait lasts.
      const pause = after(retryEveryMs);
      const paused = await Promise.race([pause.promise, ...ends]);
      pause.cancel();
      if (paused !== "waited") {
        break;
      }
    }
    deadline.cancel();
    stops.removeEventListener("abort", stop);
  };

  const serializeEnd = async <T>(work: () => Promise<T>): Promise<T> => {
    closed.abort();
    const prior = ending;
    let finishEnding: () => void = () => undefined;
    ending = new Promise<void>((resolve) => {
      finishEnding = resolve;
    });
    const outcome = await Result.tryPromise(async () => {
      await prior;
      await Promise.all([...marking]);
      await flight;
      return await work();
    });
    finishEnding();
    if (Result.isError(outcome)) {
      return await Promise.reject(outcome.error);
    }
    return outcome.value;
  };

  return {
    send: async ({ stepKey, kind }, waitMs) => {
      if (isClosed()) {
        return;
      }
      const mark = publishMarker({
        pendingDir,
        stepKey,
        kind,
        seq: ++markerSeq,
      });
      marking.add(mark);
      const marked = await mark.finally(() => {
        marking.delete(mark);
      });
      if (Result.isError(marked)) {
        log("a step's content could not be queued for sending");
        return;
      }
      if (isClosed()) {
        return;
      }
      const sent = sending();
      if (!healthy) {
        // Sending is in trouble: the step's content is queued and its event
        // goes on without waiting.
        return;
      }
      const wait = after(waitMs);
      const first = await Promise.race([sent, wait.promise]);
      wait.cancel();
      if (first === "waited") {
        healthy = false;
      }
    },
    drain,
    leave: async (max) =>
      await serializeEnd(
        async () =>
          await Result.tryPromise(
            async () => await handOverMarkers({ pendingDir, awaitedDir, max }),
          ),
      ),
    withdraw: async () => {
      await rm(awaitedDir, { recursive: true, force: true });
    },
    close: async () => {
      await serializeEnd(async () => {
        await rm(pendingDir, { recursive: true, force: true });
      });
    },
  };
};

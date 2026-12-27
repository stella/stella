import {
  ACTION_ADMISSION_REFUSALS,
  isActionAdmissionCode,
} from "@stll/api-contract/action-admission";
import { sleep } from "@stll/concurrency/sleep";

import { detached } from "@/lib/detached";
import {
  APIError,
  HTTP_TOO_MANY_REQUESTS,
  isCancellation,
} from "@/lib/errors/api";
import { transformUnknownError } from "@/lib/errors/client";

const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_CONFLICT = 409;
/** Another organization is open in the browser (`@stll/api-contract/page-member`). */
const HTTP_PRECONDITION_FAILED = 412;
/** The same upload can pass later, but not by being sent again at once. */
const RETRYABLE_BY_HAND: ReadonlySet<number> = new Set([
  HTTP_CONFLICT,
  HTTP_PRECONDITION_FAILED,
]);
const HTTP_SERVER_ERROR_MIN = 500;
const DEFAULT_RETRY_AFTER_S = 60;
const MAX_RETRIES = 3;
const RETRY_BACKOFF_MS = [1000, 2000, 4000] as const;

type UploadState =
  "idle" | "running" | "paused" | "rate-limited" | "cancelled" | "done";

type UploadFn<T> = (file: File, signal: AbortSignal) => Promise<T>;

export type UploadFailureDisposition = "permanent" | "retryable";

export type FailedUpload = {
  file: File;
  error: Error;
  disposition: UploadFailureDisposition;
};

/**
 * A file waiting in the pending queue, tagged with the retry
 * attempt it should run as. Carrying the attempt on the queue
 * entry lets `pump()` stay the single place that admits work
 * against the concurrency cap: retries re-enter through the
 * pending queue rather than calling `processFile` directly.
 */
type QueuedUpload = {
  file: File;
  attempt: number;
};

type ProgressEvent = {
  completed: number;
  failed: number;
  total: number;
};

type EventMap<T> = {
  progress: ProgressEvent;
  done: {
    completed: T[];
    failed: FailedUpload[];
    cancelled: boolean;
  };
  "rate-limited": { retryAfterS: number };
  resumed: null;
  "state-change": UploadState;
};

type EventHandler<T> = (data: T) => void;

type ListenerMap<T> = {
  [K in keyof EventMap<T>]: Set<EventHandler<EventMap<T>[K]>>;
};

/**
 * Concurrent upload queue with 429-awareness, pause,
 * cancel, and per-file retry.
 *
 * Framework-agnostic: no React dependency.
 */
export class UploadQueue<T> {
  private state: UploadState = "idle";
  private pending: QueuedUpload[] = [];
  private readonly inflight = new Set<AbortController>();
  private completed: T[] = [];
  private failed: FailedUpload[] = [];
  private total = 0;
  private retrying = 0;
  // Bumped on every enqueue()/retryFailed() to give each run a distinct
  // identity. Every processFile() call (in flight or sleeping through
  // retry backoff) captures the run it was admitted under; if the run has
  // moved on (cancel() followed by a new enqueue()/retryFailed() run) by
  // the time that call settles, the settlement is dropped instead of
  // leaking into a batch it does not belong to. This also covers the
  // case where cancel() aborts a controller but the underlying promise
  // still settles (successfully or not) after a new run has started:
  // `this.state` alone can no longer distinguish "still that cancelled
  // run" from "a fresh run happens to be running now".
  private runId = 0;
  private readonly concurrency: number;
  private readonly uploadFn: UploadFn<T>;
  private rateLimitTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners: ListenerMap<T> = {
    done: new Set(),
    progress: new Set(),
    "rate-limited": new Set(),
    resumed: new Set(),
    "state-change": new Set(),
  };

  constructor(uploadFn: UploadFn<T>, concurrency = 5) {
    this.uploadFn = uploadFn;
    this.concurrency = concurrency;
  }

  getState(): UploadState {
    return this.state;
  }

  getProgress(): ProgressEvent {
    return {
      completed: this.completed.length,
      failed: this.failed.length,
      total: this.total,
    };
  }

  getFailedFiles(): FailedUpload[] {
    return [...this.failed];
  }

  on<K extends keyof EventMap<T>>(
    event: K,
    handler: EventHandler<EventMap<T>[K]>,
  ): () => void {
    const handlers = this.listeners[event];
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  }

  private emit<K extends keyof EventMap<T>>(event: K, data: EventMap<T>[K]) {
    const handlers = this.listeners[event];
    for (const handler of handlers) {
      handler(data);
    }
  }

  private setState(next: UploadState) {
    this.state = next;
    this.emit("state-change", next);
  }

  /**
   * Enqueue files and start processing. Can only be called
   * when idle or done.
   */
  enqueue(files: File[]) {
    if (this.state !== "idle" && this.state !== "done") {
      return;
    }

    this.runId++;
    this.pending = files.map((file) => ({ file, attempt: 0 }));
    this.inflight.clear();
    this.completed = [];
    this.failed = [];
    this.total = files.length;
    this.retrying = 0;

    this.setState("running");
    this.emitProgress();
    this.pump();
  }

  /** Pause processing. In-flight requests complete; pending
   *  files are held until `resume()`. Not yet wired to UI. */
  pause() {
    if (this.state !== "running") {
      return;
    }
    this.setState("paused");
  }

  resume() {
    if (this.state !== "paused" && this.state !== "rate-limited") {
      return;
    }
    if (this.rateLimitTimer !== null) {
      clearTimeout(this.rateLimitTimer);
      this.rateLimitTimer = null;
    }
    this.setState("running");
    this.emit("resumed", null);
    this.pump();
  }

  cancel() {
    if (
      this.state === "idle" ||
      this.state === "done" ||
      this.state === "cancelled"
    ) {
      return;
    }

    if (this.rateLimitTimer !== null) {
      clearTimeout(this.rateLimitTimer);
      this.rateLimitTimer = null;
    }

    for (const controller of this.inflight) {
      controller.abort();
    }
    this.inflight.clear();
    this.pending = [];
    this.retrying = 0;

    this.setState("cancelled");
    this.emit("done", {
      completed: this.completed,
      failed: this.failed,
      cancelled: true,
    });
  }

  /**
   * Re-enqueue previously failed files.
   */
  retryFailed() {
    if (this.state !== "done" && this.state !== "cancelled") {
      return;
    }
    const retryable = this.failed.filter(
      ({ disposition }) => disposition === "retryable",
    );
    if (retryable.length === 0 && this.state === "done") {
      return;
    }
    this.runId++;
    this.pending = retryable.map(({ file }) => ({ file, attempt: 0 }));
    this.total = this.pending.length;
    this.failed = [];
    this.completed = [];
    this.retrying = 0;

    this.setState("running");
    this.emitProgress();
    this.pump();
  }

  private emitProgress() {
    this.emit("progress", this.getProgress());
  }

  /**
   * Fill available concurrency slots from the pending queue.
   */
  private pump() {
    if (this.state !== "running" || this.pending.length === 0) {
      if (
        this.state === "running" &&
        this.inflight.size === 0 &&
        this.retrying === 0
      ) {
        this.setState("done");
        this.emit("done", {
          completed: this.completed,
          failed: this.failed,
          cancelled: false,
        });
      }
      return;
    }

    while (this.inflight.size < this.concurrency && this.pending.length > 0) {
      const next = this.pending.shift();
      if (next) {
        const admittedRunId = this.runId;
        detached(
          this.processFile(next.file, next.attempt, admittedRunId),
          "upload-queue.process-file",
        );
      }
    }
  }

  private async processFile(
    file: File,
    attempt = 0,
    admittedRunId = this.runId,
  ) {
    const controller = new AbortController();
    this.inflight.add(controller);

    // Captured once, at admission, so every settlement path below can be
    // gated on the same run identity. cancel() aborts the controller but
    // does not stop the underlying promise from settling; if retryFailed()
    // starts a fresh run before that stale settlement lands, `this.state`
    // is back to "running" and can no longer tell the two runs apart, so
    // the comparison must be against the run this call was admitted under,
    // not against transient state alone.
    const isStaleSettlement = () =>
      this.state === "cancelled" || this.runId !== admittedRunId;

    try {
      const result = await this.uploadFn(file, controller.signal);
      this.inflight.delete(controller);

      if (isStaleSettlement()) {
        // Belongs to a superseded run: drop it from accounting, but still
        // pump() so the freed slot (and, for the current run, a possible
        // "done") is picked up immediately rather than waiting for the
        // next unrelated event.
        this.pump();
        return;
      }

      this.completed.push(result);
      this.emitProgress();
      this.pump();
    } catch (error) {
      this.inflight.delete(controller);

      if (isStaleSettlement()) {
        this.pump();
        return;
      }

      const status = uploadErrorStatus(error);

      if (status === HTTP_TOO_MANY_REQUESTS) {
        // Put the file back at the front of the queue
        this.pending.unshift({ file, attempt: 0 });
        this.handleRateLimit(error);
        return;
      }

      const isRetryable = uploadFailureDisposition(error) === "retryable";
      if (
        isRetryable &&
        !RETRYABLE_BY_HAND.has(status) &&
        attempt < MAX_RETRIES
      ) {
        const delay = RETRY_BACKOFF_MS[attempt] ?? 4000;
        this.retrying++;

        // Fill the freed concurrency slot while this file
        // waits for its backoff delay. Must come after
        // retrying++ so pump() doesn't see an empty queue
        // and emit "done" prematurely.
        this.pump();

        await sleep(delay);

        // Only decrement if this sleeper's run is still the current one.
        // cancel()/enqueue()/retryFailed() all reset `retrying` to 0 as
        // part of starting or tearing down a run; a sleeper admitted
        // under an earlier, superseded run must not touch a fresh run's
        // counter (or drive an already-reset counter negative) just
        // because it happens to wake up after the reset.
        if (!isStaleSettlement()) {
          this.retrying--;
        }

        // Cancelled during backoff: cancel() already cleared
        // the pending queue and emitted done; drop the retry.
        // Same if a new run (retryFailed() from "cancelled")
        // started while this retry was asleep: the run that
        // admitted it is gone, so re-admitting now would leak
        // this file into a batch it does not belong to. Either
        // way, still call pump() so the current run (if any) can
        // notice `retrying` dropped and reach "done"; pump() is a
        // no-op while cancelled.
        if (isStaleSettlement()) {
          this.pump();
          return;
        }

        // Re-admit the retry through the pending queue so pump()
        // remains the single gate that checks it against the
        // concurrency cap. If the queue is paused or rate-limited,
        // the entry waits in pending until the next pump() (on
        // resume) admits it; its attempt count is preserved.
        this.pending.unshift({ file, attempt: attempt + 1 });
        this.pump();
        return;
      }

      this.failed.push({
        file,
        error: transformUnknownError(error),
        disposition: uploadFailureDisposition(error),
      });
      this.emitProgress();
      this.pump();
    }
  }

  private handleRateLimit(error: unknown) {
    // Don't override a user-initiated pause: in-flight
    // requests may return 429 after the user hit pause.
    if (this.state === "paused" || this.state === "cancelled") {
      return;
    }

    const retryAfterS = getRetryAfterSeconds(error) ?? DEFAULT_RETRY_AFTER_S;

    // Clear any existing timer to prevent orphaned timers
    // when multiple concurrent requests hit 429.
    if (this.rateLimitTimer !== null) {
      clearTimeout(this.rateLimitTimer);
    }

    // Only emit state change on first 429 in a burst;
    // subsequent concurrent 429s just reset the timer
    // but re-emit if the delay changed.
    if (this.state !== "rate-limited") {
      this.setState("rate-limited");
    }
    this.emit("rate-limited", { retryAfterS });

    this.rateLimitTimer = setTimeout(() => {
      this.rateLimitTimer = null;
      if (this.state === "rate-limited") {
        this.resume();
      }
    }, retryAfterS * 1000);
  }
}

// -- Error inspection helpers --

/**
 * Extract HTTP status from an error. Works with APIError
 * (which has a `status` field) and plain Error objects; `0` means the
 * request got no HTTP answer. The queue's retry decision and an upload's
 * own resume decision both read it from here.
 */
export const uploadErrorStatus = (error: unknown): number => {
  if (
    error !== null &&
    typeof error === "object" &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return error.status;
  }
  if (
    error !== null &&
    typeof error === "object" &&
    "response" in error &&
    error.response instanceof Response
  ) {
    return error.response.status;
  }
  return 0;
};

/**
 * Classify upload failures for both automatic and manual retry. HTTP client
 * rejections are permanent, while failures that may clear without changing
 * the file can be attempted again by the user after automatic retries end.
 */
export const uploadFailureDisposition = (
  error: unknown,
): UploadFailureDisposition => {
  if (isCancellation(error)) {
    return "permanent";
  }
  // No usable answer arrived, so the server may have done its part.
  if (APIError.is(error) && error.status === 0) {
    return "retryable";
  }
  // An admission refusal says itself whether another attempt can pass.
  if (APIError.is(error) && isActionAdmissionCode(error.code)) {
    return ACTION_ADMISSION_REFUSALS[error.code].retryable
      ? "retryable"
      : "permanent";
  }
  const status = uploadErrorStatus(error);
  if (status !== 0) {
    return status === HTTP_REQUEST_TIMEOUT ||
      RETRYABLE_BY_HAND.has(status) ||
      status === HTTP_TOO_MANY_REQUESTS ||
      status >= HTTP_SERVER_ERROR_MIN
      ? "retryable"
      : "permanent";
  }
  if (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "NetworkError")
  ) {
    return "retryable";
  }
  if (error instanceof TypeError) {
    return "retryable";
  }
  return "permanent";
};

/**
 * Extract `Retry-After` header value from an error that
 * carries a `headers` property (e.g., an API client result
 * includes a `response: Response` field).
 */
const getRetryAfterSeconds = (error: unknown): number | null => {
  if (
    error !== null &&
    typeof error === "object" &&
    "response" in error &&
    error.response instanceof Response
  ) {
    const header = error.response.headers.get("Retry-After");
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds) && seconds > 0) {
        return seconds;
      }
    }
  }
  return null;
};

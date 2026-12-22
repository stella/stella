import { Result, TaggedError } from "better-result";
import { isbot } from "isbot";
import * as v from "valibot";

import { isAnonymousRequest } from "./anonymous-request";
import {
  SSR_BUSY_CAUSE,
  SSR_BUSY_CAUSE_HEADER,
  type SsrBusyCause,
} from "./ssr-busy";

/**
 * The one owner of server-render admission: how many renders run at once, how
 * many may wait for a slot, and when a slot is free again.
 *
 * A render holds memory from its first loader read until its last byte is
 * sent: route data, the query cache, the React tree and the document. Without
 * a bound, memory follows the arrival rate. With one, at most `total` renders
 * run, at most `queue` requests wait (each for at most `SSR_QUEUE_WAIT_MS`),
 * and every other request is answered at once with 503 and Retry-After,
 * without starting any work.
 *
 * A slot is held until the render's work has stopped, not merely until the
 * viewer has gone: the response body holds it, and so does every piece of
 * work the render hands to `hold` (the loaders and the renderer behind the
 * response). A viewer that disconnects cancels the body, which stops the
 * renderer; the slot returns once the loaders have settled too. Counting the
 * work rather than the connection is what makes the bound a memory bound.
 */

export const SSR_MAX_IN_FLIGHT_ENV = "STELLA_WEB_SSR_MAX_IN_FLIGHT";

/**
 * Conservative for a small web task. The runtime's own memory comes first; a
 * large public document (a long statute with its dehydrated data) can hold
 * tens of megabytes while it renders, so eight at once stay well inside the
 * rest. Renders are CPU-bound, so on a small task more of them at once add
 * latency and memory, not throughput. Raise it per deployment through
 * `STELLA_WEB_SSR_MAX_IN_FLIGHT` once peaks are measured.
 */
export const DEFAULT_SSR_MAX_IN_FLIGHT = 8;

const MIN_SSR_MAX_IN_FLIGHT = 2;
const MAX_SSR_MAX_IN_FLIGHT = 1024;

/**
 * Requests without credentials may hold at most this share of the slots, so a
 * burst of anonymous traffic always leaves room for signed-in viewers.
 */
const ANONYMOUS_SHARE = 0.75;

/** How long a request may wait for a slot before it is refused. */
export const SSR_QUEUE_WAIT_MS = 2000;

/**
 * A slot whose work has not settled by then is returned and reported. A
 * document render ends by its own deadline; a page rendered without one (a
 * request that does not ask for HTML) ends only when its reads time out or
 * its viewer leaves, so a slow API can keep such a slot past this limit, as
 * can work that never settles. Without it, such work would hold its slot
 * until it ends, or forever, and the renderer would refuse every viewer
 * while health checks still pass; a report here means a slow upstream or
 * hung work.
 */
export const SSR_SLOT_OVERDUE_MS = 60_000;

export const SSR_REFUSAL_RETRY_AFTER_SECONDS = 5;

export type SsrAdmissionLimits = {
  /** Renders running at once, across every viewer. */
  total: number;
  /** Of those, renders for requests that carry no credentials. */
  anonymous: number;
  /** Requests that may wait for a slot. */
  queue: number;
  /**
   * Of those, requests without credentials: the rest of the queue is kept
   * for signed-in viewers, so a burst of anonymous traffic never fills it.
   */
  anonymousQueue: number;
  /** A subset of anonymous places, leaving room for viewer bursts. */
  crawlerQueue: number;
};

export class SsrAdmissionConfigError extends TaggedError(
  "SsrAdmissionConfigError",
)<{
  message: string;
}> {}

const maxInFlightSchema = v.optional(
  v.pipe(
    v.string(),
    v.trim(),
    v.digits(),
    v.toNumber(),
    v.integer(),
    v.minValue(MIN_SSR_MAX_IN_FLIGHT),
    v.maxValue(MAX_SSR_MAX_IN_FLIGHT),
  ),
  String(DEFAULT_SSR_MAX_IN_FLIGHT),
);

/**
 * Waiters hold a connection but start no loaders. Three 600 ms batches
 * can start within the two-second deadline. Keep crawlers below two
 * batches so the extra room goes to viewers.
 */
export const ssrAdmissionLimitsFor = (total: number): SsrAdmissionLimits => {
  const anonymous = Math.max(1, Math.floor(total * ANONYMOUS_SHARE));
  const anonymousQueue = 3 * anonymous;
  return {
    total,
    anonymous,
    queue: anonymousQueue + (total - anonymous),
    anonymousQueue,
    crawlerQueue: 2 * anonymous - 1,
  };
};

/** Reads the bound from the server's environment; unset or empty uses the default. */
export const readSsrAdmissionLimits = (
  environment: Readonly<Record<string, string | undefined>>,
): Result<SsrAdmissionLimits, SsrAdmissionConfigError> => {
  const raw = environment[SSR_MAX_IN_FLIGHT_ENV];
  const parsed = v.safeParse(maxInFlightSchema, raw === "" ? undefined : raw);
  if (!parsed.success) {
    return Result.err(
      new SsrAdmissionConfigError({
        message: `${SSR_MAX_IN_FLIGHT_ENV} must be a whole number from ${MIN_SSR_MAX_IN_FLIGHT} to ${MAX_SSR_MAX_IN_FLIGHT}.`,
      }),
    );
  }
  return Result.ok(ssrAdmissionLimitsFor(parsed.output));
};

/** Runs `callback` after `delayMs`; the returned function cancels it. */
export type ScheduleTimeout = (
  callback: () => void,
  delayMs: number,
) => () => void;

export const scheduleTimeout: ScheduleTimeout = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
};

export type SsrRefusalReason = "queue-full" | "queue-deadline";

export type SsrAdmissionState = {
  running: number;
  anonymousRunning: number;
  queued: number;
  anonymousQueued: number;
};

/** Keeps the render's slot until `work` settles, and hands `work` back. */
export type HoldRenderWork = <T>(work: Promise<T>) => Promise<T>;

export type SsrAdmission = {
  limits: SsrAdmissionLimits;
  state: () => SsrAdmissionState;
  /**
   * Runs `render` once a slot is free, or answers 503 without calling it.
   * The slot returns when the response body has ended (sent, failed or
   * cancelled) and every promise passed to `hold` has settled.
   */
  admit: (
    request: Request,
    render: (
      hold: HoldRenderWork,
      startRendering: () => void,
    ) => Promise<Response>,
  ) => Promise<Response>;
};

type CreateSsrAdmissionOptions = {
  limits: SsrAdmissionLimits;
  schedule: ScheduleTimeout;
  waitMs?: number | undefined;
  overdueMs?: number | undefined;
  onRefused?:
    | ((
        reason: SsrRefusalReason,
        state: SsrAdmissionState,
        traffic: Traffic,
      ) => void)
    | undefined;
  onOverdue?: ((state: SsrAdmissionState) => void) | undefined;
  /** Told once per admitted render, when its slot returns. */
  onRendered?: ((render: SsrRenderReport) => void) | undefined;
  /** Milliseconds on a monotonic clock, for render durations. */
  now?: (() => number) | undefined;
};

/** What one admitted render cost, reported when its slot returns. */
export type SsrRenderReport = {
  request: Request;
  /** The status the render answered with; 0 when it failed outright. */
  status: number;
  /** Body bytes sent before the render ended. */
  bytes: number;
  ms: number;
  /** Elapsed from admission. Unreached milestones remain null. */
  renderStartMs: number | null;
  responseReadyMs: number | null;
  bodyEndMs: number | null;
  /** Whether the slot was returned by the overdue limit. */
  overdue: boolean;
};

const emptyTrafficCounts = () => ({ credentialed: 0, viewer: 0, crawler: 0 });
type Traffic = keyof ReturnType<typeof emptyTrafficCounts>;
const waitingTraffic = (request: Request, anonymous: boolean): Traffic => {
  if (!anonymous) {
    return "credentialed";
  }
  return isbot(request.headers.get("user-agent")) ? "crawler" : "viewer";
};

type Waiter = { traffic: Traffic; grant: () => void };

type SlotOutcome = "granted" | "abandoned" | SsrRefusalReason;

export const createSsrAdmission = ({
  limits,
  schedule,
  waitMs = SSR_QUEUE_WAIT_MS,
  overdueMs = SSR_SLOT_OVERDUE_MS,
  onRefused,
  onOverdue,
  onRendered,
  now = () => performance.now(),
}: CreateSsrAdmissionOptions): SsrAdmission => {
  let running = 0;
  let anonymousRunning = 0;
  const queue: Waiter[] = [];
  const state = (): SsrAdmissionState => ({
    running,
    anonymousRunning,
    queued: queue.length,
    anonymousQueued: queue.filter((waiter) => waiter.traffic !== "credentialed")
      .length,
  });
  const hasRoom = (anonymous: boolean) =>
    running < limits.total &&
    (!anonymous || anonymousRunning < limits.anonymous);
  const take = (anonymous: boolean) => {
    running += 1;
    if (anonymous) {
      anonymousRunning += 1;
    }
  };
  // An anonymous waiter blocked by its share cannot hold up a signed-in
  // viewer. Within each priority, the oldest eligible waiter goes first.
  const drain = () => {
    let index = 0;
    while (index < queue.length && running < limits.total) {
      const waiter = queue[index];
      if (waiter !== undefined && hasRoom(waiter.traffic !== "credentialed")) {
        queue.splice(index, 1);
        take(waiter.traffic !== "credentialed");
        waiter.grant();
      } else {
        index += 1;
      }
    }
  };
  const give = (anonymous: boolean) => {
    running -= 1;
    if (anonymous) {
      anonymousRunning -= 1;
    }
    drain();
  };

  const waitForSlot = async (
    request: Request,
    anonymous: boolean,
  ): Promise<SlotOutcome> => {
    if (request.signal.aborted) {
      return "abandoned";
    }
    if (hasRoom(anonymous)) {
      take(anonymous);
      return "granted";
    }
    // A user agent is only a scheduling hint. Crawlers cannot take the last
    // anonymous queue place or delay a viewer already waiting for a slot.
    const traffic = waitingTraffic(request, anonymous);
    const waiting = state();
    if (
      waiting.queued >= limits.queue ||
      (anonymous && waiting.anonymousQueued >= limits.anonymousQueue) ||
      (traffic === "crawler" &&
        queue.filter((waiter) => waiter.traffic === "crawler").length >=
          limits.crawlerQueue)
    ) {
      onRefused?.("queue-full", waiting, traffic);
      return "queue-full";
    }
    const outcome = Promise.withResolvers<SlotOutcome>();
    const settle = (value: SlotOutcome) => {
      cancelDeadline();
      request.signal.removeEventListener("abort", onAbort);
      outcome.resolve(value);
    };
    const waiter: Waiter = { traffic, grant: () => settle("granted") };
    const leave = (value: SlotOutcome) => {
      const index = queue.indexOf(waiter);
      if (index === -1) {
        return;
      }
      queue.splice(index, 1);
      settle(value);
    };
    const onAbort = () => leave("abandoned");
    const firstCrawler =
      traffic === "crawler"
        ? -1
        : queue.findIndex((entry) => entry.traffic === "crawler");
    if (firstCrawler === -1) {
      queue.push(waiter);
    } else {
      queue.splice(firstCrawler, 0, waiter);
    }
    request.signal.addEventListener("abort", onAbort, { once: true });
    const cancelDeadline = schedule(() => leave("queue-deadline"), waitMs);
    const result = await outcome.promise;
    if (result === "queue-deadline") {
      onRefused?.(result, state(), traffic);
    }
    return result;
  };

  const openSlot = (request: Request, anonymous: boolean) => {
    let refs = 1;
    let released = false;
    const startedAt = now();
    const served = { status: 0, bytes: 0 };
    const elapsed = () => Math.round(now() - startedAt);
    let renderStartMs: number | null = null;
    let responseReadyMs: number | null = null;
    let bodyEndMs: number | null = null;
    const release = (overdue = false) => {
      if (released) {
        return;
      }
      released = true;
      cancelOverdue();
      give(anonymous);
      onRendered?.({
        request,
        status: served.status,
        bytes: served.bytes,
        ms: now() - startedAt,
        renderStartMs,
        responseReadyMs,
        bodyEndMs,
        overdue,
      });
    };
    const drop = () => {
      refs -= 1;
      if (refs === 0) {
        release();
      }
    };
    const hold: HoldRenderWork = async (work) => {
      if (!released) {
        refs += 1;
        // Settled either way; the caller awaits `work` itself for its outcome.
        work.then(drop).catch((_workError: unknown) => {
          drop();
        });
      }
      return await work;
    };
    const cancelOverdue = schedule(() => {
      if (released) {
        return;
      }
      release(true);
      onOverdue?.(state());
    }, overdueMs);
    return {
      drop,
      hold,
      served,
      startRendering: () => {
        renderStartMs = elapsed();
      },
      ready: () => {
        responseReadyMs = elapsed();
      },
      endBody: () => {
        bodyEndMs = elapsed();
        drop();
      },
    };
  };

  return {
    limits,
    state,
    admit: async (request, render) => {
      const anonymous = isAnonymousRequest(request);
      const outcome = await waitForSlot(request, anonymous);
      if (outcome === "abandoned") {
        return refusedRenderResponse(null);
      }
      if (outcome !== "granted") {
        return refusedRenderResponse(SSR_BUSY_CAUSE.ADMISSION);
      }
      const slot = openSlot(request, anonymous);
      const rendering = render(slot.hold, slot.startRendering);
      // A render that rejects has no body to hold its slot; awaiting it below
      // still hands the rejection to the server, which answers 500.
      rendering.catch((_renderError: unknown) => {
        slot.drop();
      });
      const response = await rendering;
      slot.ready();
      slot.served.status = response.status;
      return releaseWithBody(response, request.signal, slot.endBody, (size) => {
        slot.served.bytes += size;
      });
    },
  };
};

/** The answer to a request the server will not render now. */
export const refusedRenderResponse = (cause: SsrBusyCause | null): Response =>
  new Response("Busy, retry shortly.\n", {
    status: 503,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "Retry-After": String(SSR_REFUSAL_RETRY_AFTER_SECONDS),
      ...(cause === null ? {} : { [SSR_BUSY_CAUSE_HEADER]: cause }),
    },
  });

// Hands the caller the reader and with it the lock: `releaseWithBody`
// releases it on every way the body ends, and cancels the source on every
// way but the end of the body.
const lockBody = (body: ReadableStream<Uint8Array>) => body.getReader();

// Forwards the body chunk by chunk and calls `done` exactly once: when it
// ends, fails, is cancelled by the server, or its viewer disconnects. A
// response produced after its viewer left is never read, so the disconnect
// cancels it here; cancelling the source stops the renderer behind it.
const releaseWithBody = (
  response: Response,
  signal: AbortSignal,
  done: () => void,
  sent: (bytes: number) => void,
): Response => {
  if (response.body === null) {
    done();
    return response;
  }
  const reader = lockBody(response.body);
  let finished = false;
  const isFinished = () => finished;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const finish = (): boolean => {
    if (finished) {
      return false;
    }
    finished = true;
    signal.removeEventListener("abort", onAbort);
    done();
    return true;
  };
  const stop = (reason: unknown) => {
    if (!finish()) {
      return;
    }
    reader.cancel(reason).catch((_cancelError: unknown) => {
      // The source already failed or closed; the slot is returned either way.
    });
    reader.releaseLock();
  };
  const onAbort = () => {
    if (finished) {
      return;
    }
    stop(signal.reason);
    controller?.error(signal.reason);
  };
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
    async pull(streamController) {
      if (isFinished()) {
        return;
      }
      const read = await Result.tryPromise({
        try: async () => await reader.read(),
        catch: (error) => error,
      });
      if (isFinished()) {
        return;
      }
      if (read.isErr()) {
        finish();
        reader.releaseLock();
        streamController.error(read.error);
        return;
      }
      if (read.value.done) {
        finish();
        reader.releaseLock();
        streamController.close();
        return;
      }
      sent(read.value.value.byteLength);
      streamController.enqueue(read.value.value);
    },
    cancel(reason) {
      stop(reason);
    },
  });
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    onAbort();
  }
  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
};

type CoalescedRefusalOptions = {
  intervalMs: number;
  schedule: ScheduleTimeout;
  /** Emit buffered events and return whether any were recorded. */
  flush: () => boolean;
};

/** Emits the first refusal immediately and batches further refusals. */
export const coalesceSsrRefusalLog = ({
  intervalMs,
  schedule,
  flush,
}: CoalescedRefusalOptions) => {
  let open = false;
  const flushWindow = () => {
    open = flush();
    if (open) {
      schedule(flushWindow, intervalMs);
    }
  };
  return () => {
    if (!open) {
      flushWindow();
    }
  };
};

type RefusalLogOptions = Omit<CoalescedRefusalOptions, "flush"> & {
  limits: SsrAdmissionLimits;
  writeDiagnostic: (line: string) => void;
};

/**
 * Writes one structured line for the first refusal, then at most one per
 * interval with the refusals since the previous line, so an overload cannot
 * flood the log and the `refused` fields still add up to every refusal.
 */
export const createSsrRefusalLog = ({
  limits,
  intervalMs,
  schedule,
  writeDiagnostic,
}: RefusalLogOptions) => {
  let byTraffic = emptyTrafficCounts();
  let queueFull = 0;
  let queueDeadline = 0;
  let latest: SsrAdmissionState | undefined;
  const record = coalesceSsrRefusalLog({
    intervalMs,
    schedule,
    flush: () => {
      const refused = queueFull + queueDeadline;
      if (refused === 0 || latest === undefined) {
        return false;
      }
      writeDiagnostic(
        `${JSON.stringify({
          severity: "WARNING",
          message: "ssr.admission_refused",
          cause: SSR_BUSY_CAUSE.ADMISSION,
          refused,
          queueFull,
          queueDeadline,
          byTraffic,
          running: latest.running,
          anonymousRunning: latest.anonymousRunning,
          queued: latest.queued,
          limit: limits.total,
          anonymousLimit: limits.anonymous,
          queueLimit: limits.queue,
        })}\n`,
      );
      byTraffic = emptyTrafficCounts();
      queueFull = 0;
      queueDeadline = 0;
      return true;
    },
  });
  return (
    reason: SsrRefusalReason,
    state: SsrAdmissionState,
    traffic: Traffic,
  ) => {
    byTraffic[traffic] += 1;
    if (reason === "queue-full") {
      queueFull += 1;
    } else {
      queueDeadline += 1;
    }
    latest = state;
    record();
  };
};

// The public law sections and per-country kinds a logged path may name;
// every other address logs as one family.
const LAW_SECTIONS: readonly string[] = ["cases", "coverage"];
const LAW_KINDS: readonly string[] = ["cases", "courts", "statutes"];
const COUNTRY_SEGMENT = /^[a-z]{3}$/u;

/**
 * The family a path belongs to, for logs, from a closed set: under `/law` a
 * known section or the EU or a three-letter country with a known kind
 * (`/law/svk/statutes`), `/` for the home page, and `/other` for any other
 * address, so a log never carries text a caller typed into an address.
 */
export const renderFamily = (pathname: string): string => {
  const [first, second, third] = pathname
    .split("/")
    .filter((segment) => segment !== "");
  if (first === undefined) {
    return "/";
  }
  if (first !== "law") {
    return "/other";
  }
  if (second === undefined) {
    return "/law";
  }
  if (LAW_SECTIONS.includes(second)) {
    return `/law/${second}`;
  }
  if (second !== "eu" && !COUNTRY_SEGMENT.test(second)) {
    return "/law/other";
  }
  if (third === undefined) {
    return `/law/${second}`;
  }
  return `/law/${second}/${LAW_KINDS.includes(third) ? third : "other"}`;
};

/** A render at least this slow or this large is logged when it ends. */
const SLOW_RENDER_MS = 500;
const LARGE_RENDER_BYTES = 1024 * 1024;

type RenderReportLogOptions = {
  writeDiagnostic: (line: string) => void;
  /** The process's memory when the line is written. */
  memory: () => { rss: number; heapUsed: number };
};

/**
 * Writes one structured line for each slow, large or overdue render as its
 * slot returns, with the process's memory at that moment, so a memory peak
 * can be matched to the renders that ended around it. No request data
 * beyond the path's family.
 */
export const createRenderReportLog =
  ({ writeDiagnostic, memory }: RenderReportLogOptions) =>
  (report: SsrRenderReport) => {
    if (
      !report.overdue &&
      report.ms < SLOW_RENDER_MS &&
      report.bytes < LARGE_RENDER_BYTES
    ) {
      return;
    }
    const { rss, heapUsed } = memory();
    writeDiagnostic(
      `${JSON.stringify({
        severity: "INFO",
        message: "ssr.render_done",
        route: renderFamily(new URL(report.request.url).pathname),
        status: report.status,
        bytes: report.bytes,
        ms: Math.round(report.ms),
        renderStartMs: report.renderStartMs,
        responseReadyMs: report.responseReadyMs,
        bodyEndMs: report.bodyEndMs,
        overdue: report.overdue,
        rss,
        heapUsed,
      })}\n`,
    );
  };

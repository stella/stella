import { panic, Result, TaggedError } from "better-result";

import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { declareFingerprintFields } from "@stll/errors";
import { coordinationKey } from "@stll/redis-config/keys";
import { sha256Hex } from "@stll/sha256/bun";

import { env } from "@/api/env";
import { detached } from "@/api/lib/analytics/capture";
import { contextStore } from "@/api/lib/async-context/context-stores";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { McpRequestContext } from "@/api/mcp/context";

import {
  type AdmissionTiming,
  concurrencyBusyError,
  concurrencyBusyRefusal,
  concurrencyWaitingRefusal,
  defaultAdmissionTiming,
  executeAdmissionCommand,
  type LeaseDegradation,
  QUEUED_ACQUIRE_SCRIPT,
  RELEASE_SCRIPT,
  withAcquiredConcurrencyLease,
} from "./concurrency-lease";

const PUBLIC_READ_LEASE_MS = 30_000;
export const PUBLIC_READ_RETRY_CAP_MS = 5000;

// Bound retained request state to five full default queues per API process.
const PROCESS_WAIT_LIMIT = 500;
const SLOT_POLL_MIN_MS = 75;
const SLOT_POLL_MAX_MS = 125;
/** How long a place in the line outlives its last attempt: a poll, a command
 *  that ran into its timeout, and a slow turn of the event loop. */
const LINE_PLACE_MS = 1000;

export const WAITING_READS_PER_SLOT = 25;

type PublicReadDegradation = {
  phase: "acquire" | LeaseDegradation["phase"];
  reason: LeaseDegradation["reason"];
};

type PublicReadAdmissionOutcome<T> =
  | { status: "leased"; value: T }
  | { status: "degraded"; degradation: PublicReadDegradation; value: T };

class PublicReadAdmissionCoordinationError extends TaggedError(
  "PublicReadAdmissionCoordinationError",
)<{
  message: string;
  phase: PublicReadDegradation["phase"];
  outcome: "degraded" | "lease_lost" | "cleanup_failed";
  reason: PublicReadDegradation["reason"] | "definite_loss";
}> {
  static {
    declareFingerprintFields(this, ["phase", "reason"]);
  }
}

const DEGRADED_FAILURE = failureSink({
  event: "mcp.public_read.admission_degraded",
  expected: [],
});
const LEASE_LOST_FAILURE = failureSink({
  event: "mcp.public_read.lease_lost",
  expected: [],
});

const ACQUIRE_CLEANUP_FAILURE = failureSink({
  event: "mcp.public_read.acquire_cleanup_failed",
  expected: [],
});

type PlaceCleanupOptions = Pick<
  Parameters<typeof executeAdmissionCommand>[0],
  "keys" | "redis" | "redisReady" | "scheduleTimeout"
> & { leaseId: string };

/** Give up whatever an attempt may have left: a lease, or a place in the line. */
const releasePlace = async ({
  keys,
  leaseId,
  redis,
  redisReady,
  scheduleTimeout,
}: PlaceCleanupOptions): Promise<void> => {
  const released = await executeAdmissionCommand({
    script: RELEASE_SCRIPT,
    keys,
    args: [leaseId],
    redis,
    redisReady,
    scheduleTimeout,
  });
  if (Result.isOk(released) && released.value === 1) {
    return;
  }
  const reason = Result.isError(released) ? "unavailable" : "invalid_reply";
  observeFailure(
    new PublicReadAdmissionCoordinationError({
      message: "Public-read admission cleanup failed",
      outcome: "cleanup_failed",
      phase: "release",
      reason,
    }),
    {
      sink: ACQUIRE_CLEANUP_FAILURE,
      ctx: { source: "mcp_public_read", phase: "release", operation: reason },
    },
  );
};

/**
 * Who a public-law MCP read is charged to, hashed. OAuth client IDs come from
 * verified session claims, never tool arguments; other authenticated
 * credentials for one user share the same caller pool.
 */
export const mcpPublicReadCallerKey = (
  caller: Pick<McpRequestContext, "organizationId" | "userId" | "clientId">,
): string =>
  sha256Hex(
    JSON.stringify([
      caller.organizationId,
      caller.userId,
      caller.clientId ?? null,
    ]),
  );

const slotWaitSink = contextStore<(waitedMs: number) => void>(
  "public-read.slot-wait-sink",
);

export const runWithPublicReadSlotWaitSink = <T>(
  sink: (waitedMs: number) => void,
  fn: () => T,
): T => slotWaitSink.run(sink, fn);

/** Report a wait the request itself was held for. */
export const reportPublicReadSlotWait = (waitedMs: number): void => {
  slotWaitSink.getStore()?.(waitedMs);
};

/** How long a read that finds no slot waits for one. */
export type PublicReadSlotWait =
  /** Answer the refusal at once. */
  | { type: "none" }
  /** A request waits on it: at most `maxMs`, and not at all behind a full line. */
  | { type: "bounded"; maxMs: number };

type Line = { running: number; queue: Set<(value: undefined) => void> };

// Strict FIFO locally. Only the head competes for a persistent store rank,
// so order across processes is approximate. Local releases need no polling.
export const createPublicReadLines = () => ({
  callers: new Map<string, Line>(),
  waiting: 0,
});
const processLines = createPublicReadLines();

type StoreReply = Result<unknown, unknown>;

const startWaitEnd = (
  deadline: number,
  timing: AdmissionTiming,
  signal: AbortSignal | undefined,
) => {
  const ended = Promise.withResolvers<"ended">();
  const end = () => {
    ended.resolve("ended");
  };
  const cancelDeadline = Number.isFinite(deadline)
    ? timing.schedule(end, Math.max(0, deadline - timing.now()))
    : () => undefined;
  signal?.addEventListener("abort", end, { once: true });
  return {
    reached: ended.promise,
    // Read from the clock: a late timer does not make the wait longer.
    isOver: () => signal?.aborted === true || timing.now() >= deadline,
    stop: () => {
      cancelDeadline();
      signal?.removeEventListener("abort", end);
    },
  };
};

type AwaitSlotOptions = {
  /** One attempt; `placeMs` above zero takes or keeps a place in the line. */
  attempt: (placeMs: number) => Promise<StoreReply>;
  /** Give up what `last` left once the store has answered it; not awaited. */
  leaveLine: (last: Promise<StoreReply>) => void;
  maxMs: number;
  slot: string;
  limit: number;
  lineLength: number;
  lines: ReturnType<typeof createPublicReadLines>;
  onWaited: McpPublicReadAdmissionOptions<unknown>["onWaited"];
  timing: AdmissionTiming;
  random: () => number;
  signal: AbortSignal | undefined;
};

const awaitSlot = async ({
  attempt,
  leaveLine,
  maxMs,
  slot,
  limit,
  lineLength,
  lines,
  onWaited,
  timing,
  random,
  signal,
}: AwaitSlotOptions) => {
  const line = lines.callers.get(slot) ?? {
    running: 0,
    queue: new Set<(value: undefined) => void>(),
  };

  const queued = line.running + line.queue.size >= limit;
  if (
    line.queue.size >= lineLength ||
    lines.waiting >= PROCESS_WAIT_LIMIT ||
    (queued && maxMs <= 0)
  ) {
    onWaited?.(0);
    return {
      type: "refused",
      error: concurrencyBusyError(PUBLIC_READ_RETRY_CAP_MS),
    } as const;
  }
  lines.callers.set(slot, line);
  const started = timing.now();
  const deadline = maxMs > 0 ? started + maxMs : Infinity;
  const end = startWaitEnd(deadline, timing, signal);
  const turn = Promise.withResolvers<undefined>();

  const advance = () => {
    if (line.running < limit) {
      line.queue.values().next().value?.(undefined);
    }
    if (!line.running && !line.queue.size) {
      lines.callers.delete(slot);
    }
  };
  lines.waiting++;
  line.queue.add(turn.resolve);
  const behind = maxMs > 0 && (queued || line.queue.size > 1);
  let refusal: ReturnType<typeof concurrencyBusyError> | undefined;
  let attemptAt = started;

  const acquire = async () => {
    let last: Promise<StoreReply> | undefined;
    if (behind) {
      await Promise.race([turn.promise, end.reached]);
    }
    while (!end.isOver()) {
      attemptAt = timing.now();
      last = attempt(maxMs > 0 ? LINE_PLACE_MS : 0);
      const reply = await Promise.race([last, end.reached]);
      if (reply === "ended" || end.isOver()) {
        break;
      }
      if (Result.isError(reply)) {
        return { type: "uncertain", reason: "unavailable" } as const;
      }
      if (reply.value === 1) {
        return { type: "leased" } as const;
      }
      const waiting = concurrencyWaitingRefusal(reply.value);
      if (!waiting || maxMs <= 0) {
        const busy = waiting ?? concurrencyBusyRefusal(reply.value);
        return busy
          ? ({ type: "refused", error: busy } as const)
          : ({ type: "uncertain", reason: "invalid_reply" } as const);
      }

      refusal = waiting;
      const polled = Promise.withResolvers<undefined>();
      const cancelPoll = timing.schedule(
        () => {
          polled.resolve(undefined);
        },
        backoffDelay(0, {
          baseMs: SLOT_POLL_MAX_MS,
          jitter: {
            type: "full",
            random: random(),
            minMs: SLOT_POLL_MIN_MS,
            rounding: "floor",
          },
        }),
      );
      await Promise.race([polled.promise, end.reached]);
      cancelPoll();
    }
    if (last) {
      leaveLine(last);
    }
    const error: unknown = signal?.aborted
      ? signal.reason
      : (refusal ?? concurrencyBusyError(PUBLIC_READ_RETRY_CAP_MS));
    return { type: "refused", error } as const;
  };
  const acquired = await acquire();
  end.stop();
  line.queue.delete(turn.resolve);
  lines.waiting--;
  if (acquired.type !== "refused") {
    line.running++;
  }
  advance();
  onWaited?.(behind || refusal || end.isOver() ? timing.now() - started : 0);
  if (acquired.type === "refused") {
    return acquired;
  }
  const release = () => {
    line.running--;
    advance();
  };
  return { ...acquired, attemptAt, release };
};

type McpPublicReadAdmissionOptions<T> = {
  caller: Pick<McpRequestContext, "organizationId" | "userId" | "clientId">;
  signal?: AbortSignal | undefined;
  run: (signal: AbortSignal) => Promise<T>;
  /** What to do without a free slot; by default, refuse at once. */
  wait?: PublicReadSlotWait;
  /** Told the time spent waiting for a slot, before `run` or the refusal. */
  onWaited?: (waitedMs: number) => void;
  lines?: ReturnType<typeof createPublicReadLines>;
  limit?: number;
  leaseMs?: number;
  timing?: AdmissionTiming;
  random?: () => number;
  redis?: Parameters<typeof executeAdmissionCommand>[0]["redis"];
  redisReady?: Parameters<typeof executeAdmissionCommand>[0]["redisReady"];
  /** The clock of the store commands' own timeout. */
  scheduleTimeout?: Parameters<
    typeof executeAdmissionCommand
  >[0]["scheduleTimeout"];
};

export const withMcpPublicReadAdmission = async <T>({
  caller,
  signal,
  run,
  wait = { type: "none" },
  onWaited,
  lines = processLines,
  limit = env.MCP_PUBLIC_READ_CALLER_CONCURRENCY,
  leaseMs = PUBLIC_READ_LEASE_MS,
  timing = defaultAdmissionTiming,
  random = Math.random,
  redis,
  redisReady,
  scheduleTimeout,
}: McpPublicReadAdmissionOptions<T>): Promise<
  Result<PublicReadAdmissionOutcome<T>, unknown>
> => {
  if (signal?.aborted) {
    // Nobody is left to answer, so the store is not asked.
    return Result.err(signal.reason);
  }
  const slot = mcpPublicReadCallerKey(caller);
  const maxMs = wait.type === "bounded" ? wait.maxMs : 0;
  const lineLength = Math.min(100, limit * WAITING_READS_PER_SLOT);
  const key = (suffix: string) =>
    coordinationKey({ scope: "action-admission", slot, suffix });
  const leaseKey = key("mcp-public-read");
  const keys = [
    leaseKey,
    key("mcp-public-read:waiting"),
    key("mcp-public-read:places"),
  ];
  const leaseId = Bun.randomUUIDv7();
  /** After `last`, if given, so the store cannot grant it after the release. */
  const releaseLeftover = (last?: Promise<unknown>) => {
    detached(async () => {
      await Promise.allSettled([last]);
      await releasePlace({ keys, leaseId, redis, redisReady, scheduleTimeout });
    }, "mcp-public-read.acquire-cleanup");
  };

  const acquired = await awaitSlot({
    attempt: async (placeMs) =>
      await executeAdmissionCommand({
        script: QUEUED_ACQUIRE_SCRIPT,
        keys,
        args: [
          String(leaseMs),
          String(limit),
          leaseId,
          String(placeMs),
          String(lineLength),
          String(PUBLIC_READ_RETRY_CAP_MS),
        ],
        redis,
        redisReady,
        scheduleTimeout,
        // The store may grant it after the cleanup that follows the timeout.
        onAbandoned: releaseLeftover,
      }),
    leaveLine: releaseLeftover,
    maxMs,
    slot,
    limit,
    lineLength,
    lines,
    onWaited,
    timing,
    random,
    signal,
  });
  let admission:
    | { status: "leased" }
    | { status: "lease_lost" }
    | { status: "degraded"; degradation: PublicReadDegradation } = {
    status: "leased",
  };
  const degraded = (event: PublicReadDegradation) => {
    if (admission.status !== "leased") {
      return;
    }
    admission = { status: "degraded", degradation: event };
    // Coordination context is closed and contains no caller or command data.
    observeFailure(
      new PublicReadAdmissionCoordinationError({
        message: "Public-read admission is degraded",
        outcome: "degraded",
        ...event,
      }),
      {
        sink: DEGRADED_FAILURE,
        ctx: {
          source: "mcp_public_read",
          phase: event.phase,
          operation: event.reason,
        },
      },
    );
  };
  const lost = () => {
    if (admission.status !== "leased") {
      return;
    }
    admission = { status: "lease_lost" };
    observeFailure(
      new PublicReadAdmissionCoordinationError({
        message: "Public-read lease was lost",
        outcome: "lease_lost",
        phase: "renewal",
        reason: "definite_loss",
      }),
      {
        sink: LEASE_LOST_FAILURE,
        ctx: {
          source: "mcp_public_read",
          phase: "renewal",
          operation: "definite_loss",
        },
      },
    );
  };
  const runUnleased = async (event: PublicReadDegradation) => {
    degraded(event);
    // The store may complete an uncertain acquire; cleanup must not delay the read.
    releaseLeftover();
    const outcome = await Result.tryPromise({
      try: async () => {
        const requestSignal = signal ?? new AbortController().signal;
        requestSignal.throwIfAborted();
        return await run(requestSignal);
      },
      catch: (error: unknown) => error,
    });
    return outcome.map(
      (value) => ({ status: "degraded", degradation: event, value }) as const,
    );
  };
  switch (acquired.type) {
    case "leased":
      break;
    case "refused":
      return Result.err(acquired.error);
    case "uncertain":
      return await runUnleased({
        phase: "acquire",
        reason: acquired.reason,
      }).finally(acquired.release);
    default:
      acquired satisfies never;
      return panic("Unhandled public-read slot attempt");
  }
  const outcome = await withAcquiredConcurrencyLease({
    availability: { type: "best_effort", onDegraded: degraded, onLost: lost },
    leaseMs,
    leaseId,
    initialAttemptAt: acquired.attemptAt,
    timing,
    // The shared lease scripts renew two pools; a caller has one.
    execute: async (script, args) =>
      await executeAdmissionCommand({
        script,
        keys: [leaseKey, leaseKey],
        args,
        redis,
        redisReady,
        scheduleTimeout,
      }),
    run: async (leaseSignal) => {
      const combined =
        signal === undefined
          ? leaseSignal
          : AbortSignal.any([signal, leaseSignal]);
      combined.throwIfAborted();
      return await run(combined);
    },
  }).finally(acquired.release);
  return outcome.map((value): PublicReadAdmissionOutcome<T> =>
    admission.status === "degraded"
      ? { status: "degraded", degradation: admission.degradation, value }
      : { status: "leased", value },
  );
};

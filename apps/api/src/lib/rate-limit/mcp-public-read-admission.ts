import { panic, Result, TaggedError } from "better-result";

import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { declareFingerprintFields } from "@stll/errors";
import { coordinationKey } from "@stll/redis-config/keys";
import { sha256Hex } from "@stll/sha256/bun";

import { env } from "@/api/env";
import { detached } from "@/api/lib/analytics/capture";
import { contextStore } from "@/api/lib/async-context/context-stores";
import type { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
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
/**
 * The most a refused read is told to wait: how long a held slot is expected to
 * stay held. Public reads free their slots within seconds, while the lease's
 * expiry is a renewal horizon about a lease ahead, not when the read ends. It
 * stays above a request's own slot wait, so a read that has just waited for a
 * slot is not told to come back sooner than it waited.
 */
export const PUBLIC_READ_RETRY_CAP_MS = 5000;
/**
 * How often a waiting read asks the store again. Slots free on any API task, so
 * a waiter learns of one by asking; a freed slot stays idle at most the longer
 * of these. The spread keeps reads sent together from asking together.
 */
const SLOT_POLL_MIN_MS = 75;
const SLOT_POLL_MAX_MS = 125;
/** How long a place in the line outlives its last attempt: a poll, a command
 *  that ran into its timeout, and a slow turn of the event loop. */
const LINE_PLACE_MS = 1000;
/**
 * Reads that may wait per slot. Reads deeper in the line would seldom reach a
 * slot inside a request's wait, so they are told at once instead.
 */
const WAITING_READS_PER_SLOT = 4;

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

/**
 * Run `fn` with the time its request spent waiting for a slot reported to
 * `sink`, so a call can say how much of its time was waiting.
 */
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
  /**
   * A request with no time to wait: answer the refusal at once, and answer
   * busy should the store not have replied within `withinMs`, the time the
   * request has left.
   */
  | { type: "once"; withinMs: number }
  /** A request waits on it: at most `maxMs`, and not at all behind a full line. */
  | { type: "bounded"; maxMs: number };

const slotWaitBounds = (wait: PublicReadSlotWait, limit: number) => {
  switch (wait.type) {
    case "none":
      return { maxMs: 0, lineLength: 0, attemptMs: Number.POSITIVE_INFINITY };
    case "once":
      return { maxMs: 0, lineLength: 0, attemptMs: wait.withinMs };
    case "bounded":
      return {
        maxMs: wait.maxMs,
        lineLength: limit * WAITING_READS_PER_SLOT,
        attemptMs: Number.POSITIVE_INFINITY,
      };
    default:
      wait satisfies never;
      return panic("Unhandled public-read slot wait");
  }
};

type SlotAttempt =
  | { type: "leased"; attemptAt: number }
  | { type: "refused"; refusal: ActionAdmissionError }
  | { type: "uncertain"; reason: PublicReadDegradation["reason"] };

type StoreReply = Result<unknown, unknown>;

/**
 * The one end of a wait: its deadline or its caller's abort, whichever comes
 * first. Pauses and attempts alike race it, so neither can outlast the wait.
 */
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
  /** How long an attempt without a wait may take before the read is busy. */
  attemptMs: number;
  timing: AdmissionTiming;
  random: () => number;
  signal: AbortSignal | undefined;
};

/**
 * Ask for a slot until one is held, the wait ends, or the store is lost.
 *
 * The wait is counted from the first attempt, and nothing the store says past
 * its end counts: the read answers busy at the deadline even while an attempt,
 * the first included, is under way, and a slot that attempt still gets is given
 * back, since the time left belongs to the work. Without a wait there is one
 * attempt, which ends at `attemptMs` or the command's own deadline.
 */
const awaitSlot = async ({
  attempt,
  leaveLine,
  maxMs,
  attemptMs,
  timing,
  random,
  signal,
}: AwaitSlotOptions): Promise<{ slot: SlotAttempt; waitedMs: number }> => {
  const startedAt = timing.now();
  const readReply = (reply: StoreReply, attemptAt: number) => {
    if (Result.isError(reply)) {
      return { type: "uncertain", reason: "unavailable" } as const;
    }
    if (reply.value === 1) {
      return { type: "leased", attemptAt } as const;
    }
    const waiting = concurrencyWaitingRefusal(reply.value);
    if (waiting !== null) {
      return { type: "waiting", refusal: waiting } as const;
    }
    const refusal = concurrencyBusyRefusal(reply.value);
    return refusal === null
      ? ({ type: "uncertain", reason: "invalid_reply" } as const)
      : ({ type: "refused", refusal } as const);
  };

  // The answer should the store not have said anything by the deadline.
  let refusal = concurrencyBusyError(LINE_PLACE_MS);
  const gaveUp = (last: Promise<StoreReply>) => {
    leaveLine(last);
    return {
      slot: { type: "refused", refusal } as const,
      waitedMs: timing.now() - startedAt,
    };
  };
  if (maxMs <= 0) {
    // A caller that cancels meanwhile is answered with its own reason once
    // the attempt is decided, as a read that got its slot would be.
    const attemptEnd = startWaitEnd(startedAt + attemptMs, timing, undefined);
    try {
      const last = attempt(0);
      const reply = await Promise.race([last, attemptEnd.reached]);
      if (reply === "ended" || attemptEnd.isOver()) {
        return gaveUp(last);
      }
      const only = readReply(reply, startedAt);
      return {
        slot:
          only.type === "waiting"
            ? { type: "refused", refusal: only.refusal }
            : only,
        waitedMs: 0,
      };
    } finally {
      attemptEnd.stop();
    }
  }
  const waitEnd = startWaitEnd(startedAt + maxMs, timing, signal);
  try {
    for (let asked = 1; ; asked += 1) {
      const attemptAt = timing.now();
      const last = attempt(LINE_PLACE_MS);
      const reply = await Promise.race([last, waitEnd.reached]);
      if (reply === "ended" || waitEnd.isOver()) {
        return gaveUp(last);
      }
      const state = readReply(reply, attemptAt);
      if (state.type !== "waiting") {
        return {
          slot: state,
          // Decided at the first attempt: not waited for.
          waitedMs: asked === 1 ? 0 : timing.now() - startedAt,
        };
      }
      ({ refusal } = state);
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
      await Promise.race([polled.promise, waitEnd.reached]);
      cancelPoll();
      if (waitEnd.isOver()) {
        return gaveUp(last);
      }
    }
  } finally {
    waitEnd.stop();
  }
};

type McpPublicReadAdmissionOptions<T> = {
  caller: Pick<McpRequestContext, "organizationId" | "userId" | "clientId">;
  signal?: AbortSignal | undefined;
  run: (signal: AbortSignal) => Promise<T>;
  /** What to do without a free slot; by default, refuse at once. */
  wait?: PublicReadSlotWait;
  /** Told the time spent waiting for a slot, before `run` or the refusal. */
  onWaited?: (waitedMs: number) => void;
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

/**
 * Run a public-law read under one of its caller's slots. A wait holds no slot
 * and starts nothing, so it adds no load beyond the store's.
 */
export const withMcpPublicReadAdmission = async <T>({
  caller,
  signal,
  run,
  wait = { type: "none" },
  onWaited,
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
  const leaseKey = coordinationKey({
    scope: "action-admission",
    slot,
    suffix: "mcp-public-read",
  });
  const lineKey = coordinationKey({
    scope: "action-admission",
    slot,
    suffix: "mcp-public-read:waiting",
  });
  const placesKey = coordinationKey({
    scope: "action-admission",
    slot,
    suffix: "mcp-public-read:places",
  });
  const keys = [leaseKey, lineKey, placesKey];
  const leaseId = Bun.randomUUIDv7();
  /** After `last`, if given, so the store cannot grant it after the release. */
  const releaseLeftover = (last?: Promise<unknown>) => {
    detached(async () => {
      await Promise.allSettled([last]);
      await releasePlace({ keys, leaseId, redis, redisReady, scheduleTimeout });
    }, "mcp-public-read.acquire-cleanup");
  };
  const { maxMs, lineLength, attemptMs } = slotWaitBounds(wait, limit);
  const { slot: acquired, waitedMs } = await awaitSlot({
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
    attemptMs,
    timing,
    random,
    signal,
  });
  onWaited?.(waitedMs);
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
      return Result.err(acquired.refusal);
    case "uncertain":
      return await runUnleased({ phase: "acquire", reason: acquired.reason });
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
  });
  return outcome.map((value) => {
    switch (admission.status) {
      case "leased":
      case "lease_lost":
        return { status: "leased", value } as const;
      case "degraded":
        return {
          status: "degraded",
          degradation: admission.degradation,
          value,
        } as const;
      default:
        admission satisfies never;
        return panic("Unhandled public-read admission outcome");
    }
  });
};

import { panic, Result, TaggedError } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";

import { declareFingerprintFields } from "@stll/errors";
import { coordinationKey } from "@stll/redis-config/keys";
import { sha256Hex } from "@stll/sha256/bun";

import { env } from "@/api/env";
import { detached } from "@/api/lib/analytics/capture";
import type { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { McpRequestContext } from "@/api/mcp/context";

import {
  type AdmissionTiming,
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
const PUBLIC_READ_ACQUIRE_CLEANUP_TIMEOUT_MS = 250;
/**
 * How often a waiting read asks the store again. Slots free on any API task, so
 * a waiter learns of one by asking; a freed slot stays idle at most this long.
 */
const SLOT_POLL_MS = 100;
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
  "keys" | "redis" | "redisReady"
> & { leaseId: string };

/** Give up whatever an attempt may have left: a lease, or a place in the line. */
const releasePlace = async ({
  keys,
  leaseId,
  redis,
  redisReady,
}: PlaceCleanupOptions): Promise<void> => {
  const released = await executeAdmissionCommand({
    script: RELEASE_SCRIPT,
    keys,
    args: [leaseId],
    redis,
    redisReady,
    commandTimeoutMs: PUBLIC_READ_ACQUIRE_CLEANUP_TIMEOUT_MS,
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

const slotWaitSink = new AsyncLocalStorage<(waitedMs: number) => void>();

/**
 * Run `fn` with the time its request spent waiting for a slot reported to
 * `sink`, so a call can say how much of its time was waiting.
 */
export const runWithPublicReadSlotWaitSink = <T>(
  sink: (waitedMs: number) => void,
  fn: () => T,
): T => slotWaitSink.run(sink, fn);

/**
 * Report a wait the request itself was held for. Detached work does not: its
 * waits overlap each other and outlive the call.
 */
export const reportPublicReadSlotWait = (waitedMs: number): void => {
  slotWaitSink.getStore()?.(waitedMs);
};

/** How long a read that finds no slot waits for one. */
export type PublicReadSlotWait =
  /** Answer the refusal at once. */
  | { type: "none" }
  /** A request waits on it: at most `maxMs`, and not at all behind a full line. */
  | { type: "bounded"; maxMs: number }
  /**
   * Detached work: until its signal aborts. It always gets a place, since its
   * own gate (`mcp/public-read-continuation.ts`) bounds how much there is.
   */
  | { type: "until_aborted" };

const slotWaitBounds = (wait: PublicReadSlotWait, limit: number) => {
  switch (wait.type) {
    case "none":
      return { maxMs: 0, lineLength: 0 };
    case "bounded":
      return { maxMs: wait.maxMs, lineLength: limit * WAITING_READS_PER_SLOT };
    case "until_aborted":
      return {
        maxMs: Number.POSITIVE_INFINITY,
        lineLength: Number.MAX_SAFE_INTEGER,
      };
    default:
      wait satisfies never;
      return panic("Unhandled public-read slot wait");
  }
};

/** Wait on the admission clock, or until `signal` aborts. */
const pause = async (
  delayMs: number,
  timing: AdmissionTiming,
  signal: AbortSignal | undefined,
): Promise<void> => {
  const ended = Promise.withResolvers<undefined>();
  const end = () => {
    ended.resolve(undefined);
  };
  const cancel = timing.schedule(end, delayMs);
  signal?.addEventListener("abort", end, { once: true });
  if (signal?.aborted) {
    end();
  }
  await ended.promise;
  cancel();
  signal?.removeEventListener("abort", end);
};

type SlotAttempt =
  | { type: "leased"; attemptAt: number }
  | { type: "refused"; refusal: ActionAdmissionError }
  | { type: "uncertain"; reason: PublicReadDegradation["reason"] };

type AwaitSlotOptions = {
  /** One attempt; `placeMs` above zero takes or keeps a place in the line. */
  attempt: (placeMs: number) => Promise<Result<unknown, unknown>>;
  /** Give the place up; never awaited, as it also lapses on its own. */
  leaveLine: () => void;
  maxMs: number;
  timing: AdmissionTiming;
  signal: AbortSignal | undefined;
};

/** Ask for a slot until one is held, the wait ends, or the store is lost. */
const awaitSlot = async ({
  attempt,
  leaveLine,
  maxMs,
  timing,
  signal,
}: AwaitSlotOptions): Promise<{ slot: SlotAttempt; waitedMs: number }> => {
  const startedAt = timing.now();
  const deadline = startedAt + maxMs;
  let waited = false;
  const settled = (slot: SlotAttempt) => ({
    slot,
    // A slot held at the first attempt was not waited for.
    waitedMs: waited ? timing.now() - startedAt : 0,
  });
  for (;;) {
    const attemptAt = timing.now();
    const mayWait = attemptAt < deadline && signal?.aborted !== true;
    const reply = await attempt(mayWait ? LINE_PLACE_MS : 0);
    if (Result.isError(reply)) {
      return settled({ type: "uncertain", reason: "unavailable" });
    }
    if (reply.value === 1) {
      return settled({ type: "leased", attemptAt });
    }
    const waiting = concurrencyWaitingRefusal(reply.value);
    const refusal = waiting ?? concurrencyBusyRefusal(reply.value);
    if (refusal === null) {
      return settled({ type: "uncertain", reason: "invalid_reply" });
    }
    if (waiting === null) {
      return settled({ type: "refused", refusal });
    }
    waited = true;
    await pause(
      Math.min(SLOT_POLL_MS, Math.max(0, deadline - timing.now())),
      timing,
      signal,
    );
    if (signal?.aborted) {
      leaveLine();
      return settled({ type: "refused", refusal });
    }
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
  redis?: Parameters<typeof executeAdmissionCommand>[0]["redis"];
  redisReady?: Parameters<typeof executeAdmissionCommand>[0]["redisReady"];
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
  redis,
  redisReady,
}: McpPublicReadAdmissionOptions<T>): Promise<
  Result<PublicReadAdmissionOutcome<T>, unknown>
> => {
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
  const leaseId = Bun.randomUUIDv7();
  const releaseLeftover = () => {
    detached(
      async () =>
        await releasePlace({
          keys: [leaseKey, lineKey],
          leaseId,
          redis,
          redisReady,
        }),
      "mcp-public-read.acquire-cleanup",
    );
  };
  const { maxMs, lineLength } = slotWaitBounds(wait, limit);
  const { slot: acquired, waitedMs } = await awaitSlot({
    attempt: async (placeMs) =>
      await executeAdmissionCommand({
        script: QUEUED_ACQUIRE_SCRIPT,
        keys: [leaseKey, lineKey],
        args: [
          String(leaseMs),
          String(limit),
          leaseId,
          String(placeMs),
          String(lineLength),
        ],
        redis,
        redisReady,
      }),
    leaveLine: releaseLeftover,
    maxMs,
    timing,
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

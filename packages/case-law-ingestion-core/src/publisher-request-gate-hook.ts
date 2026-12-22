// parser-output-unchanged: The gate represents an absent cooldown with null and leaves response payloads unchanged.
// parser-output-unchanged: adaptive pacing changes when a request is sent, never what an answer parses to.
// parser-output-unchanged: every request waits for its slot; what an answer parses to is unchanged.
// parser-output-unchanged: a process registers its gate explicitly; what an answer parses to is unchanged.

import { panic } from "better-result";

import { DAY_IN_MS } from "@stll/time";

import type { PublisherGateId } from "./publisher-gates";

export type PublisherGateClient = {
  send: (command: string, args: string[]) => unknown;
};

export type PublisherRequestGateConfig = {
  intervalMs: number;
  key: string;
  publisherCode: PublisherGateId;
  publisher: string;
} & (
  | { cooldown?: never; pace?: never }
  | {
      cooldown: "shared";
      /**
       * The configured interval is a floor the gate widens while the
       * publisher stops answering, up to this limit, and narrows again while
       * it answers. Only a shared gate paces adaptively: the widened interval
       * lives beside its cooldown in the shared store.
       */
      pace?: PublisherPaceLimit;
    }
);

/** How far a gate that paces adaptively may widen its interval. */
export type PublisherPaceLimit = {
  /** The widest interval; a page of the gate's adapters must still fit its timeout. */
  maxIntervalMs: number;
};

/** The interval range one gate paces within. */
export type PublisherPaceBounds = {
  /** The configured interval. */
  floorMs: number;
  maxIntervalMs: number;
};

/**
 * How one request to the publisher ended, as the pacing reads it: a failure is
 * a timeout, a transport failure, or an overload or rate-limit status; an
 * answer is any other status. Nothing reads a response body.
 */
export type PublisherPaceOutcome = "failure" | "answer";

/** The shared pacing state one outcome left behind. */
export type PublisherPaceStep = {
  previousIntervalMs: number;
  intervalMs: number;
  /** The configured interval the gate never paces below. */
  floorMs: number;
  /** Consecutive counted failures; an answer resets it. */
  failures: number;
};

/**
 * The adaptive pacing rule, one owner for the store script and the local
 * fixtures that mirror it.
 *
 * - A failure counts once per admission window: only when the gate admitted a
 *   request after the last counted failure. A burst of parallel requests that
 *   fail together is one failure, not one per request. Only the first attempt
 *   of a request reports a failure, so its own retries never step the gate.
 * - From the second consecutive counted failure on, each one doubles the
 *   interval, up to the gate's {@link PublisherPaceLimit.maxIntervalMs}. A
 *   single unanswered request is left to the per-request retry backoff.
 * - Each answer, on any attempt, resets the failure run and narrows the
 *   interval by 5 %, never below the configured floor. The gate stops
 *   narrowing while failures keep pairing up: with independent losses it
 *   holds the floor below about one request in four going unanswered.
 * - The state expires a week after its last change, so a publisher parked for
 *   days resumes at the interval it was left at.
 */
export const PUBLISHER_PACE = {
  growthFactor: 2,
  narrowFactor: 0.95,
  /** Failures in a row before the interval starts to grow. */
  failuresBeforeGrowth: 2,
  ttlMs: 7 * DAY_IN_MS,
} as const;

/** The stored pacing state; absent while the gate paces at its floor. */
export type PublisherPaceState = {
  intervalMs: number;
  failures: number;
  /** Requests the gate admitted while this state existed. */
  admissions: number;
  /** {@link admissions} when the last failure was counted. */
  countedAdmissions: number;
  /** When the gate last admitted a request, on the store clock. */
  admittedAt?: number | undefined;
};

/** The widest interval a gate paces at, never narrower than its floor. */
export const publisherPaceCapMs = ({
  floorMs,
  maxIntervalMs,
}: PublisherPaceBounds): number => Math.max(maxIntervalMs, floorMs);

/** Record one admission in the stored state, as the reservation script does. */
export const admitPublisherPace = (
  state: PublisherPaceState | undefined,
  nowMs: number,
): PublisherPaceState | undefined =>
  state === undefined
    ? undefined
    : { ...state, admissions: state.admissions + 1, admittedAt: nowMs };

/** Apply one outcome to the stored state; `undefined` is the floor. */
export const stepPublisherPace = (
  state: PublisherPaceState | undefined,
  outcome: PublisherPaceOutcome,
  bounds: PublisherPaceBounds,
): { state: PublisherPaceState | undefined; step: PublisherPaceStep } => {
  const { floorMs } = bounds;
  const previousIntervalMs = Math.max(floorMs, state?.intervalMs ?? floorMs);
  const failures = state?.failures ?? 0;
  const to = (
    next: PublisherPaceState | undefined,
  ): { state: PublisherPaceState | undefined; step: PublisherPaceStep } => ({
    state: next,
    step: {
      previousIntervalMs,
      intervalMs: Math.max(floorMs, next?.intervalMs ?? floorMs),
      floorMs,
      failures: next?.failures ?? 0,
    },
  });
  if (outcome === "answer") {
    if (state === undefined) {
      return to(undefined);
    }
    const narrowed = Math.floor(
      previousIntervalMs * PUBLISHER_PACE.narrowFactor,
    );
    return to(
      narrowed <= floorMs
        ? undefined
        : { ...state, intervalMs: narrowed, failures: 0 },
    );
  }
  // A failure counts once per admission window. Failures of requests admitted
  // before a newer admission can each count, so growth is bounded by one step
  // per new admission.
  if (state !== undefined && state.admissions <= state.countedAdmissions) {
    return to(state);
  }
  const counted = failures + 1;
  const admissions = state?.admissions ?? 0;
  return to({
    intervalMs:
      counted >= PUBLISHER_PACE.failuresBeforeGrowth
        ? Math.min(
            publisherPaceCapMs(bounds),
            Math.floor(previousIntervalMs * PUBLISHER_PACE.growthFactor),
          )
        : previousIntervalMs,
    failures: counted,
    admissions,
    countedAdmissions: admissions,
    admittedAt: state?.admittedAt,
  });
};

export type PublisherRequestGateDependencies = {
  redis: () => PublisherGateClient | Promise<PublisherGateClient>;
  sleep: (durationMs: number, signal?: AbortSignal) => Promise<void>;
};

export type PublisherRequestSlot = ((signal?: AbortSignal) => Promise<void>) & {
  tryReserve: (signal?: AbortSignal) => Promise<boolean>;
  readCooldown: () => Promise<number | null>;
  defer: (durationMs: number, signal?: AbortSignal) => Promise<number | null>;
  /** Null when the gate does not pace adaptively. */
  observe: (
    outcome: PublisherPaceOutcome,
    signal?: AbortSignal,
  ) => Promise<PublisherPaceStep | null>;
};

export type PublisherRequestGateImplementation = {
  createPublisherRequestSlot: (
    config: PublisherRequestGateConfig,
    dependencies?: PublisherRequestGateDependencies,
  ) => PublisherRequestSlot;
  publisherGateReserves: () => boolean;
};

/**
 * Proof that this process registered its gate. Only
 * {@link registerPublisherRequestGate} makes one, so work that takes it as an
 * argument cannot be started by a process that never registered.
 */
class RegisteredGate implements PublisherRequestGateImplementation {
  readonly #implementation: PublisherRequestGateImplementation;

  constructor(implementation: PublisherRequestGateImplementation) {
    this.#implementation = implementation;
  }

  createPublisherRequestSlot(
    config: PublisherRequestGateConfig,
    dependencies?: PublisherRequestGateDependencies,
  ): PublisherRequestSlot {
    return this.#implementation.createPublisherRequestSlot(
      config,
      dependencies,
    );
  }

  publisherGateReserves(): boolean {
    return this.#implementation.publisherGateReserves();
  }

  isFor(implementation: PublisherRequestGateImplementation): boolean {
    return this.#implementation === implementation;
  }
}

export type RegisteredPublisherGate = RegisteredGate;

let registeredGate: RegisteredPublisherGate | undefined;

/**
 * Register the gate every publisher request of this process waits on. An entry
 * point calls it once, before its first piece of work; importing a module
 * never does. Registering the same implementation again returns the same gate,
 * so its slots are kept.
 */
export const registerPublisherRequestGate = (
  implementation: PublisherRequestGateImplementation,
): RegisteredPublisherGate => {
  if (registeredGate?.isFor(implementation) !== true) {
    registeredGate = new RegisteredGate(implementation);
  }
  return registeredGate;
};

/** The gate in force. There is no default: a request without one stops here. */
export const getPublisherRequestGate = (): RegisteredPublisherGate =>
  registeredGate ??
  panic(
    "No publisher request gate is registered. Call registerSharedPublisherGate() (apps/api/src/lib/rate-limit/publisher-request-gate.ts) at the start of the process entry point; a test registers an explicit fake",
  );

/** Work that sends publisher requests checks its gate before it begins. */
export const assertRegisteredPublisherGate = (
  gate: RegisteredPublisherGate,
): void => {
  if (getPublisherRequestGate() !== gate) {
    panic("The publisher request gate was replaced after it was handed over");
  }
};

export const abortableSleep = async (
  durationMs: number,
  signal?: AbortSignal,
): Promise<void> => {
  if (durationMs <= 0) {
    return;
  }
  if (signal?.aborted) {
    await Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Aborted", "AbortError"),
    );
  }
  if (signal === undefined) {
    await Bun.sleep(durationMs);
    return;
  }

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([Bun.sleep(durationMs), aborted]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
};

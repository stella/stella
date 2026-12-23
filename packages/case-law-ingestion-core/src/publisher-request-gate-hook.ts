// parser-output-unchanged: The gate represents an absent cooldown with null and leaves response payloads unchanged.
// parser-output-unchanged: adaptive pacing changes when a request is sent, never what an answer parses to.
// parser-output-unchanged: every request waits for its slot; what an answer parses to is unchanged.
// parser-output-unchanged: a process registers its gate explicitly; what an answer parses to is unchanged.
// parser-output-unchanged: a gate may hold one connection within its hours; what an answer parses to is unchanged.
// parser-output-unchanged: a registration holds for the entry that made it; what an answer parses to is unchanged.

import { panic, Result, TaggedError } from "better-result";

import { DAY_IN_MS } from "@stll/time";

import { getIngestionDiagnosticsSink } from "./ingestion-diagnostics-sink";
import type {
  ExclusivePublisherGateId,
  PublisherGateId,
} from "./publisher-gates";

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
  /** The wall clock request hours are read on, in epoch milliseconds. */
  now?: () => number;
};

/**
 * Longest one request on an exclusive gate may take, its body included. The
 * gate admits nothing that could still be running when the hours end.
 */
export const EXCLUSIVE_REQUEST_DEADLINE_MS = 60_000;

/**
 * The connection lease outlives the request it covers, so a holder that died
 * frees the publisher without a second request ever overlapping its last one.
 */
export const EXCLUSIVE_CONNECTION_LEASE_MS = 90_000;

/**
 * Give a connection back after its use or a failed start. A release the store
 * did not confirm is reported and changes nothing for the caller: the
 * connection stays closed to everyone until its lease expires.
 */
export const releasePublisherConnection = async (
  gateId: ExclusivePublisherGateId,
  release: () => Promise<unknown>,
): Promise<void> => {
  const released = await Result.tryPromise({
    try: release,
    catch: (cause) => cause,
  });
  if (released.isErr()) {
    getIngestionDiagnosticsSink().warn(
      "case_law.ingestion.publisher_connection_unreleased",
      {
        gateId,
        "error.type":
          released.error instanceof Error
            ? released.error.name
            : typeof released.error,
      },
    );
  }
};

/**
 * An exclusive gate sent nothing: its hours are over, or an
 * earlier refusal still pauses it.
 */
export class PublisherGateClosedError extends TaggedError(
  "PublisherGateClosedError",
)<{
  message: string;
  gateId: ExclusivePublisherGateId;
  reason: "outside-hours" | "refusal-pause";
  opensAtEpochMs: number;
}> {}

/** The one connection an exclusive gate has open to its publisher. */
export type PublisherConnection = {
  /**
   * Wait for the next send slot. Rejects with {@link PublisherGateClosedError}
   * when the request may not leave.
   */
  reserve: (signal?: AbortSignal) => Promise<void>;
  /** Pause every source of the publisher, in the shared store. */
  pause: (durationMs: number) => Promise<void>;
  release: () => Promise<void>;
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
  /** Wait for the publisher's only connection and hold it until released. */
  openPublisherConnection: (
    gateId: ExclusivePublisherGateId,
    signal?: AbortSignal,
    dependencies?: PublisherRequestGateDependencies,
  ) => Promise<PublisherConnection>;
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

  async openPublisherConnection(
    gateId: ExclusivePublisherGateId,
    signal?: AbortSignal,
    dependencies?: PublisherRequestGateDependencies,
  ): Promise<PublisherConnection> {
    return await this.#implementation.openPublisherConnection(
      gateId,
      signal,
      dependencies,
    );
  }

  isFor(implementation: PublisherRequestGateImplementation): boolean {
    return this.#implementation === implementation;
  }

  /** Whether its slots are the ones `createSlot` makes. */
  makesSlotsWith(
    createSlot: PublisherRequestGateImplementation["createPublisherRequestSlot"],
  ): boolean {
    return this.#implementation.createPublisherRequestSlot === createSlot;
  }
}

export type RegisteredPublisherGate = RegisteredGate;

/**
 * The registration and the entry that made it. A process has one entry, except
 * `bun test`: it runs many files in one process and moves `Bun.main` to each
 * before evaluating it, so what one file registered never serves the next.
 */
let registration: { gate: RegisteredPublisherGate; entry: string } | undefined;

let testFileGate: RegisteredPublisherGate | undefined;

const gateInForce = (): RegisteredPublisherGate | undefined =>
  registration?.entry === Bun.main ? registration.gate : testFileGate;

/** The gate every test file starts with. Only a test preload calls this. */
export const setTestFilePublisherGate = (
  implementation: PublisherRequestGateImplementation,
): void => {
  testFileGate = new RegisteredGate(implementation);
};

/**
 * Register the gate every publisher request of this process waits on. An entry
 * point calls it once, before its first piece of work; importing a module
 * never does. Registering the same implementation again returns the same gate,
 * so its slots are kept.
 */
export const registerPublisherRequestGate = (
  implementation: PublisherRequestGateImplementation,
): RegisteredPublisherGate => {
  const inForce = gateInForce();
  if (inForce?.isFor(implementation) === true) {
    return inForce;
  }
  const gate = new RegisteredGate(implementation);
  registration = { gate, entry: Bun.main };
  return gate;
};

/** The gate in force. There is no default: a request without one stops here. */
export const getPublisherRequestGate = (): RegisteredPublisherGate =>
  gateInForce() ??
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

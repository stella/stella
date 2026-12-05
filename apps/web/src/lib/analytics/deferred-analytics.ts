import { panic, Result } from "better-result";

import type { Analytics } from "@/lib/analytics/types";

/** The page a call was made on, copied out of the live `location`. */
export type PageSnapshot = Pick<Location, "href" | "origin" | "pathname">;

/** Where and when a call was made, snapshotted as it is made. */
export type CallSnapshot = {
  page: PageSnapshot;
  timestamp: Date;
};

/**
 * Whether a capture carries its own time. Only a call replayed after the SDK
 * loads does: an explicit timestamp turns off the SDK's clock-skew
 * correction, so a call made while the SDK is ready leaves the time to it.
 */
export type CaptureTime =
  { type: "live" } | { type: "replayed"; timestamp: Date };

/** The page a call was made on, and whose clock its time comes from. */
export type CaptureContext = {
  page: PageSnapshot;
  time: CaptureTime;
};

/** Captures attributed to one call's context. */
export type ContextualAnalytics = {
  analytics: Analytics;
  /** Reports an error the page did not handle, shaped like the SDK's own
   *  exception autocapture so it groups with the errors captured later. */
  captureUncaughtError: (error: unknown) => void;
  /** Reports how many calls the bounded queue dropped before the SDK loaded. */
  captureQueueOverflow: (dropped: number) => void;
};

/** What the lazily loaded telemetry SDK module hands over once initialised. */
export type LoadedAnalytics = {
  at: (context: CaptureContext) => ContextualAnalytics;
  readSessionId: () => string | undefined;
};

/**
 * Calls kept while the SDK loads; an error storm before then must not grow
 * memory without bound. The queue replays in one task, and the SDK's client
 * rate limiter drops whatever exceeds its burst: 100 events at page load,
 * refilled at 10 a second (`DEFAULT_EVENTS_PER_SECOND * BURST_LIMIT_MULTIPLIER`
 * in posthog-js `lib/src/rate-limiter.js`). Half the burst leaves room for the
 * identity calls, the overflow report, and what the SDK captures as it starts.
 */
const DEFERRED_ANALYTICS_QUEUE_LIMIT = 50;

type IdentityKind = "identify" | "reset";

type QueuedCall = {
  kind: "capture" | IdentityKind;
  snapshot: CallSnapshot;
  call: (captures: ContextualAnalytics) => void;
};

type IdentityCall = QueuedCall & { kind: IdentityKind };

const isIdentityCall = (queued: QueuedCall): queued is IdentityCall =>
  queued.kind !== "capture";

/**
 * Calls waiting for the SDK, in call order. Overflow drops the oldest
 * capture; an identity call it would push out instead moves to `evicted`,
 * which replays first. Everything it held was older than the queue, so the
 * order is kept, and a sign-in or sign-out is never lost.
 */
type PendingCalls = {
  evicted: IdentityCall[];
  queue: QueuedCall[];
  dropped: number;
};

type DeferredAnalyticsState =
  | { status: "idle"; pending: PendingCalls }
  | { status: "loading"; pending: PendingCalls }
  | { status: "ready"; target: LoadedAnalytics }
  | { status: "failed" };

type SettledState = Extract<
  DeferredAnalyticsState,
  { status: "ready" | "failed" }
>;

type ErrorEventTarget = Pick<
  Window,
  "addEventListener" | "removeEventListener" | "reportError"
>;

type DeferredAnalyticsOptions = {
  /** Resolves once the SDK module is fetched; the returned function
   *  initialises it synchronously, so the early error listeners hand over to
   *  the SDK's own exception autocapture without a gap or an overlap. */
  loadSdk: () => Promise<() => LoadedAnalytics>;
  /** Receives dropped calls and every call after a failed load, so queued
   *  promises settle and development error logging still runs. */
  fallback: LoadedAnalytics;
  /** Where unhandled errors are observed until the SDK takes over, and where
   *  a replayed call that throws is reported. */
  errorEvents: ErrorEventTarget;
  /** Snapshots the current page and time when a call is made. */
  readSnapshot: () => CallSnapshot;
  queueLimit?: number;
};

type DeferredAnalytics = {
  analytics: Analytics;
  readSessionId: () => string | undefined;
  /** Starts loading the SDK; later calls are no-ops. */
  start: () => void;
  /** Stops observing unhandled errors, as loading the SDK otherwise does. */
  dispose: () => void;
};

/**
 * The latest identity wins. A sign-out ahead of a later sign-in is kept: it
 * tells the adapter the visitor was seen signed out, which decides how the
 * sign-in joins the pages visited before it.
 */
const keepLatestIdentity = (
  evicted: readonly IdentityCall[],
  next: IdentityCall,
): IdentityCall[] =>
  next.kind === "reset"
    ? [next]
    : [...evicted.filter(({ kind }) => kind === "reset"), next];

const liveContext = ({ page }: CallSnapshot): CaptureContext => ({
  page,
  time: { type: "live" },
});

const replayedContext = ({
  page,
  timestamp,
}: CallSnapshot): CaptureContext => ({
  page,
  time: { type: "replayed", timestamp },
});

type TargetCall = (target: Analytics) => void;

type Forwarders = {
  /** Runs the call against the SDK now or, while it loads, on replay. */
  forward: (call: TargetCall) => void;
  forwardIdentity: (kind: IdentityKind, call: TargetCall) => void;
  reportError: (error: unknown) => void;
};

const forwardingAnalytics = ({
  forward,
  forwardIdentity,
  reportError,
}: Forwarders): Analytics => ({
  captureError: (error, options) => {
    forward((target) => {
      target.captureError(error, options);
    });
  },
  capturePageViewed: (properties) => {
    forward((target) => {
      target.capturePageViewed(properties);
    });
  },
  capturePageHangSuspected: (properties) => {
    forward((target) => {
      target.capturePageHangSuspected(properties);
    });
  },
  captureLongAnimationFrame: (properties) => {
    forward((target) => {
      target.captureLongAnimationFrame(properties);
    });
  },
  captureGuideStepSkipped: (properties) => {
    forward((target) => {
      target.captureGuideStepSkipped(properties);
    });
  },
  captureFeedbackDialogOpened: (properties) => {
    forward((target) => {
      target.captureFeedbackDialogOpened(properties);
    });
  },
  captureFeedbackReportSubmitted: (properties) => {
    forward((target) => {
      target.captureFeedbackReportSubmitted(properties);
    });
  },
  captureProvisionPlacementGaps: (properties) => {
    forward((target) => {
      target.captureProvisionPlacementGaps(properties);
    });
  },
  captureCaseLawAnalysisTiming: (properties) => {
    forward((target) => {
      target.captureCaseLawAnalysisTiming(properties);
    });
  },
  captureInspectorRestoreRecovered: (properties) => {
    forward((target) => {
      target.captureInspectorRestoreRecovered(properties);
    });
  },
  captureFollowupShown: (properties) => {
    forward((target) => {
      target.captureFollowupShown(properties);
    });
  },
  captureFollowupSelected: (properties) => {
    forward((target) => {
      target.captureFollowupSelected(properties);
    });
  },
  captureKeyActionTiming: (properties) => {
    forward((target) => {
      target.captureKeyActionTiming(properties);
    });
  },
  // Settles when the call itself settles, queued or not: a recovery that
  // awaits it before reloading still sends the event first. It never rejects,
  // like the adapter, whose failures are reported rather than raised: a target
  // that throws is reported and the call settles, so the recovery is not held
  // up by telemetry.
  captureRouteErrorLifecycle: async (properties) => {
    // Wrapped so the queue hands over the call itself, not its outcome.
    const dispatched = Promise.withResolvers<{ sent: Promise<void> }>();
    forward((target) => {
      const sending = Result.try(() => ({
        sent: target.captureRouteErrorLifecycle(properties),
      }));
      if (Result.isError(sending)) {
        dispatched.resolve({ sent: Promise.resolve() });
        reportError(sending.error.cause);
        return;
      }
      dispatched.resolve(sending.value);
    });
    const { sent } = await dispatched.promise;
    await sent;
  },
  identifyUser: (user) => {
    forwardIdentity("identify", (target) => {
      target.identifyUser(user);
    });
  },
  reset: (options) => {
    forwardIdentity("reset", (target) => {
      target.reset(options);
    });
  },
});

/**
 * An `Analytics` that is usable before the telemetry SDK has loaded. Calls
 * queue in call order with the page and time they were made at until the SDK
 * module is loaded and initialised, replay first-in first-out with that time,
 * and delegate directly afterwards.
 */
export const createDeferredAnalytics = ({
  loadSdk,
  fallback,
  errorEvents,
  readSnapshot,
  queueLimit = DEFERRED_ANALYTICS_QUEUE_LIMIT,
}: DeferredAnalyticsOptions): DeferredAnalytics => {
  let state: DeferredAnalyticsState = {
    status: "idle",
    pending: { evicted: [], queue: [], dropped: 0 },
  };

  // A call that throws must not strand the calls behind it.
  const run = (
    call: QueuedCall["call"],
    context: CaptureContext,
    target: LoadedAnalytics,
  ) => {
    const outcome = Result.try(() => {
      call(target.at(context));
    });
    if (Result.isError(outcome)) {
      errorEvents.reportError(outcome.error.cause);
    }
  };

  const replay = ({ call, snapshot }: QueuedCall, target: LoadedAnalytics) => {
    run(call, replayedContext(snapshot), target);
  };

  const enqueue = (pending: PendingCalls, next: QueuedCall) => {
    if (pending.queue.length >= queueLimit) {
      const oldest = pending.queue.shift();
      if (oldest !== undefined && isIdentityCall(oldest)) {
        pending.evicted = keepLatestIdentity(pending.evicted, oldest);
      } else if (oldest !== undefined) {
        pending.dropped += 1;
        replay(oldest, fallback);
      }
    }
    pending.queue.push(next);
  };

  const dispatch = (next: QueuedCall) => {
    switch (state.status) {
      case "idle":
      case "loading":
        enqueue(state.pending, next);
        return;
      case "ready":
        run(next.call, liveContext(next.snapshot), state.target);
        return;
      case "failed":
        run(next.call, liveContext(next.snapshot), fallback);
        return;
      default: {
        state satisfies never;
        panic(`Unhandled deferred analytics state: ${String(state)}`);
      }
    }
  };

  const queued = (
    kind: QueuedCall["kind"],
    call: QueuedCall["call"],
  ): QueuedCall => ({ kind, snapshot: readSnapshot(), call });

  const onError = (event: ErrorEvent) => {
    // A cross-origin script error carries no error object, only its message.
    const error: unknown = event.error ?? event.message;
    dispatch(
      queued("capture", (captures) => {
        captures.captureUncaughtError(error);
      }),
    );
  };
  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const reason: unknown = event.reason;
    dispatch(
      queued("capture", (captures) => {
        captures.captureUncaughtError(reason);
      }),
    );
  };
  errorEvents.addEventListener("error", onError);
  errorEvents.addEventListener("unhandledrejection", onUnhandledRejection);
  const stopEarlyErrorCapture = () => {
    errorEvents.removeEventListener("error", onError);
    errorEvents.removeEventListener("unhandledrejection", onUnhandledRejection);
  };

  // Replays while the state is still queueing, so a call a replayed call
  // makes lands behind the ones already waiting instead of overtaking them.
  const drain = (pending: PendingCalls, target: LoadedAnalytics) => {
    for (const identity of pending.evicted.splice(0)) {
      replay(identity, target);
    }
    for (
      let next = pending.queue.shift();
      next !== undefined;
      next = pending.queue.shift()
    ) {
      replay(next, target);
    }
  };

  const settle = (next: SettledState) => {
    if (state.status !== "loading") {
      panic(`Deferred analytics settled while ${state.status}`);
    }
    const { pending } = state;
    drain(pending, next.status === "ready" ? next.target : fallback);
    state = next;
    if (next.status === "ready" && pending.dropped > 0) {
      run(
        (captures) => {
          captures.captureQueueOverflow(pending.dropped);
        },
        liveContext(readSnapshot()),
        next.target,
      );
    }
  };

  const loadFailed = (error: unknown) => {
    stopEarlyErrorCapture();
    settle({ status: "failed" });
    fallback.at(liveContext(readSnapshot())).analytics.captureError(error, {
      fingerprintKey: "analytics:sdk-load",
      scope: { type: "handler", handlerId: "analytics:sdk-load" },
      context: { type: "detached", operation: "analytics.sdk-load" },
    });
  };

  const initialise = (initialiseSdk: () => LoadedAnalytics) => {
    const initialised = Result.try(initialiseSdk);
    if (Result.isError(initialised)) {
      loadFailed(initialised.error.cause);
      return;
    }
    // Initialisation started the SDK's exception autocapture, so the early
    // listeners stop in the same task: no error reaches both.
    stopEarlyErrorCapture();
    settle({ status: "ready", target: initialised.value });
  };

  const start = () => {
    if (state.status !== "idle") {
      return;
    }
    state = { status: "loading", pending: state.pending };
    loadSdk().then(initialise).catch(loadFailed);
  };

  return {
    analytics: forwardingAnalytics({
      forward: (call) => {
        dispatch(
          queued("capture", ({ analytics: target }) => {
            call(target);
          }),
        );
      },
      forwardIdentity: (kind, call) => {
        dispatch(
          queued(kind, ({ analytics: target }) => {
            call(target);
          }),
        );
      },
      reportError: (error) => {
        errorEvents.reportError(error);
      },
    }),
    readSessionId: () =>
      state.status === "ready" ? state.target.readSessionId() : undefined,
    start,
    dispose: stopEarlyErrorCapture,
  };
};

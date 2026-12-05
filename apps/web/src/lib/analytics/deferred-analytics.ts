import { panic, Result } from "better-result";

import type { Analytics } from "@/lib/analytics/types";

/** The page a call was made on, copied out of the live `location`. */
export type PageSnapshot = Pick<Location, "href" | "origin" | "pathname">;

/** When and where a call was made. A call replayed after the SDK loads keeps
 *  it, so the event is not attributed to the page and time of the replay. */
export type CaptureContext = {
  timestamp: Date;
  page: PageSnapshot;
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

type QueuedCall = {
  context: CaptureContext;
  call: (captures: ContextualAnalytics) => void;
};

type IdentityCall = { type: "identify" | "reset"; queued: QueuedCall };

/** Calls waiting for the SDK. Identity calls are kept apart from the bounded
 *  queue so an overflow cannot evict a sign-in or sign-out. */
type PendingCalls = {
  queue: QueuedCall[];
  dropped: number;
  identity: IdentityCall[];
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
  readContext: () => CaptureContext;
  queueLimit?: number;
};

type DeferredAnalytics = {
  analytics: Analytics;
  readSessionId: () => string | undefined;
  /** Starts loading the SDK; later calls are no-ops. */
  start: () => void;
};

/**
 * The latest identity wins. A sign-out ahead of a later sign-in is kept: it
 * tells the adapter the visitor was seen signed out, which decides how the
 * sign-in joins the pages visited before it.
 */
const recordIdentity = (pending: PendingCalls, next: IdentityCall) => {
  pending.identity =
    next.type === "reset"
      ? [next]
      : [...pending.identity.filter(({ type }) => type === "reset"), next];
};

type TargetCall = (target: Analytics) => void;

type Forwarders = {
  /** Runs the call against the SDK now or, while it loads, on replay. */
  forward: (call: TargetCall) => void;
  forwardIdentity: (type: IdentityCall["type"], call: TargetCall) => void;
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
 * queue in order with the context they were made in until the SDK module is
 * loaded and initialised; the latest identity is applied first, then the
 * queue replays first-in first-out, and calls delegate directly afterwards.
 */
export const createDeferredAnalytics = ({
  loadSdk,
  fallback,
  errorEvents,
  readContext,
  queueLimit = DEFERRED_ANALYTICS_QUEUE_LIMIT,
}: DeferredAnalyticsOptions): DeferredAnalytics => {
  let state: DeferredAnalyticsState = {
    status: "idle",
    pending: { queue: [], dropped: 0, identity: [] },
  };

  const queued = (call: QueuedCall["call"]): QueuedCall => ({
    context: readContext(),
    call,
  });

  // A replayed call that throws must not strand the calls behind it.
  const run = ({ context, call }: QueuedCall, target: LoadedAnalytics) => {
    const outcome = Result.try(() => {
      call(target.at(context));
    });
    if (Result.isError(outcome)) {
      errorEvents.reportError(outcome.error.cause);
    }
  };

  const dispatch = (next: QueuedCall) => {
    switch (state.status) {
      case "idle":
      case "loading": {
        const { pending } = state;
        if (pending.queue.length >= queueLimit) {
          const oldest = pending.queue.shift();
          pending.dropped += 1;
          if (oldest !== undefined) {
            run(oldest, fallback);
          }
        }
        pending.queue.push(next);
        return;
      }
      case "ready":
        run(next, state.target);
        return;
      case "failed":
        run(next, fallback);
        return;
      default: {
        state satisfies never;
        panic(`Unhandled deferred analytics state: ${String(state)}`);
      }
    }
  };

  const dispatchIdentity = (next: IdentityCall) => {
    switch (state.status) {
      case "idle":
      case "loading":
        recordIdentity(state.pending, next);
        return;
      case "ready":
        run(next.queued, state.target);
        return;
      case "failed":
        run(next.queued, fallback);
        return;
      default: {
        state satisfies never;
        panic(`Unhandled deferred analytics state: ${String(state)}`);
      }
    }
  };

  const onError = (event: ErrorEvent) => {
    // A cross-origin script error carries no error object, only its message.
    const error: unknown = event.error ?? event.message;
    dispatch(
      queued((captures) => {
        captures.captureUncaughtError(error);
      }),
    );
  };
  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const reason: unknown = event.reason;
    dispatch(
      queued((captures) => {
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
  // Identity goes first on every turn, so each replayed capture is
  // attributed to the latest identity.
  const drain = (pending: PendingCalls, target: LoadedAnalytics) => {
    for (;;) {
      for (const { queued: identity } of pending.identity.splice(0)) {
        run(identity, target);
      }
      const next = pending.queue.shift();
      if (next === undefined) {
        return;
      }
      run(next, target);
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
        queued((captures) => {
          captures.captureQueueOverflow(pending.dropped);
        }),
        next.target,
      );
    }
  };

  const loadFailed = (error: unknown) => {
    stopEarlyErrorCapture();
    settle({ status: "failed" });
    fallback.at(readContext()).analytics.captureError(error, {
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
          queued(({ analytics: target }) => {
            call(target);
          }),
        );
      },
      forwardIdentity: (type, call) => {
        dispatchIdentity({
          type,
          queued: queued(({ analytics: target }) => {
            call(target);
          }),
        });
      },
      reportError: (error) => {
        errorEvents.reportError(error);
      },
    }),
    readSessionId: () =>
      state.status === "ready" ? state.target.readSessionId() : undefined,
    start,
  };
};

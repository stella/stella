import { panic, Result } from "better-result";

import type { Analytics } from "@/lib/analytics/types";

/** What the lazily loaded telemetry SDK module hands over once initialised. */
export type LoadedAnalytics = {
  analytics: Analytics;
  /** Reports an error the page did not handle, shaped like the SDK's own
   *  exception autocapture so it groups with the errors captured later. */
  captureUncaughtError: (error: unknown) => void;
  /** Reports how many calls the bounded queue dropped before the SDK loaded. */
  captureQueueOverflow: (dropped: number) => void;
  readSessionId: () => string | undefined;
};

/** Calls kept while the SDK loads; an error storm before then must not grow
 *  memory without bound. */
const DEFERRED_ANALYTICS_QUEUE_LIMIT = 200;

type QueuedCall = (target: LoadedAnalytics) => void;

type DeferredAnalyticsState =
  | { status: "idle"; queue: QueuedCall[]; dropped: number }
  | { status: "loading"; queue: QueuedCall[]; dropped: number }
  | { status: "ready"; target: LoadedAnalytics }
  | { status: "failed" };

type SettledState = Extract<
  DeferredAnalyticsState,
  { status: "ready" | "failed" }
>;

type ErrorEventTarget = Pick<
  Window,
  "addEventListener" | "removeEventListener"
>;

type DeferredAnalyticsOptions = {
  /** Resolves once the SDK module is fetched; the returned function
   *  initialises it synchronously, so the early error listeners hand over to
   *  the SDK's own exception autocapture without a gap or an overlap. */
  loadSdk: () => Promise<() => LoadedAnalytics>;
  /** Receives dropped calls and every call after a failed load, so queued
   *  promises settle and development error logging still runs. */
  fallback: LoadedAnalytics;
  /** Where unhandled errors are observed until the SDK takes over. */
  errorEvents: ErrorEventTarget;
  queueLimit?: number;
};

type DeferredAnalytics = {
  analytics: Analytics;
  readSessionId: () => string | undefined;
  /** Starts loading the SDK; later calls are no-ops. */
  start: () => void;
};

/**
 * An `Analytics` that is usable before the telemetry SDK has loaded. Calls
 * queue in order until the SDK module is loaded and initialised, replay
 * first-in first-out, and delegate directly afterwards.
 */
export const createDeferredAnalytics = ({
  loadSdk,
  fallback,
  errorEvents,
  queueLimit = DEFERRED_ANALYTICS_QUEUE_LIMIT,
}: DeferredAnalyticsOptions): DeferredAnalytics => {
  let state: DeferredAnalyticsState = { status: "idle", queue: [], dropped: 0 };

  // A replayed call that throws must not strand the calls behind it.
  const run = (call: QueuedCall, target: LoadedAnalytics) => {
    const outcome = Result.try(() => {
      call(target);
    });
    if (Result.isError(outcome)) {
      reportError(outcome.error.cause);
    }
  };

  const dispatch = (call: QueuedCall) => {
    switch (state.status) {
      case "idle":
      case "loading": {
        if (state.queue.length >= queueLimit) {
          const oldest = state.queue.shift();
          state.dropped += 1;
          if (oldest !== undefined) {
            run(oldest, fallback);
          }
        }
        state.queue.push(call);
        return;
      }
      case "ready":
        run(call, state.target);
        return;
      case "failed":
        run(call, fallback);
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
    dispatch((target) => {
      target.captureUncaughtError(error);
    });
  };
  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const reason: unknown = event.reason;
    dispatch((target) => {
      target.captureUncaughtError(reason);
    });
  };
  errorEvents.addEventListener("error", onError);
  errorEvents.addEventListener("unhandledrejection", onUnhandledRejection);
  const stopEarlyErrorCapture = () => {
    errorEvents.removeEventListener("error", onError);
    errorEvents.removeEventListener("unhandledrejection", onUnhandledRejection);
  };

  // Replays while the state is still queueing, so a call a replayed call
  // makes lands behind the ones already waiting instead of overtaking them.
  const drain = (queue: QueuedCall[], target: LoadedAnalytics) => {
    for (let call = queue.shift(); call !== undefined; call = queue.shift()) {
      run(call, target);
    }
  };

  const settle = (next: SettledState) => {
    if (state.status !== "loading") {
      panic(`Deferred analytics settled while ${state.status}`);
    }
    drain(state.queue, next.status === "ready" ? next.target : fallback);
    const { dropped } = state;
    state = next;
    if (next.status === "ready" && dropped > 0) {
      run(() => {
        next.target.captureQueueOverflow(dropped);
      }, next.target);
    }
  };

  const loadFailed = (error: unknown) => {
    stopEarlyErrorCapture();
    settle({ status: "failed" });
    fallback.analytics.captureError(error, {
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
    state = { status: "loading", queue: state.queue, dropped: state.dropped };
    loadSdk().then(initialise).catch(loadFailed);
  };

  const analytics: Analytics = {
    captureError: (error, options) => {
      dispatch((target) => {
        target.analytics.captureError(error, options);
      });
    },
    capturePageViewed: (properties) => {
      dispatch((target) => {
        target.analytics.capturePageViewed(properties);
      });
    },
    capturePageHangSuspected: (properties) => {
      dispatch((target) => {
        target.analytics.capturePageHangSuspected(properties);
      });
    },
    captureLongAnimationFrame: (properties) => {
      dispatch((target) => {
        target.analytics.captureLongAnimationFrame(properties);
      });
    },
    captureGuideStepSkipped: (properties) => {
      dispatch((target) => {
        target.analytics.captureGuideStepSkipped(properties);
      });
    },
    captureFeedbackDialogOpened: (properties) => {
      dispatch((target) => {
        target.analytics.captureFeedbackDialogOpened(properties);
      });
    },
    captureFeedbackReportSubmitted: (properties) => {
      dispatch((target) => {
        target.analytics.captureFeedbackReportSubmitted(properties);
      });
    },
    captureProvisionPlacementGaps: (properties) => {
      dispatch((target) => {
        target.analytics.captureProvisionPlacementGaps(properties);
      });
    },
    captureCaseLawAnalysisTiming: (properties) => {
      dispatch((target) => {
        target.analytics.captureCaseLawAnalysisTiming(properties);
      });
    },
    captureInspectorRestoreRecovered: (properties) => {
      dispatch((target) => {
        target.analytics.captureInspectorRestoreRecovered(properties);
      });
    },
    captureFollowupShown: (properties) => {
      dispatch((target) => {
        target.analytics.captureFollowupShown(properties);
      });
    },
    captureFollowupSelected: (properties) => {
      dispatch((target) => {
        target.analytics.captureFollowupSelected(properties);
      });
    },
    captureKeyActionTiming: (properties) => {
      dispatch((target) => {
        target.analytics.captureKeyActionTiming(properties);
      });
    },
    // Settles when the call itself settles, queued or not: a recovery that
    // awaits it before reloading still sends the event first.
    captureRouteErrorLifecycle: async (properties) => {
      // Wrapped so the queue hands over the call itself, not its outcome.
      const dispatched = Promise.withResolvers<{ sent: Promise<void> }>();
      dispatch((target) => {
        dispatched.resolve({
          sent: target.analytics.captureRouteErrorLifecycle(properties),
        });
      });
      const { sent } = await dispatched.promise;
      await sent;
    },
    identifyUser: (user) => {
      dispatch((target) => {
        target.analytics.identifyUser(user);
      });
    },
    reset: (options) => {
      dispatch((target) => {
        target.analytics.reset(options);
      });
    },
  };

  return {
    analytics,
    readSessionId: () =>
      state.status === "ready" ? state.target.readSessionId() : undefined,
    start,
  };
};

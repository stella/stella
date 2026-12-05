import { describe, expect, test } from "bun:test";

import type { LoadedAnalytics } from "@/lib/analytics/deferred-analytics";
import { noopAnalytics } from "@/lib/analytics/noop";
import {
  createAnalyticsValue,
  getAnalytics,
  getAnalyticsSessionId,
} from "@/lib/analytics/provider";

type AnalyticsEnvironment = NonNullable<
  Parameters<typeof createAnalyticsValue>[1]
>;

type PageHarness = {
  environment: AnalyticsEnvironment;
  /** Times the SDK module was requested. */
  sdkLoads: () => number;
  sdkPageViews: string[];
  /** Resolves when the SDK has been initialised. */
  sdkInitialised: Promise<undefined>;
  idleCallbacks: IdleRequestCallback[];
  finishLoading: () => void;
};

const page = (posthogKey: string, inBrowser = true): PageHarness => {
  const events = new EventTarget();
  const document: { readyState: DocumentReadyState } = {
    readyState: "loading",
  };
  const idleCallbacks: IdleRequestCallback[] = [];
  const sdkPageViews: string[] = [];
  const initialised = Promise.withResolvers<undefined>();
  let sdkLoads = 0;
  const sdk = (): LoadedAnalytics => {
    initialised.resolve(undefined);
    return {
      analytics: {
        ...noopAnalytics,
        capturePageViewed: ({ path }) => {
          sdkPageViews.push(path);
        },
      },
      captureUncaughtError: () => undefined,
      captureQueueOverflow: () => undefined,
      readSessionId: () => "session-from-sdk",
    };
  };
  const browser = {
    document,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    requestIdleCallback: (callback: IdleRequestCallback) => {
      idleCallbacks.push(callback);
      return idleCallbacks.length;
    },
    cancelIdleCallback: () => undefined,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  return {
    environment: {
      posthog: {
        host: "https://eu.i.posthog.com",
        key: posthogKey,
        uiHost: undefined,
        suppressTelemetry: false,
        localDebug: false,
      },
      browser: inBrowser ? browser : undefined,
      loadPostHog: async () => {
        sdkLoads += 1;
        await Promise.resolve();
        return { createPostHogAnalytics: sdk };
      },
    },
    sdkLoads: () => sdkLoads,
    sdkPageViews,
    sdkInitialised: initialised.promise,
    idleCallbacks,
    finishLoading: () => {
      document.readyState = "complete";
      events.dispatchEvent(new Event("load"));
    },
  };
};

const runIdleCallbacks = (callbacks: IdleRequestCallback[]) => {
  for (const idle of callbacks.splice(0)) {
    idle({ didTimeout: false, timeRemaining: () => 50 });
  }
};

describe("createAnalyticsValue", () => {
  test("keeps a deployment without a PostHog project on the no-op, with no SDK download", () => {
    const { environment, finishLoading, idleCallbacks, sdkLoads } =
      page("phc_");

    const value = createAnalyticsValue([], environment);
    finishLoading();
    runIdleCallbacks(idleCallbacks);

    expect(value.analytics).toBe(noopAnalytics);
    expect(getAnalytics()).toBe(noopAnalytics);
    expect(sdkLoads()).toBe(0);
    expect(getAnalyticsSessionId()).toBeUndefined();
  });

  test("keeps a server render on the no-op, with no SDK import", () => {
    const { environment, sdkLoads } = page("phc_project", false);

    const value = createAnalyticsValue([], environment);

    expect(value.analytics).toBe(noopAnalytics);
    expect(sdkLoads()).toBe(0);
  });

  test("loads the SDK after the page load and an idle period, then replays", async () => {
    const {
      environment,
      finishLoading,
      idleCallbacks,
      sdkInitialised,
      sdkLoads,
      sdkPageViews,
    } = page("phc_project");

    const value = createAnalyticsValue(["/chat"], environment);
    value.analytics.capturePageViewed({ path: "/chat" });
    expect(getAnalytics()).toBe(value.analytics);
    expect(idleCallbacks).toEqual([]);

    finishLoading();
    expect(idleCallbacks).toHaveLength(1);
    expect(sdkLoads()).toBe(0);
    expect(getAnalyticsSessionId()).toBeUndefined();

    runIdleCallbacks(idleCallbacks);
    await sdkInitialised;

    expect(sdkLoads()).toBe(1);
    expect(sdkPageViews).toEqual(["/chat"]);
    expect(getAnalyticsSessionId()).toBe("session-from-sdk");
  });
});

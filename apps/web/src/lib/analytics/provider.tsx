import { createContext, use } from "react";

import { shouldEnablePostHog } from "@stll/analytics-config";

import { env } from "@/env";
import { createDeferredAnalytics } from "@/lib/analytics/deferred-analytics";
import type {
  CaptureContext,
  LoadedAnalytics,
  PageSnapshot,
} from "@/lib/analytics/deferred-analytics";
import { noopAnalytics } from "@/lib/analytics/noop";
import type { createPostHogAnalytics } from "@/lib/analytics/posthog";
import type { Analytics } from "@/lib/analytics/types";
import { scheduleIdle } from "@/lib/platform/schedule-idle";
import type { IdleScheduler } from "@/lib/platform/schedule-idle";

export const AnalyticsContext = createContext(noopAnalytics);
let globalAnalytics: Analytics = noopAnalytics;
let readGlobalSessionId = (): string | undefined => undefined;

export const useAnalytics = () => use(AnalyticsContext);
export const getAnalytics = () => globalAnalytics;
/** The telemetry session id once the SDK has loaded; nothing before. */
export const getAnalyticsSessionId = () => readGlobalSessionId();

export type AnalyticsValue = {
  analytics: Analytics;
};

type AnalyticsBrowser = Pick<
  Window,
  "addEventListener" | "removeEventListener" | "reportError"
> &
  IdleScheduler & {
    document: Pick<Document, "readyState">;
    location: PageSnapshot;
  };

/** Where analytics runs and how it reaches the SDK. */
type AnalyticsEnvironment = {
  posthog: {
    host: string | undefined;
    key: string | undefined;
    uiHost: string | undefined;
    suppressTelemetry: boolean;
    localDebug: boolean;
  };
  /** Absent while rendering on the server. */
  browser: AnalyticsBrowser | undefined;
  loadPostHog: () => Promise<{
    createPostHogAnalytics: typeof createPostHogAnalytics;
  }>;
};

/** Bounds the wait for an idle period after the page has loaded. */
const SDK_LOAD_IDLE_TIMEOUT_MS = 5000;

const noopLoadedAnalytics: LoadedAnalytics = {
  at: () => ({
    analytics: noopAnalytics,
    captureUncaughtError: () => undefined,
    captureQueueOverflow: () => undefined,
  }),
  readSessionId: () => undefined,
};

// Copies the fields: `location` is live, and a queued call must keep the page
// it was made on.
const readPageContext = (location: PageSnapshot): CaptureContext => ({
  timestamp: new Date(),
  page: {
    href: location.href,
    origin: location.origin,
    pathname: location.pathname,
  },
});

const pageEnvironment = (): AnalyticsEnvironment => ({
  posthog: {
    host: env.VITE_POSTHOG_HOST,
    key: env.VITE_POSTHOG_KEY,
    uiHost: env.VITE_POSTHOG_UI_HOST,
    suppressTelemetry: import.meta.env.DEV,
    localDebug: env.VITE_POSTHOG_LOCAL_DEBUG,
  },
  browser: typeof window === "undefined" ? undefined : window,
  loadPostHog: async () => import("@/lib/analytics/posthog"),
});

/**
 * Creates the configured analytics.
 *
 * When PostHog env vars are explicitly set, the browser gets allowlisted
 * telemetry: the SDK loads after the page has loaded, off the startup path,
 * and calls made before then queue. Missing env vars, and every server render,
 * provide a silent no-op, so self-hosted deployments neither download the SDK
 * nor phone home unless their operator configures their own telemetry sink.
 */
export const createAnalyticsValue = (
  routeTemplates: readonly string[],
  { posthog, browser, loadPostHog }: AnalyticsEnvironment = pageEnvironment(),
): AnalyticsValue => {
  if (browser === undefined || !shouldEnablePostHog(posthog)) {
    globalAnalytics = noopAnalytics;
    readGlobalSessionId = noopLoadedAnalytics.readSessionId;
    return { analytics: noopAnalytics };
  }

  const deferred = createDeferredAnalytics({
    loadSdk: async () => {
      const sdk = await loadPostHog();
      return () =>
        sdk.createPostHogAnalytics({
          host: posthog.host,
          key: posthog.key,
          uiHost: posthog.uiHost,
          routeTemplates,
        });
    },
    fallback: noopLoadedAnalytics,
    errorEvents: browser,
    readContext: () => readPageContext(browser.location),
  });
  // `load` marks the end of the startup downloads; the idle callback then
  // waits out hydration's scheduler work, which leaves no idle period.
  const startWhenIdle = () => {
    scheduleIdle(deferred.start, {
      browser,
      timeout: SDK_LOAD_IDLE_TIMEOUT_MS,
    });
  };
  if (browser.document.readyState === "complete") {
    startWhenIdle();
  } else {
    browser.addEventListener("load", startWhenIdle, { once: true });
  }

  globalAnalytics = deferred.analytics;
  readGlobalSessionId = deferred.readSessionId;

  return { analytics: deferred.analytics };
};

import { shouldEnablePostHog } from "@stll/analytics-config";

import { envTelemetry } from "@/api/env-telemetry";
import { isLocalDevOpen } from "@/api/runtime-mode";

import { createPostHogServerAnalytics } from "./posthog-client";
import type { ServerAnalytics } from "./server-analytics";

const noop = () => undefined;
const asyncNoop = async () => await Promise.resolve();

// What the server sends when no PostHog project is configured: nothing.
const noopAnalytics: ServerAnalytics = {
  capture: noop,
  identifyOrganizationGroup: noop,
  flush: asyncNoop,
};

let analytics: ServerAnalytics | null = null;

export const getServerAnalytics = (): ServerAnalytics => {
  if (analytics) {
    return analytics;
  }

  const posthogConfig = {
    suppressTelemetry: isLocalDevOpen(),
    key: envTelemetry.POSTHOG_KEY,
    host: envTelemetry.POSTHOG_HOST,
    localDebug: envTelemetry.POSTHOG_LOCAL_DEBUG,
  };
  analytics = shouldEnablePostHog(posthogConfig)
    ? createPostHogServerAnalytics(
        posthogConfig.key,
        posthogConfig.host,
        envTelemetry.DEPLOY_ENVIRONMENT,
      )
    : noopAnalytics;

  return analytics;
};

/**
 * Test seam: hand every caller of `getServerAnalytics()` this implementation, so a
 * test records what the real capture path emits (event, fingerprint,
 * throttling) instead of replacing the module that emits it.
 */
export const setAnalyticsForTesting = (replacement: ServerAnalytics): void => {
  analytics = replacement;
};

export const resetAnalyticsForTesting = (): void => {
  analytics = null;
};

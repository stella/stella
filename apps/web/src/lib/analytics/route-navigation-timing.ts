import { keyActionDurationBucket } from "@/lib/analytics/key-action-timing";
import type { Analytics } from "@/lib/analytics/types";

// Past this bound a resolved event no longer reflects a continuous interactive
// navigation (for example after sleep or an abandoned navigation).
const ROUTE_NAVIGATION_ABANDON_AFTER_MS = 30_000;

type PaintScheduler = (callback: () => void) => () => void;

type RouteNavigationTimingOptions = {
  analytics: Pick<Analytics, "captureKeyActionTiming">;
  routeTemplates: ReadonlySet<string>;
  afterPaint?: PaintScheduler;
  isHidden?: () => boolean;
  now?: () => number;
};

const defaultAfterPaint: PaintScheduler = (callback) => {
  if (typeof requestAnimationFrame !== "function") {
    callback();
    return () => undefined;
  }
  const frameId = requestAnimationFrame(() => {
    callback();
  });
  return () => {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(frameId);
    }
  };
};

const defaultIsHidden = (): boolean =>
  typeof document !== "undefined" && document.visibilityState === "hidden";

/**
 * Measures client-side SPA route transitions from navigation start until the
 * resolved route's first animation frame paints.
 *
 * Privacy contract: `surface` is validated against the compile-time
 * `routeTemplates` allowlist; resolved pathnames, resource ids, and search
 * parameters are never accepted or emitted. Duration is quantized into coarse
 * `KEY_ACTION_DURATION_BUCKETS_MS` buckets.
 */
export const createRouteNavigationTiming = ({
  analytics,
  routeTemplates,
  afterPaint = defaultAfterPaint,
  isHidden = defaultIsHidden,
  now = () => performance.now(),
}: RouteNavigationTimingOptions) => {
  let startedAt: number | undefined;
  let cancelPendingPaint: (() => void) | undefined;

  const reset = () => {
    startedAt = undefined;
    cancelPendingPaint?.();
    cancelPendingPaint = undefined;
  };

  return {
    start: () => {
      reset();
      if (isHidden()) {
        return;
      }
      startedAt = now();
    },
    resolved: (routeTemplate: string) => {
      const origin = startedAt;
      if (origin === undefined) {
        return;
      }
      reset();
      if (!routeTemplates.has(routeTemplate) || isHidden()) {
        return;
      }
      cancelPendingPaint = afterPaint(() => {
        cancelPendingPaint = undefined;
        if (isHidden()) {
          return;
        }
        const elapsedMs = now() - origin;
        if (elapsedMs > ROUTE_NAVIGATION_ABANDON_AFTER_MS) {
          return;
        }
        const durationBucketMs = keyActionDurationBucket(elapsedMs);
        if (durationBucketMs === undefined) {
          return;
        }
        analytics.captureKeyActionTiming({
          action: "route-navigation",
          surface: routeTemplate,
          durationBucketMs,
        });
      });
    },
    cancel: () => {
      reset();
    },
  };
};

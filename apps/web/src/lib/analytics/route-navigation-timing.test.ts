import { describe, expect, mock, test } from "bun:test";

import { createRouteNavigationTiming } from "@/lib/analytics/route-navigation-timing";
import type { KeyActionTiming } from "@/lib/analytics/types";

const ALLOWED_TEMPLATES = new Set([
  "/workspaces",
  "/workspaces/$workspaceId/$viewId",
  "/inbox",
]);

const createManualPaint = () => {
  let pending: (() => void) | undefined;
  const afterPaint = (callback: () => void) => {
    pending = callback;
    return () => {
      if (pending === callback) {
        pending = undefined;
      }
    };
  };
  const flush = () => {
    const callback = pending;
    pending = undefined;
    callback?.();
  };
  return { afterPaint, flush };
};

describe("createRouteNavigationTiming", () => {
  test("reports bucketed duration for a client navigation after paint", () => {
    let clock = 1000;
    const paint = createManualPaint();
    const captureKeyActionTiming = mock((_timing: KeyActionTiming) => {});
    const timing = createRouteNavigationTiming({
      analytics: { captureKeyActionTiming },
      routeTemplates: ALLOWED_TEMPLATES,
      afterPaint: paint.afterPaint,
      isHidden: () => false,
      now: () => clock,
    });

    timing.start();
    clock = 1320;
    timing.resolved("/workspaces/$workspaceId/$viewId");
    expect(captureKeyActionTiming).not.toHaveBeenCalled();

    clock = 1340;
    paint.flush();
    expect(captureKeyActionTiming).toHaveBeenCalledTimes(1);
    expect(captureKeyActionTiming).toHaveBeenCalledWith({
      action: "route-navigation",
      surface: "/workspaces/$workspaceId/$viewId",
      durationBucketMs: 500,
    });
  });

  test("ignores initial page load resolution without a preceding client navigation", () => {
    const paint = createManualPaint();
    const captureKeyActionTiming = mock((_timing: KeyActionTiming) => {});
    const timing = createRouteNavigationTiming({
      analytics: { captureKeyActionTiming },
      routeTemplates: ALLOWED_TEMPLATES,
      afterPaint: paint.afterPaint,
      isHidden: () => false,
      now: () => 500,
    });

    timing.resolved("/workspaces");
    paint.flush();
    expect(captureKeyActionTiming).not.toHaveBeenCalled();
  });

  test("drops resolved pathnames or unknown strings outside the route template allowlist", () => {
    let clock = 100;
    const paint = createManualPaint();
    const captureKeyActionTiming = mock((_timing: KeyActionTiming) => {});
    const timing = createRouteNavigationTiming({
      analytics: { captureKeyActionTiming },
      routeTemplates: ALLOWED_TEMPLATES,
      afterPaint: paint.afterPaint,
      isHidden: () => false,
      now: () => clock,
    });

    timing.start();
    clock = 250;
    timing.resolved("/workspaces/123e4567-e89b-12d3-a456-426614174000/view-1");
    paint.flush();
    expect(captureKeyActionTiming).not.toHaveBeenCalled();
  });

  test("cancels a superseded navigation and reports only the latest one", () => {
    let clock = 100;
    const paint = createManualPaint();
    const captureKeyActionTiming = mock((_timing: KeyActionTiming) => {});
    const timing = createRouteNavigationTiming({
      analytics: { captureKeyActionTiming },
      routeTemplates: ALLOWED_TEMPLATES,
      afterPaint: paint.afterPaint,
      isHidden: () => false,
      now: () => clock,
    });

    timing.start();
    clock = 200;
    timing.resolved("/workspaces");
    // A second navigation starts before the first paint flushes.
    clock = 210;
    timing.start();
    clock = 290;
    timing.resolved("/inbox");
    clock = 300;
    paint.flush();

    expect(captureKeyActionTiming).toHaveBeenCalledTimes(1);
    expect(captureKeyActionTiming).toHaveBeenCalledWith({
      action: "route-navigation",
      surface: "/inbox",
      durationBucketMs: 100,
    });
  });

  test("drops cancelled, hidden-tab, and abandoned navigations", () => {
    let clock = 100;
    let hidden = false;
    const paint = createManualPaint();
    const captureKeyActionTiming = mock((_timing: KeyActionTiming) => {});
    const timing = createRouteNavigationTiming({
      analytics: { captureKeyActionTiming },
      routeTemplates: ALLOWED_TEMPLATES,
      afterPaint: paint.afterPaint,
      isHidden: () => hidden,
      now: () => clock,
    });

    // Cancelled (error).
    timing.start();
    timing.cancel();
    timing.resolved("/inbox");
    paint.flush();

    // Tab hidden before paint.
    timing.start();
    clock = 200;
    timing.resolved("/inbox");
    hidden = true;
    paint.flush();
    hidden = false;

    // Tab hidden mid-navigation, then visible again before resolve.
    timing.start();
    clock = 250;
    timing.cancel();
    clock = 400;
    timing.resolved("/inbox");
    paint.flush();

    // Abandoned (> 30s).
    timing.start();
    clock = 35_000;
    timing.resolved("/inbox");
    paint.flush();

    expect(captureKeyActionTiming).not.toHaveBeenCalled();
  });
});

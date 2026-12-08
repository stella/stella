import { afterEach, describe, expect, test } from "bun:test";
import { PostHog } from "posthog-js/dist/module.slim";

import { createDeferredAnalytics } from "@/lib/analytics/deferred-analytics";
import type {
  CaptureContext,
  LoadedAnalytics,
} from "@/lib/analytics/deferred-analytics";
import { noopAnalytics } from "@/lib/analytics/noop";
import type { Analytics } from "@/lib/analytics/types";

type Delivery =
  | { type: "page"; path: string }
  | { type: "identify"; id: string }
  | { type: "reset" }
  | { type: "route-error"; status: string }
  | { type: "uncaught"; error: unknown }
  | { type: "overflow"; dropped: number }
  | { type: "error"; error: unknown };

type RecordingSdk = LoadedAnalytics & {
  deliveries: Delivery[];
  /** Each page view with the context the facade handed over for it. */
  pageContexts: { path: string; context: CaptureContext }[];
};

const recordingSdk = (
  overrides: Partial<Analytics> = {},
  sessionId = "session-1",
): RecordingSdk => {
  const deliveries: Delivery[] = [];
  const pageContexts: RecordingSdk["pageContexts"] = [];
  return {
    deliveries,
    pageContexts,
    at: (context) => ({
      analytics: {
        ...noopAnalytics,
        captureError: (error) => {
          deliveries.push({ type: "error", error });
        },
        capturePageViewed: ({ path }) => {
          deliveries.push({ type: "page", path });
          pageContexts.push({ path, context });
        },
        identifyUser: ({ id }) => {
          deliveries.push({ type: "identify", id });
        },
        reset: () => {
          deliveries.push({ type: "reset" });
        },
        captureRouteErrorLifecycle: async ({ status }) => {
          deliveries.push({ type: "route-error", status });
          await Promise.resolve();
        },
        ...overrides,
      },
      captureUncaughtError: (error) => {
        deliveries.push({ type: "uncaught", error });
      },
      captureQueueOverflow: (dropped) => {
        deliveries.push({ type: "overflow", dropped });
      },
    }),
    readSessionId: () => sessionId,
  };
};

const ORIGIN = "https://app.example.test";

// Every facade listens on its own error target until it loads; disposing them
// keeps one test's listeners out of the next.
const created: { dispose: () => void }[] = [];
afterEach(() => {
  for (const deferred of created.splice(0)) {
    deferred.dispose();
  }
});

type Harness = {
  deferred: ReturnType<typeof createDeferredAnalytics>;
  errorEvents: EventTarget;
  /** Errors the facade reported instead of raising. */
  reported: unknown[];
  fallback: RecordingSdk;
  loads: () => number;
  /** Moves the page and the clock, as a navigation does. */
  navigate: (pathname: string, timestamp: number) => void;
  /** Resolves the SDK module fetch; `initialise` runs when the facade calls it. */
  finishLoad: (initialise: () => LoadedAnalytics) => Promise<void>;
  failLoad: (error: unknown) => Promise<void>;
};

const harness = (queueLimit?: number): Harness => {
  const errorEvents = new EventTarget();
  const reported: unknown[] = [];
  const fallback = recordingSdk({}, "never");
  const module = Promise.withResolvers<() => LoadedAnalytics>();
  let loads = 0;
  let current = { pathname: "/", timestamp: 0 };
  const deferred = createDeferredAnalytics({
    loadSdk: async () => {
      loads += 1;
      return module.promise;
    },
    fallback,
    errorEvents: Object.assign(errorEvents, {
      reportError: (error: unknown) => {
        reported.push(error);
      },
    }),
    readSnapshot: () => ({
      timestamp: new Date(current.timestamp),
      page: {
        href: `${ORIGIN}${current.pathname}`,
        origin: ORIGIN,
        pathname: current.pathname,
      },
    }),
    ...(queueLimit === undefined ? {} : { queueLimit }),
  });
  created.push(deferred);
  // The facade settles in the continuation after the module promise.
  const flush = async () => {
    for (let turn = 0; turn < 5; turn += 1) {
      await Promise.resolve();
    }
  };
  return {
    deferred,
    errorEvents,
    reported,
    fallback,
    loads: () => loads,
    navigate: (pathname, timestamp) => {
      current = { pathname, timestamp };
    },
    finishLoad: async (initialise) => {
      module.resolve(initialise);
      await flush();
    },
    failLoad: async (error) => {
      module.reject(error);
      await flush();
    },
  };
};

const routeErrorProperties = (status: "shown" | "retry_started" | "recurred") =>
  ({
    errorFingerprint: "ERRFP-0000ABCD",
    incidentReference: "ERR-AAAA-BBBB-CCCC",
    inspectorState: "empty",
    recovery: "retry-route",
    reference: "ERR-AAAA-BBBB-CCCC",
    routeTemplate: "/chat/$threadId",
    status,
  }) as const satisfies Parameters<Analytics["captureRouteErrorLifecycle"]>[0];

const uncaughtErrorEvent = (error: unknown) =>
  new ErrorEvent("error", { error, message: "uncaught" });

const unhandledRejectionEvent = (reason: unknown) =>
  Object.assign(new Event("unhandledrejection"), { reason });

describe("deferred analytics", () => {
  test("replays calls made before the SDK loads in order, then delegates", async () => {
    const { deferred, finishLoad } = harness();
    const sdk = recordingSdk();

    deferred.analytics.capturePageViewed({ path: "/chat" });
    deferred.start();
    deferred.analytics.capturePageViewed({ path: "/law" });
    expect(sdk.deliveries).toEqual([]);

    await finishLoad(() => sdk);
    deferred.analytics.capturePageViewed({ path: "/settings" });

    expect(sdk.deliveries).toEqual([
      { type: "page", path: "/chat" },
      { type: "page", path: "/law" },
      { type: "page", path: "/settings" },
    ]);
  });

  test("replays each call with the page and time it was made at, and leaves later calls' time to the SDK", async () => {
    const { deferred, finishLoad, navigate } = harness();
    const sdk = recordingSdk();

    navigate("/workspaces/ws_a", 1000);
    deferred.analytics.capturePageViewed({ path: "/workspaces/$workspaceId" });
    navigate("/law/cz", 2000);
    deferred.analytics.capturePageViewed({ path: "/law/$country" });
    navigate("/settings", 9000);
    deferred.start();
    await finishLoad(() => sdk);
    deferred.analytics.capturePageViewed({ path: "/settings" });

    expect(
      sdk.pageContexts.map(({ path, context: { page, time } }) => ({
        path,
        pathname: page.pathname,
        time,
      })),
    ).toEqual([
      {
        path: "/workspaces/$workspaceId",
        pathname: "/workspaces/ws_a",
        time: { type: "replayed", timestamp: new Date(1000) },
      },
      {
        path: "/law/$country",
        pathname: "/law/cz",
        time: { type: "replayed", timestamp: new Date(2000) },
      },
      { path: "/settings", pathname: "/settings", time: { type: "live" } },
    ]);
  });

  test("keeps a call made during the replay behind the queued calls", async () => {
    const { deferred, finishLoad } = harness();
    const sdk: RecordingSdk = recordingSdk({
      capturePageViewed: ({ path }) => {
        sdk.deliveries.push({ type: "page", path });
        if (path === "/first") {
          deferred.analytics.capturePageViewed({ path: "/made-during-replay" });
        }
      },
    });

    deferred.analytics.capturePageViewed({ path: "/first" });
    deferred.analytics.capturePageViewed({ path: "/second" });
    deferred.start();
    await finishLoad(() => sdk);

    expect(sdk.deliveries).toEqual([
      { type: "page", path: "/first" },
      { type: "page", path: "/second" },
      { type: "page", path: "/made-during-replay" },
    ]);
  });

  test("drops the oldest calls past the queue limit and reports the count once", async () => {
    const { deferred, fallback, finishLoad } = harness(3);
    const sdk = recordingSdk();

    for (const path of ["/1", "/2", "/3", "/4", "/5"]) {
      deferred.analytics.capturePageViewed({ path });
    }
    deferred.start();
    await finishLoad(() => sdk);
    deferred.analytics.capturePageViewed({ path: "/6" });

    expect(fallback.deliveries).toEqual([
      { type: "page", path: "/1" },
      { type: "page", path: "/2" },
    ]);
    expect(sdk.deliveries).toEqual([
      { type: "page", path: "/3" },
      { type: "page", path: "/4" },
      { type: "page", path: "/5" },
      { type: "overflow", dropped: 2 },
      { type: "page", path: "/6" },
    ]);
  });

  test("replays a full queue within the SDK's client rate-limit burst", async () => {
    // The SDK's own limiter, as configured by default: replaying more events
    // in one task than its burst allows would drop the excess silently.
    const burst = new PostHog().rateLimiter.captureEventsBurstLimit;
    const { deferred, finishLoad } = harness();
    const sdk = recordingSdk();

    deferred.analytics.identifyUser({
      id: "user-1",
      activeOrganizationId: "org-1",
    });
    for (let index = 0; index < burst * 2; index += 1) {
      deferred.analytics.capturePageViewed({ path: `/${index}` });
    }
    deferred.start();
    await finishLoad(() => sdk);

    expect(sdk.deliveries.filter(({ type }) => type === "overflow")).toEqual([
      { type: "overflow", dropped: expect.any(Number) },
    ]);
    // Every delivery is one event: the replayed calls, the identity, and the
    // overflow report together leave room in the burst for what the SDK
    // captures as it starts.
    expect(sdk.deliveries.length).toBeLessThan(burst);
  });

  test("replays identity calls in their place among the captures", async () => {
    const { deferred, finishLoad } = harness();
    const sdk = recordingSdk();

    deferred.analytics.capturePageViewed({ path: "/signed-in" });
    deferred.analytics.reset();
    deferred.analytics.capturePageViewed({ path: "/signed-out" });
    deferred.start();
    await finishLoad(() => sdk);

    expect(sdk.deliveries).toEqual([
      { type: "page", path: "/signed-in" },
      { type: "reset" },
      { type: "page", path: "/signed-out" },
    ]);
  });

  test("keeps an identify that overflow would evict, ahead of the captures it retains", async () => {
    const { deferred, fallback, finishLoad } = harness(3);
    let user: string | undefined;
    const attributed: { path: string; user: string | undefined }[] = [];
    const sdk = recordingSdk({
      identifyUser: ({ id }) => {
        user = id;
      },
      capturePageViewed: ({ path }) => {
        attributed.push({ path, user });
      },
    });

    deferred.analytics.identifyUser({
      id: "user-1",
      activeOrganizationId: "org-1",
    });
    for (const path of ["/1", "/2", "/3", "/4", "/5"]) {
      deferred.analytics.capturePageViewed({ path });
    }
    deferred.start();
    await finishLoad(() => sdk);

    expect(fallback.deliveries).toEqual([
      { type: "page", path: "/1" },
      { type: "page", path: "/2" },
    ]);
    expect(attributed).toEqual([
      { path: "/3", user: "user-1" },
      { path: "/4", user: "user-1" },
      { path: "/5", user: "user-1" },
    ]);
  });

  test("keeps the latest identity state when overflow evicts several identity calls", async () => {
    const { deferred, finishLoad } = harness(3);
    let user: string | undefined;
    const identityCalls: string[] = [];
    const attributed: { path: string; user: string | undefined }[] = [];
    const sdk = recordingSdk({
      identifyUser: ({ id }) => {
        identityCalls.push(`identify:${id}`);
        user = id;
      },
      reset: () => {
        identityCalls.push("reset");
        user = undefined;
      },
      capturePageViewed: ({ path }) => {
        attributed.push({ path, user });
      },
    });

    deferred.analytics.identifyUser({
      id: "user-0",
      activeOrganizationId: "org-1",
    });
    deferred.analytics.reset({ onlyIfIdentified: true });
    deferred.analytics.identifyUser({
      id: "user-1",
      activeOrganizationId: "org-1",
    });
    for (const path of ["/1", "/2", "/3", "/4", "/5"]) {
      deferred.analytics.capturePageViewed({ path });
    }
    deferred.start();
    await finishLoad(() => sdk);

    // The sign-out ahead of the latest sign-in is kept; the earlier sign-in
    // it superseded is not.
    expect(identityCalls).toEqual(["reset", "identify:user-1"]);
    expect(attributed).toEqual([
      { path: "/3", user: "user-1" },
      { path: "/4", user: "user-1" },
      { path: "/5", user: "user-1" },
    ]);
  });

  test("settles a queued route error capture when the replayed call settles", async () => {
    const { deferred, finishLoad } = harness();
    const sent = Promise.withResolvers<undefined>();
    const sdk = recordingSdk({
      captureRouteErrorLifecycle: async () => {
        await sent.promise;
      },
    });
    let settled = false;
    const awaitCapture = async () => {
      await deferred.analytics.captureRouteErrorLifecycle(
        routeErrorProperties("retry_started"),
      );
      settled = true;
    };

    const capture = awaitCapture();
    deferred.start();
    await finishLoad(() => sdk);
    expect(settled).toBe(false);

    sent.resolve(undefined);
    await capture;
    expect(settled).toBe(true);
  });

  test("settles a queued route error capture whose target throws, and reports the throw", async () => {
    const { deferred, finishLoad, reported } = harness();
    const thrown = new Error("capture threw");
    const sdk = recordingSdk({
      captureRouteErrorLifecycle: () => {
        throw thrown;
      },
    });
    const capture = deferred.analytics.captureRouteErrorLifecycle(
      routeErrorProperties("retry_started"),
    );
    deferred.start();
    await finishLoad(() => sdk);
    // Settles: a rejection would throw here and a hang would time out.
    await capture;
    expect(reported).toEqual([thrown]);
  });

  test("settles a dropped route error capture through the fallback", async () => {
    const { deferred, fallback } = harness(1);

    const dropped = deferred.analytics.captureRouteErrorLifecycle(
      routeErrorProperties("shown"),
    );
    deferred.analytics.capturePageViewed({ path: "/next" });
    await dropped;

    expect(fallback.deliveries).toEqual([
      { type: "route-error", status: "shown" },
    ]);
  });

  test("captures each unhandled error exactly once across the SDK handover", async () => {
    const { deferred, errorEvents, finishLoad } = harness();
    const sdk = recordingSdk();
    const early = new TypeError("before load");
    const rejected = new Error("rejected before load");
    const late = new TypeError("after load");

    errorEvents.dispatchEvent(uncaughtErrorEvent(early));
    errorEvents.dispatchEvent(unhandledRejectionEvent(rejected));
    deferred.start();
    await finishLoad(() => {
      // The SDK's own autocapture starts during initialisation.
      errorEvents.addEventListener("error", (event) => {
        if (event instanceof ErrorEvent) {
          sdk.deliveries.push({ type: "error", error: event.error });
        }
      });
      return sdk;
    });
    errorEvents.dispatchEvent(uncaughtErrorEvent(late));

    expect(sdk.deliveries).toEqual([
      { type: "uncaught", error: early },
      { type: "uncaught", error: rejected },
      { type: "error", error: late },
    ]);
  });

  test("reports a cross-origin script error by its message", async () => {
    const { deferred, errorEvents, finishLoad } = harness();
    const sdk = recordingSdk();

    errorEvents.dispatchEvent(
      new ErrorEvent("error", { error: null, message: "Script error." }),
    );
    deferred.start();
    await finishLoad(() => sdk);

    expect(sdk.deliveries).toEqual([
      { type: "uncaught", error: "Script error." },
    ]);
  });

  test("hands queued and later calls to the fallback when the SDK fails to load", async () => {
    const { deferred, errorEvents, failLoad, fallback } = harness();
    const loadError = new TypeError(
      "Failed to fetch dynamically imported module",
    );

    const capture = deferred.analytics.captureRouteErrorLifecycle(
      routeErrorProperties("shown"),
    );
    deferred.start();
    await failLoad(loadError);
    await capture;
    deferred.analytics.capturePageViewed({ path: "/after" });
    errorEvents.dispatchEvent(uncaughtErrorEvent(new Error("unobserved")));

    expect(fallback.deliveries).toEqual([
      { type: "route-error", status: "shown" },
      { type: "error", error: loadError },
      { type: "page", path: "/after" },
    ]);
    expect(deferred.readSessionId()).toBeUndefined();
  });

  test("treats an initialisation failure as a failed load", async () => {
    const { deferred, fallback, finishLoad } = harness();
    const initError = new Error("init failed");

    deferred.analytics.capturePageViewed({ path: "/queued" });
    deferred.start();
    await finishLoad(() => {
      throw initError;
    });

    expect(fallback.deliveries).toEqual([
      { type: "page", path: "/queued" },
      { type: "error", error: initError },
    ]);
  });

  test("reads no session id until the SDK has loaded", async () => {
    const { deferred, finishLoad } = harness();

    expect(deferred.readSessionId()).toBeUndefined();
    deferred.start();
    expect(deferred.readSessionId()).toBeUndefined();
    await finishLoad(() => recordingSdk({}, "session-7"));

    expect(deferred.readSessionId()).toBe("session-7");
  });

  test("loads the SDK once however often it is started", async () => {
    const { deferred, finishLoad, loads } = harness();

    deferred.start();
    deferred.start();
    await finishLoad(() => recordingSdk());
    deferred.start();

    expect(loads()).toBe(1);
  });

  test("stops observing unhandled errors once disposed", async () => {
    const { deferred, errorEvents, finishLoad } = harness();
    const sdk = recordingSdk();
    const observed = new TypeError("observed");

    errorEvents.dispatchEvent(uncaughtErrorEvent(observed));
    deferred.dispose();
    errorEvents.dispatchEvent(uncaughtErrorEvent(new TypeError("ignored")));
    deferred.start();
    await finishLoad(() => sdk);

    expect(sdk.deliveries).toEqual([{ type: "uncaught", error: observed }]);
  });
});

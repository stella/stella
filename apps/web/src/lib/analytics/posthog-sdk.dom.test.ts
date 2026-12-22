import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

// Production capture is disabled in development. Bun test defaults DEV to
// true and reads an empty environment override as the boolean false.
const testState = createTestState({ file: import.meta.path, config: {} });
testState.setEnv("DEV", "");

// The real SDK, unmocked: only its transport is replaced. The SDK keeps the
// `fetch` it finds when it loads, so the recorder is installed first.
GlobalRegistrator.register({ url: "https://app.example.test/workspaces/ws_1" });
Object.defineProperty(globalThis, "__APP_VERSION__", {
  configurable: true,
  value: "test",
});
Object.defineProperty(globalThis, "__APP_COMMIT_SHA__", {
  configurable: true,
  value: "abc123",
});

type SentEvent = {
  uuid: string;
  event: string;
  timestamp?: string;
  properties: Record<string, unknown>;
};

const sent: SentEvent[] = [];
// Settles once the events the test captures have all reached the transport.
const EXPECTED_EVENTS = 3;
const allSent = Promise.withResolvers<undefined>();

const isSentEvent = (value: unknown): value is SentEvent =>
  typeof value === "object" &&
  value !== null &&
  "event" in value &&
  "uuid" in value &&
  "properties" in value;

// The SDK gzips event bodies, and sends `{ api_key, batch: [...] }`.
const GZIP_MAGIC = [0x1f, 0x8b];
const readEvents = async (body: BodyInit) => {
  const bytes = new Uint8Array(await new Response(body).arrayBuffer());
  const gzipped = GZIP_MAGIC.every((byte, index) => bytes[index] === byte);
  const text = new TextDecoder().decode(
    gzipped ? Bun.gunzipSync(bytes) : bytes,
  );
  const payload: unknown = JSON.parse(text);
  const batch =
    typeof payload === "object" && payload !== null && "batch" in payload
      ? payload.batch
      : undefined;
  return Array.isArray(batch) ? batch.filter(isSentEvent) : [];
};

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body;
    if (body !== undefined && body !== null) {
      sent.push(...(await readEvents(body)));
    }
    if (sent.length >= EXPECTED_EVENTS) {
      allSent.resolve(undefined);
    }
    return new Response("{}", { status: 200 });
  },
  { preconnect: originalFetch.preconnect },
);

const { posthog } = await import("posthog-js/dist/module.slim");
const { createPostHogAnalytics } = await import("@/lib/analytics/posthog");

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const sentEvents = (name: string) => sent.filter(({ event }) => event === name);

const page = (pathname: string) => ({
  href: `https://app.example.test${pathname}`,
  origin: "https://app.example.test",
  pathname,
});

test("the slim SDK with the bundled extensions initialises and sends what the adapter captures", async () => {
  const loaded = createPostHogAnalytics({
    host: "https://posthog.test",
    key: "phc_smoke",
  });
  // Batching would hold events for its flush interval; sending each at once
  // keeps the test off timers. happy-dom reports `navigator.webdriver`, which
  // the SDK drops as a bot unless its user agent filter is off.
  posthog.set_config({
    request_batching: false,
    opt_out_useragent_filter: true,
  });

  expect(posthog.__loaded).toBe(true);
  // The bundled exception autocapture wraps the global handler during `init`.
  expect(typeof globalThis.onerror).toBe("function");

  const live = { type: "live" } as const;
  loaded
    .at({ page: page("/workspaces/ws_1"), time: live })
    .analytics.capturePageViewed({ path: "/workspaces/$workspaceId" });
  loaded
    .at({ page: page("/law/cz"), time: live })
    .analytics.capturePageViewed({ path: "/law/$country" });
  loaded
    .at({
      page: page("/law/cz"),
      time: { type: "replayed", timestamp: new Date(1_700_000_000_000) },
    })
    .analytics.captureError(new TypeError("smoke"), {
      fingerprintKey: "smoke:test",
      scope: { type: "handler", handlerId: "smoke:test" },
    });

  await allSent.promise;
  const pageViews = sentEvents("$pageview");
  expect(pageViews.map(({ properties }) => properties["$pathname"])).toEqual([
    "/workspaces/$workspaceId",
    "/law/$country",
  ]);
  const [first, second] = pageViews;
  expect(second?.properties["$prev_pageview_id"]).toBe(first?.uuid);
  expect(second?.properties["$prev_pageview_pathname"]).toBe(
    "/workspaces/$workspaceId",
  );

  const exceptions = sentEvents("$exception");
  expect(exceptions.map(({ timestamp }) => timestamp)).toEqual([
    new Date(1_700_000_000_000).toISOString(),
  ]);
});

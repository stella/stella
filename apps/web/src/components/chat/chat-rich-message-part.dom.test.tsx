import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, Result } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { RichChatPart } from "@/components/chat/chat-rich-message-part";

// The production shape: the browser calls the API through the web app's own
// `/api` mount, and the public API is a separate origin.
const APP_ORIGIN = "https://app.example.test";
Object.assign(import.meta.env, {
  VITE_API_URL: "https://api.example.test",
  VITE_BROWSER_API_URL: `${APP_ORIGIN}/api`,
  VITE_PUBLIC_APP_URL: APP_ORIGIN,
});
GlobalRegistrator.register({ url: `${APP_ORIGIN}/chat` });

// The web app does not depend on the app bundles package; the stored part
// carries this URI and the bundle endpoint answers with it.
const CASE_LAW_RESULTS_URI = "ui://stella/case-law-results";

type BundleAnswer = "ok" | "fails";
let bundleAnswer: BundleAnswer = "ok";
const bundleRequests: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/chat/mcp-apps/")) {
      return Response.json({ error: "unexpected request" }, { status: 599 });
    }
    bundleRequests.push(url);
    return bundleAnswer === "ok"
      ? Response.json({
          uri: CASE_LAW_RESULTS_URI,
          html: "<!doctype html><title>Case law</title>",
        })
      : Response.json(
          { error: { code: "internal_error", message: "Bundle failed" } },
          { status: 500 },
        );
  },
  { preconnect: () => undefined },
);

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { buildStellaMcpAppPart } =
  await import("@stll/api-contract/stella-mcp-app");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { toSafeId } = await import("@/lib/safe-id");
const { ChatRichMessagePart } =
  await import("@/components/chat/chat-rich-message-part");
const messages = (await import("@/i18n/langs/en.json")).default;

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  bundleAnswer = "ok";
  bundleRequests.length = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const threadRef = {
  scope: "global",
  threadId: toSafeId<"chatThread">("019df73f-4d68-7002-956c-4e11ad647dab"),
} as const;

const built = buildStellaMcpAppPart({
  call: {
    input: { queries: ["výpověď", "výpovědní doba"], country: "cze" },
    result: {
      structuredContent: { results: [{}, {}, {}], nextCursor: null },
    },
  },
  toolCallId: "call_search_case_law",
  toolName: "search_case_law",
  uri: CASE_LAW_RESULTS_URI,
});
if (Result.isError(built)) {
  panic(built.error);
}
const appPart = built.value satisfies RichChatPart;

const renderPart = (part: RichChatPart) => {
  const fingerprints: string[] = [];
  const analytics = {
    ...noopAnalytics,
    captureError: (_error, options) => {
      fingerprints.push(options.fingerprintKey);
    },
  } satisfies typeof noopAnalytics;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <AnalyticsContext value={analytics}>
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ChatRichMessagePart part={part} threadRef={threadRef} />
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
  return { view, fingerprints };
};

type RenderedPart = ReturnType<typeof renderPart>["view"];

const caseLawTrigger = (view: RenderedPart) =>
  view.getByRole("button", { name: /Case Law/u });

const openCaseLaw = async (view: RenderedPart) => {
  await act(async () => {
    fireEvent.click(caseLawTrigger(view));
  });
};

describe("stella app parts in a chat thread", () => {
  test("starts a case-law result list as one closed line", () => {
    const { view, fingerprints } = renderPart(appPart);

    const trigger = caseLawTrigger(view);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("výpověď · výpovědní doba");
    expect(trigger.textContent).toContain("3 decisions");
    expect(view.container.querySelector("iframe")).toBeNull();
    expect(bundleRequests).toEqual([]);
    expect(fingerprints).toEqual([]);
  });

  test("keeps an opened case-law list mounted when it closes again", async () => {
    const { view } = renderPart(appPart);

    await openCaseLaw(view);
    await waitFor(() => view.getByTitle(messages.chat.richContentTitle));
    expect(caseLawTrigger(view).getAttribute("aria-expanded")).toBe("true");

    await openCaseLaw(view);
    expect(caseLawTrigger(view).getAttribute("aria-expanded")).toBe("false");
    expect(view.container.querySelector("iframe")).not.toBeNull();
    expect(bundleRequests).toHaveLength(1);
  });

  test("frames a stored app when the browser API shares the page's origin", async () => {
    const { view, fingerprints } = renderPart(appPart);
    await openCaseLaw(view);

    const sandbox = await waitFor(
      () =>
        view.getByTitle(messages.chat.richContentTitle).getAttribute("src") ??
        panic("Missing sandbox URL"),
    );
    expect(new URL(sandbox).origin).toBe("https://api.example.test");
    expect(bundleRequests).toHaveLength(1);
    expect(view.container.textContent).not.toContain(
      messages.chat.richContentUnavailable,
    );
    expect(fingerprints).toEqual([]);
  });

  test("initializes the opened app and delivers the stored call once", async () => {
    const { view } = renderPart(appPart);
    await openCaseLaw(view);
    const frame = await waitFor(() => {
      const element = view.container.querySelector("iframe");
      if (!element?.src) {
        panic("Missing sandbox URL");
      }
      return element;
    });
    expect(frame.sandbox.contains("allow-same-origin")).toBe(false);
    const nonce = new URLSearchParams(new URL(frame.src).hash.slice(1)).get(
      "channel",
    );
    expect(nonce).toBeTruthy();
    // happy-dom leaves a frame without a browsing context when loads are disabled.
    Object.defineProperty(frame, "contentWindow", { value: window });
    const { port1, port2 } = new MessageChannel();
    const received: unknown[] = [];
    port2.addEventListener("message", (event: MessageEvent<unknown>) => {
      received.push(event.data);
    });
    port2.start();
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "null",
        source: window,
        data: nonce,
        ports: [port1],
      }),
    );
    port2.postMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/sandbox-proxy-ready",
      params: {},
    });
    await waitFor(() =>
      expect(received.at(0)).toMatchObject({
        method: "ui/notifications/sandbox-resource-ready",
        params: { html: "<!doctype html><title>Case law</title>" },
      }),
    );
    port2.postMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
      params: {
        appInfo: { name: "results", version: "1.0.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      },
    });
    await waitFor(() =>
      expect(received.at(1)).toMatchObject({
        id: 1,
        result: { hostInfo: { name: "stella" } },
      }),
    );
    for (let i = 0; i < 2; i += 1) {
      port2.postMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
        params: {},
      });
    }
    await waitFor(() =>
      expect(received.slice(2)).toMatchObject([
        { method: "ui/notifications/tool-input" },
        { method: "ui/notifications/tool-result" },
      ]),
    );
    port2.close();
  });

  test("reports a part the host refuses instead of hiding it", async () => {
    const broken = {
      ...appPart,
      resource: { ...appPart.resource, text: "{}" },
    } satisfies RichChatPart;
    const { view, fingerprints } = renderPart(broken);

    await waitFor(() => {
      expect(fingerprints).toEqual([
        "ChatRichContent.refused:app-part-contract",
      ]);
    });
    expect(view.container.textContent).toContain(
      messages.chat.richContentUnavailable,
    );
    expect(bundleRequests).toEqual([]);
  });

  test("reports an app document that did not load", async () => {
    bundleAnswer = "fails";
    const { view, fingerprints } = renderPart(appPart);
    await openCaseLaw(view);

    await waitFor(() => {
      expect(fingerprints).toEqual(["ChatRichContent.refused:app-bundle"]);
    });
    expect(view.container.textContent).toContain(
      messages.chat.richContentUnavailable,
    );
  });
});

describe("media parts in a chat thread", () => {
  test("a video that fails while playing, not at its source, is shown as unavailable", () => {
    const { view } = renderPart({
      type: "video",
      source: {
        type: "url",
        value: "https://media.example.test/hearing.mp4",
        mimeType: "video/mp4",
      },
    });
    const video = view.getByLabelText(messages.chat.videoContent);

    act(() => {
      fireEvent.error(video);
    });

    expect(view.queryByLabelText(messages.chat.videoContent)).toBeNull();
    expect(view.container.textContent).toContain(
      messages.chat.richContentUnavailable,
    );
  });
});

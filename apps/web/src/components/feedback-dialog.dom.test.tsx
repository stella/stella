import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
Object.assign(globalThis, { __APP_VERSION__: "test" });

const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { ToastProvider } = await import("@stll/ui/toast");
const messages = (await import("@/i18n/langs/en.json")).default;
const { FeedbackDialog } = await import("./feedback-dialog");
const { FEEDBACK_CHANNELS } = await import("./feedback-dialog.logic");

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const limited = { message: "Too many reports" };

test.each([
  // The signed-in route's refusal, and the public intake's envelope.
  { channel: FEEDBACK_CHANNELS.account, body: limited },
  {
    channel: FEEDBACK_CHANNELS.account,
    body: { ...limited, code: "rate_limited" },
  },
  {
    channel: FEEDBACK_CHANNELS.public,
    body: { error: { ...limited, code: "rate_limited", hint: "Later" } },
  },
])(
  "too many reports are said in the dialog's own words: $channel $body",
  async ({ body, channel }) => {
    globalThis.fetch = Object.assign(
      async () => await Promise.resolve(Response.json(body, { status: 429 })),
      { preconnect: () => undefined },
    );
    const app = router.createRouter({
      history: router.createMemoryHistory(),
      routeTree: router.createRootRoute(),
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <router.RouterContextProvider router={app}>
          <IntlProvider locale="en" messages={messages}>
            <ToastProvider closeLabel="Close">
              <FeedbackDialog
                channel={channel}
                onOpenChange={() => undefined}
                open
                source="sidebar"
              />
            </ToastProvider>
          </IntlProvider>
        </router.RouterContextProvider>
      </QueryClientProvider>,
    );
    for (const label of [
      messages.feedback.subject,
      messages.feedback.whatHappened,
    ]) {
      fireEvent.change(screen.getByLabelText(label), {
        target: { value: "The list does not open" },
      });
    }
    fireEvent.click(
      screen.getByRole("button", { name: messages.feedback.send }),
    );

    await waitFor(() =>
      expect(
        [...document.querySelectorAll('[data-slot="toast-title"]')].map(
          (title) => title.textContent,
        ),
      ).toContain(messages.feedback.rateLimited),
    );
    expect(document.body.textContent).not.toContain(
      messages.errors.api.rateLimited,
    );
  },
);

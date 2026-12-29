import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const originalFetch = globalThis.fetch;
// Auth client imports start the boot prefetch.
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { act, cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { PendingCacheScope } = await import("@/components/pending-cache");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { MyWeekPending } = await import("@/routes/-my-week.pending");

afterEach(cleanup);

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => {
    await Promise.resolve();
  });
  await unregisterDomEnvironment();
});

test.each([
  { role: "member", faces: 1 },
  { role: "external", faces: 0 },
] as const)(
  "the pending week offers a $role the actions the page will",
  async ({ role, faces }) => {
    const client = new QueryClient();
    client.setQueryData(roleOptions.queryKey, role);
    const router = createRouter({
      routeTree: createRootRoute({ component: MyWeekPending }),
      history: createMemoryHistory({ initialEntries: ["/time"] }),
    });
    const view = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en-GB" timeZone="UTC">
            <PendingCacheScope client={client}>
              <PendingTextIntlScope formattingLocale="en-GB">
                <RouterProvider router={router} />
              </PendingTextIntlScope>
            </PendingCacheScope>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    await view.findByText(messages.timesheets.week.title);
    expect(view.queryAllByText(messages.billing.startTimer)).toHaveLength(
      faces,
    );
    expect(view.queryAllByText(messages.common.logTime)).toHaveLength(faces);
  },
);

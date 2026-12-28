import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { PlaybookDraftView } =
  await import("@/features/knowledge/playbook-editor/playbook-draft-view");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
});
afterAll(unregisterDomEnvironment);

// On a phone the panel fills the screen, so Back is the only way out.
test("a playbook draft can be left while it loads", async () => {
  const neverAnswers = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(
    async () => await neverAnswers.promise,
    originalFetch,
  );
  useInspectorTabsStore.getState().setMinimized(false);
  const client = new QueryClient();
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <PlaybookDraftView
          onClose={() => undefined}
          onMoveToMain={() => undefined}
          tab={{
            id: "playbook-draft",
            label: "Supplier agreements",
            payload: { type: "playbook", playbookId: "playbook-1" },
          }}
        />
      ),
    }),
    history: createMemoryHistory(),
  });
  await router.load();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <AuthenticatedUserProvider
            user={{
              id: "draft-user",
              activeOrganizationId: "draft-org",
              email: "draft@example.test",
              image: null,
              name: "Draft reader",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <TooltipProvider>
              <RouterProvider router={router} />
            </TooltipProvider>
          </AuthenticatedUserProvider>
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  expect(
    await screen.findByText(messages.knowledge.playbooks.loading),
  ).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: messages.common.back }));
  expect(useInspectorTabsStore.getState().minimized).toBe(true);
  client.clear();
});

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
const { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { memoryMattersOptions } =
  await import("@/routes/_protected.settings/-queries/memory-matters");
const { MemoryPanel } = await import("./memory-panel");

const user = {
  activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
  email: MEMBER_SESSION.user.email,
  id: MEMBER_SESSION.user.id,
  image: null,
  name: MEMBER_SESSION.user.name,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

// The panel hears of a finished read within the act scope that caused it.
notifyManager.setScheduler(queueMicrotask);

afterEach(cleanup);
afterAll(async () => {
  notifyManager.setScheduler(defaultScheduler);
  await unregisterDomEnvironment();
});

test("the matters stay on screen when reading them again fails", async () => {
  let answers: "served" | "unavailable" = "served";
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        answers === "served"
          ? Response.json({ items: [], workspaces: [], nextCursor: null })
          : Response.json({ message: "Unavailable" }, { status: 503 }),
      { preconnect: () => undefined },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(roleOptions.queryKey, "member");
  const root = createRootRoute();
  const layout = createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
  });
  const page = createRoute({
    getParentRoute: () => layout,
    path: "/memory",
    component: MemoryPanel,
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/memory"] }),
    routeTree: root.addChildren([layout.addChildren([page])]),
    isServer: false,
  });
  const matters = memoryMattersOptions({
    organizationId: user.activeOrganizationId,
    userId: user.id,
  }).queryKey;
  try {
    await router.load();
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <RouterProvider router={router} />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    const example = await screen.findByRole("button", {
      name: messages.memory.exampleEmail,
    });
    const add = screen.getByRole("textbox", {
      name: messages.memory.addPlaceholder,
    });
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
    fireEvent.click(example);
    expect(document.activeElement).toBe(add);
    expect(screen.getByDisplayValue(messages.memory.exampleEmail)).toBe(add);
    expect(
      screen.getByRole("button", { name: messages.common.save }),
    ).toBeDefined();
    fireEvent.click(
      await screen.findByRole("tab", { name: messages.settings.menu.yourFirm }),
    );
    await screen.findByText(messages.memory.readOnly);
    expect(
      screen.queryByRole("textbox", { name: messages.memory.addPlaceholder }),
    ).toBeNull();
    fireEvent.click(
      await screen.findByRole("tab", { name: messages.common.you }),
    );
    expect(screen.getByDisplayValue(messages.memory.exampleEmail)).toBe(add);
    fireEvent.click(
      await screen.findByRole("tab", { name: messages.common.matter }),
    );
    const matterField = await screen.findByText(messages.common.selectAMatter);
    answers = "unavailable";
    await act(async () => {
      await client.invalidateQueries({ queryKey: matters });
      await drainReactScheduler();
    });
    expect(client.getQueryState(matters)?.status).toBe("error");
    expect(matterField.isConnected).toBe(true);
    expect(screen.queryByText(messages.common.somethingWentWrong)).toBeNull();
  } finally {
    cleanup();
    transport.mockRestore();
    client.clear();
  }
});

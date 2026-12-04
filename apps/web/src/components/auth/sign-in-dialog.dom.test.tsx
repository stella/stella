import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AuthCapabilities } from "./sign-in-panel.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/cases" });
const originalFetch = globalThis.fetch;
const capabilities = {
  emailOtp: true,
  localPassword: false,
  reviewPasswordSignIn: false,
  bootstrap: false,
  social: { google: false, microsoft: false, apple: false },
} satisfies AuthCapabilities;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    return url.includes("auth/capabilities")
      ? Response.json(capabilities)
      : Response.json(null);
  },
  { preconnect: () => undefined },
);
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { SignInDialog } = await import("./sign-in-dialog");

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mount = async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const root = router.createRootRoute({ component: router.Outlet });
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/cases",
    component: () => (
      <SignInDialog onOpenChange={() => undefined} open redirectTo="/cases" />
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/cases"] }),
    routeTree: root.addChildren([page]),
    isServer: false,
  });
  await appRouter.load();
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <router.RouterProvider router={appRouter} />
      </IntlProvider>
    </QueryClientProvider>,
  );
};

test("the sign-in dialog offers single sign-on, whose step replaces the options until its back link", async () => {
  const ui = await mount();

  const entry = await ui.findByRole("button", {
    name: messages.session.sso.continueWithSso,
  });
  expect(ui.getByRole("textbox", { name: messages.common.email })).toBeTruthy();

  fireEvent.click(entry);

  const workEmail = await ui.findByRole("textbox", {
    name: messages.auth.sso.workEmail,
  });
  expect(document.activeElement).toBe(workEmail);
  expect(ui.getAllByRole("textbox")).toHaveLength(1);
  expect(
    ui.queryByRole("button", { name: messages.session.sso.continueWithSso }),
  ).toBeNull();
  expect(
    ui.queryByText(messages.auth.orSignInWithEmail, { exact: false }),
  ).toBeNull();

  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.sso.allSignInOptions }),
  );

  const restored = await ui.findByRole("button", {
    name: messages.session.sso.continueWithSso,
  });
  expect(document.activeElement).toBe(restored);
  expect(ui.getByRole("textbox", { name: messages.common.email })).toBeTruthy();
});

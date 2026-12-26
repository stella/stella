import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { AUTHENTICATOR_CODE_LENGTH } from "@/components/auth/code-length.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/auth/two-factor" });
// The auth client asks for the session as soon as its module loads.
const originalFetch = globalThis.fetch;
const answerWith = (answer: (url: string) => Response) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) =>
      answer(input instanceof Request ? input.url : input.toString()),
    { preconnect: () => undefined },
  );
};
answerWith(() => Response.json(null));

const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { TwoFactorPage } = await import("./-two-factor.page");

const RETURN_PATH = "/account?tab=security";
const CODE = "1".repeat(AUTHENTICATOR_CODE_LENGTH);

beforeEach(() => {
  answerWith(() => Response.json(null));
});
afterEach(() => {
  cleanup();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const openSecondStep = async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = router.createRootRoute({ component: router.Outlet });
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/two-factor",
    component: TwoFactorPage,
  });
  const start = router.createRoute({
    getParentRoute: () => root,
    path: "/auth",
    component: () => <div data-testid="address-step" />,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([page, start]),
    history: router.createMemoryHistory({
      initialEntries: [
        `/auth/two-factor?${new URLSearchParams({ redirectTo: RETURN_PATH })}`,
      ],
    }),
    isServer: false,
  });
  await appRouter.load();
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <router.RouterProvider router={appRouter} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { appRouter, ui };
};

const refuse = (code: string) =>
  answerWith((url) =>
    url.includes("two-factor/verify")
      ? Response.json({ code, message: code }, { status: 401 })
      : Response.json(null),
  );

test("a second step that ran out says so and leads back to the first", async () => {
  refuse("INVALID_TWO_FACTOR_COOKIE");
  const { appRouter, ui } = await openSecondStep();
  fireEvent.change(ui.getByRole("textbox"), { target: { value: CODE } });

  expect(
    await ui.findByRole("heading", {
      level: 1,
      name: messages.auth.twoFactor.expired,
    }),
  ).toBeTruthy();
  expect(ui.queryByRole("textbox")).toBeNull();

  fireEvent.click(ui.getByRole("button", { name: messages.session.signIn }));
  await ui.findByTestId("address-step");
  expect(appRouter.state.location.search).toEqual({ redirectTo: RETURN_PATH });
});

test("a wrong code empties the field and keeps the step", async () => {
  refuse("INVALID_CODE");
  const { ui } = await openSecondStep();
  const field = ui.getByRole("textbox");
  fireEvent.change(field, { target: { value: CODE } });
  expect(field.getAttribute("value")).toBe(CODE);

  await waitFor(() => expect(field.getAttribute("value")).toBe(""));
  expect(
    ui.getByRole("heading", {
      level: 1,
      name: messages.settings.account.enterOtp,
    }),
  ).toBeTruthy();
});

test("a backup code is asked for by the same step", async () => {
  const { ui } = await openSecondStep();
  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.twoFactor.useBackupCode }),
  );

  expect(
    ui.getByRole("heading", {
      level: 1,
      name: messages.auth.twoFactor.backupCodeTitle,
    }),
  ).toBeTruthy();
  expect(
    ui.getByRole("textbox", { name: messages.auth.twoFactor.backupCodeTitle }),
  ).toBeTruthy();
  expect(
    ui.getByRole("button", {
      name: messages.auth.twoFactor.useAuthenticatorApp,
    }),
  ).toBeTruthy();
});

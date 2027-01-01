import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import type { SignInOption } from "@stll/api-contract/sign-in-options";
import { AUTH_SIGN_IN_CODE_UNAVAILABLE_ERROR_CODE } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

import type { SignInMode } from "./sign-in-mode";
import type {
  AuthCapabilities,
  SignInEntryMethod,
} from "./sign-in-panel.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/auth/sign-in" });
const originalFetch = globalThis.fetch;
const stubFetch = (body: unknown) =>
  Object.assign(async () => Response.json(body), {
    preconnect: () => undefined,
  });
globalThis.fetch = stubFetch(null);
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { sessionOptions } = await import("@/lib/auth-query-options");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { SIGN_IN_MODE } = await import("./sign-in-mode");
const { SignInPanel } = await import("./sign-in-panel");
const { SIGN_IN_ENTRY_METHOD } = await import("./sign-in-panel.logic");
const { stellaToast } = await import("@stll/ui/toast");
const { noopAnalytics } = await import("@/lib/analytics/noop");

const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = stubFetch(null);
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const emailOnly = {
  emailOtp: true,
  localPassword: false,
  reviewPasswordSignIn: false,
  bootstrap: false,
  social: { google: false, microsoft: false, apple: false },
} satisfies AuthCapabilities;

type MountOptions = {
  mode?: SignInMode;
  events?: string[];
  entryMethod?: SignInEntryMethod;
  initialProvider?: SignInOption;
};

const mount = async (
  capabilities: AuthCapabilities,
  {
    mode = SIGN_IN_MODE.signIn,
    events = [],
    entryMethod,
    initialProvider,
  }: MountOptions = {},
) => {
  globalThis.fetch = stubFetch(capabilities);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const root = router.createRootRoute({ component: router.Outlet });
  const route = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/sign-in",
    component: () => (
      <SignInPanel
        entryMethod={entryMethod}
        initialProvider={initialProvider}
        mode={mode}
        redirectTo="/account"
        singleSignOn="none"
      />
    ),
  });
  const twoFactor = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/two-factor",
    beforeLoad: () => {
      events.push("challenge");
      if (client.getQueryData(sessionOptions.queryKey)) {
        throw router.redirect({ to: "/auth/organization" });
      }
    },
    component: () => <div data-testid="two-factor-challenge" />,
  });
  const organization = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/organization",
    component: () => <div data-testid="existing-session" />,
  });
  const codeStep = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/otp",
    component: () => <div data-testid="code-step" />,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/auth/sign-in"] }),
    routeTree: root.addChildren([route, twoFactor, organization, codeStep]),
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
  // The panel renders once the capabilities have loaded.
  await ui.findByRole("heading", { name: messages.session.signIn });
  return { client, ui, appRouter };
};

test("offers no password sign-in without the capability", async () => {
  const { ui } = await mount(emailOnly);

  expect(
    ui.queryByRole("button", { name: messages.auth.usePassword }),
  ).toBeNull();
  expect(ui.queryByPlaceholderText(messages.auth.password)).toBeNull();
});

test("keeps the password choice off the email step, for the code step to offer", async () => {
  const { ui } = await mount({ ...emailOnly, reviewPasswordSignIn: true });

  expect(
    ui.getByRole("button", { name: messages.auth.continueWithEmail }),
  ).toBeDefined();
  expect(
    ui.queryByRole("button", { name: messages.auth.usePassword }),
  ).toBeNull();
  expect(ui.queryByPlaceholderText(messages.auth.password)).toBeNull();
});

test("opens on the password form when a link asks for it", async () => {
  const { ui } = await mount(
    { ...emailOnly, reviewPasswordSignIn: true },
    { entryMethod: SIGN_IN_ENTRY_METHOD.password },
  );

  expect(ui.getByPlaceholderText(messages.auth.password)).toBeDefined();
  expect(
    ui.queryByRole("button", { name: messages.auth.continueWithEmail }),
  ).toBeNull();
  expect(
    ui.getByRole("button", { name: messages.auth.useEmailCode }),
  ).toBeDefined();
});

test("asks only for the address when email was chosen in the app", async () => {
  const { ui } = await mount(emailOnly, { initialProvider: "email" });

  expect(document.activeElement).toBe(ui.getByRole("textbox"));
  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.sso.allSignInOptions }),
  );
  expect(
    ui.queryByRole("button", { name: messages.auth.sso.allSignInOptions }),
  ).toBeNull();
  expect(
    ui.getByRole("button", { name: messages.auth.continueWithEmail }),
  ).toBeDefined();
});

test("ignores a link asking for the password form without the capability", async () => {
  const { ui } = await mount(emailOnly, {
    entryMethod: SIGN_IN_ENTRY_METHOD.password,
  });

  expect(ui.queryByPlaceholderText(messages.auth.password)).toBeNull();
  expect(
    ui.getByRole("button", { name: messages.auth.continueWithEmail }),
  ).toBeDefined();
});

test("shows the password form alone when the page has no email step", async () => {
  const { ui } = await mount({
    ...emailOnly,
    emailOtp: false,
    reviewPasswordSignIn: true,
  });

  expect(ui.getByPlaceholderText(messages.auth.password)).toBeDefined();
  expect(
    ui.queryByRole("button", { name: messages.auth.useEmailCode }),
  ).toBeNull();
});

test("an address that signs in only with a password moves on to the code step like any other", async () => {
  const { ui, appRouter } = await mount({
    ...emailOnly,
    reviewPasswordSignIn: true,
  });
  const requested: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("/email-otp/send-verification-otp")) {
        requested.push(url);
        return Response.json(
          {
            code: AUTH_SIGN_IN_CODE_UNAVAILABLE_ERROR_CODE,
            message: "This account signs in with a password.",
          },
          { status: 409 },
        );
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );

  fireEvent.change(ui.getByPlaceholderText(messages.auth.emailPlaceholder), {
    target: { value: "review@example.test" },
  });
  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.continueWithEmail }),
  );

  await ui.findByTestId("code-step");
  expect(requested).toHaveLength(1);
  expect(appRouter.state.location.search).toMatchObject({
    email: "review@example.test",
  });
});

test("password two-factor sign-in clears the old session before the challenge guard", async () => {
  const events: string[] = [];
  let pendingTwoFactor = false;
  const { client, ui, appRouter } = await mount(
    {
      ...emailOnly,
      emailOtp: false,
      localPassword: true,
    },
    { mode: SIGN_IN_MODE.reauthenticate, events },
  );
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  events.length = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("/sign-in/email")) {
        events.push("password-sign-in");
        pendingTwoFactor = true;
        return Response.json({ twoFactorRedirect: true });
      }
      if (url.includes("/get-session")) {
        events.push("session-read");
        return Response.json(pendingTwoFactor ? null : MEMBER_SESSION);
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );

  const passwordSubmit = ui.getByRole("button", {
    name: messages.auth.signInWithPassword,
  });
  const passwordForm = passwordSubmit.closest("form");
  if (passwordForm === null) {
    throw new Error("Password sign-in button must belong to its form");
  }
  const passwordFields = within(passwordForm);
  fireEvent.change(
    passwordFields.getByPlaceholderText(messages.auth.emailPlaceholder),
    {
      target: { value: "member@example.test" },
    },
  );
  fireEvent.change(
    passwordFields.getByPlaceholderText(messages.auth.password),
    {
      target: { value: "correct horse battery staple" },
    },
  );
  fireEvent.click(passwordSubmit);

  await ui.findByTestId("two-factor-challenge");
  expect(client.getQueryData(sessionOptions.queryKey)).toBeNull();
  expect(events.indexOf("password-sign-in")).toBeLessThan(
    events.indexOf("session-read"),
  );
  expect(events.indexOf("session-read")).toBeLessThan(
    events.indexOf("challenge"),
  );
  expect(appRouter.state.location.pathname).toBe("/auth/two-factor");
});

test("a committed password sign-in with a failed session refresh stays on the form and notifies once", async () => {
  const { ui, appRouter } = await mount({
    ...emailOnly,
    emailOtp: false,
    localPassword: true,
  });
  const requested: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requested.push(url.pathname);
      if (url.pathname.endsWith("/sign-in/email")) {
        return Response.json({
          redirect: false,
          token: "token",
          user: MEMBER_SESSION.user,
        });
      }
      if (url.pathname.endsWith("/get-session")) {
        return Response.json(
          {
            code: "INTERNAL_SERVER_ERROR",
            message: "Session could not be read",
          },
          { status: 503 },
        );
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    },
    { preconnect: () => undefined },
  );
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  try {
    const submit = ui.getByRole("button", {
      name: messages.auth.signInWithPassword,
    });
    const form = submit.closest("form");
    if (form === null) {
      throw new Error("Password sign-in button must belong to its form");
    }
    const fields = within(form);
    fireEvent.change(
      fields.getByPlaceholderText(messages.auth.emailPlaceholder),
      {
        target: { value: "member@example.test" },
      },
    );
    fireEvent.change(fields.getByPlaceholderText(messages.auth.password), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.click(submit);
    await waitFor(() => expect(notice).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(isDisabledControl(submit)).toBe(false));
    expect(appRouter.state.location.pathname).toBe("/auth/sign-in");
    expect(ui.queryByTestId("existing-session")).toBeNull();
    expect(ui.getByDisplayValue("member@example.test")).toBeDefined();
    expect(
      requested.filter((path) => path.endsWith("/sign-in/email")),
    ).toHaveLength(1);
    expect(
      requested.filter((path) => path.endsWith("/get-session")),
    ).toHaveLength(1);
    expect(notice).toHaveBeenCalledTimes(1);
  } finally {
    notice.mockRestore();
  }
});

test("refused password credentials show the form's message without reporting an error", async () => {
  const { ui, appRouter } = await mount({
    ...emailOnly,
    emailOtp: false,
    localPassword: true,
  });
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/sign-in/email")) {
        return Response.json(
          { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid credentials" },
          { status: 401 },
        );
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  const captured = spyOn(noopAnalytics, "captureError");
  try {
    const submit = ui.getByRole("button", {
      name: messages.auth.signInWithPassword,
    });
    const form = submit.closest("form");
    if (form === null) {
      throw new Error("Password sign-in button must belong to its form");
    }
    const fields = within(form);
    fireEvent.change(
      fields.getByPlaceholderText(messages.auth.emailPlaceholder),
      { target: { value: "member@example.test" } },
    );
    fireEvent.change(fields.getByPlaceholderText(messages.auth.password), {
      target: { value: "not the password" },
    });
    fireEvent.click(submit);
    await waitFor(() => expect(notice).toHaveBeenCalledTimes(1));
    expect(notice.mock.calls[0]?.[0]).toMatchObject({
      title: messages.auth.invalidEmailOrPassword,
    });
    expect(captured).not.toHaveBeenCalled();
    expect(appRouter.state.location.pathname).toBe("/auth/sign-in");
  } finally {
    notice.mockRestore();
    captured.mockRestore();
  }
});

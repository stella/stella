import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import {
  ORGANIZATION_SIGN_IN_HEADER,
  ORGANIZATION_SIGN_IN_REQUIRED_CODE,
} from "@stll/api-contract/sso-entry";
import { AUTH_EMAIL_CODE_LENGTH } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  otpSearchSchema,
  otpSessionNavigation,
} from "@/routes/auth/-otp.logic";

import { SIGN_IN_MODE } from "./sign-in-mode";
import type { SignInMode } from "./sign-in-mode";
import type { AuthCapabilities } from "./sign-in-panel.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/auth/sign-in" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { authCapabilitiesOptions } = await import("@/lib/auth-capabilities");
const { SignInPanel } = await import("./sign-in-panel");
const { SignInPage } = await import("@/routes/auth/-index.page");
const { OTPPage } = await import("@/routes/auth/-otp.page");
const { OrganizationPage } = await import("@/routes/auth/-organization.page");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { getOauthHashFragment } = await import("@/lib/oauth-provider");
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const capabilities = {
  emailOtp: true,
  localPassword: false,
  reviewPasswordSignIn: false,
  bootstrap: false,
  social: { google: false, microsoft: false, apple: false },
} satisfies AuthCapabilities;

const mount = async (mode: SignInMode = SIGN_IN_MODE.signIn) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const root = router.createRootRoute({ component: router.Outlet });
  const route = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/sign-in",
    component: () => (
      <SignInPanel mode={mode} redirectTo="/account" singleSignOn="none" />
    ),
  });
  const otpRoute = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/otp",
    validateSearch: otpSearchSchema,
    beforeLoad: ({ search }) => {
      const navigation = otpSessionNavigation({
        ...search,
        session: "present",
      });
      if (navigation) {
        throw router.redirect(navigation);
      }
    },
    component: () => <div data-testid="otp-challenge" />,
  });
  const organizationRoute = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/organization",
    component: () => <div data-testid="existing-session" />,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/auth/sign-in"] }),
    routeTree: root.addChildren([route, otpRoute, organizationRoute]),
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
  return { client, ui, appRouter };
};

test("sign-in capability failures offer retry without an invented email sign-in option", async () => {
  const response = Promise.withResolvers<Response>();
  let attempts = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("capabilities")) {
        attempts += 1;
        return attempts === 1 ? response.promise : Response.json(capabilities);
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  const { ui } = await mount();
  await waitFor(() => expect(ui.getByRole("status")).toBeDefined());
  expect(ui.queryByRole("textbox")).toBeNull();
  await act(async () =>
    response.resolve(
      Response.json({ message: "Unavailable" }, { status: 503 }),
    ),
  );
  await waitFor(() => expect(ui.getByRole("alert")).toBeDefined());
  expect(ui.queryByRole("textbox")).toBeNull();
  fireEvent.click(ui.getByRole("button", { name: messages.common.retry }));
  await waitFor(() => expect(ui.getByRole("textbox")).toBeDefined());
  expect(ui.queryByRole("alert")).toBeNull();
  expect(attempts).toBe(2);
});

test("a capability refetch failure keeps the confirmed sign-in options beside retry", async () => {
  let attempts = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("capabilities")) {
        attempts += 1;
        return attempts === 2
          ? Response.json({ message: "Unavailable" }, { status: 503 })
          : Response.json(capabilities);
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  const { client, ui } = await mount();
  await waitFor(() => expect(ui.getByRole("textbox")).toBeDefined());
  await act(async () => {
    await client.refetchQueries({ queryKey: authCapabilitiesOptions.queryKey });
  });
  await waitFor(() => expect(ui.getByRole("alert")).toBeDefined());
  expect(ui.getByRole("textbox")).toBeDefined();
  fireEvent.click(ui.getByRole("button", { name: messages.common.retry }));
  await waitFor(() =>
    expect(client.getQueryState(authCapabilitiesOptions.queryKey)?.status).toBe(
      "success",
    ),
  );
  expect(attempts).toBe(3);
  expect(
    ui.queryAllByRole("alert").map((alert) => alert.textContent),
  ).not.toContain(messages.common.somethingWentWrong);
});

test.each([
  {
    reason: "an empty company list",
    respond: () =>
      Response.json([], {
        headers: { [ORGANIZATION_SIGN_IN_HEADER]: "company" },
      }),
    code: ORGANIZATION_SIGN_IN_REQUIRED_CODE,
    status: 403,
  },
  {
    reason: "a membership refusal",
    respond: () => Response.json({ code: "MEMBER_NOT_FOUND" }, { status: 404 }),
    code: "MEMBER_NOT_FOUND",
    status: 404,
  },
])(
  "the picker receives the sign-in error for $reason",
  async ({ respond, code, status }) => {
    const { AuthClientError } = await import("@/lib/errors/auth");
    const { organizationListOptions } =
      await import("@/lib/organization/list-options");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    clients.push(client);
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        expect(new URL(new Request(input).url).pathname).toBe(
          "/api/auth/organization/list",
        );
        return respond();
      },
      { preconnect: () => undefined },
    );
    const error = await rejectionOf(
      client.query(organizationListOptions(MEMBER_SESSION.user.id)),
    );
    expect(error).toBeInstanceOf(AuthClientError);
    expect(error).toMatchObject({ code, status });
  },
);

const returnFromPicker = async (discovery: "found" | "slow" | "failed") => {
  const delayed = Promise.withResolvers<Response>();
  let asked = false;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  let current = MEMBER_SESSION;
  let sent = 0;
  const correct = "1".repeat(AUTH_EMAIL_CODE_LENGTH);
  const codes: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/organization/list")) {
        return Response.json([], {
          headers: { [ORGANIZATION_SIGN_IN_HEADER]: "company" },
        });
      }
      if (pathname.endsWith("/capabilities")) {
        return Response.json(capabilities);
      }
      if (pathname.endsWith("/sso/discover")) {
        asked = true;
        if (discovery === "slow") {
          return await delayed.promise;
        }
        if (discovery === "failed") {
          return Response.json({ message: "Unavailable" }, { status: 503 });
        }
        return Response.json({
          providers: [
            {
              providerId: "sso_firm_1a2b3c4d",
              displayName: "Firm Entra",
              protocol: "saml",
              brand: "microsoft",
              organizationName: "Harbrook",
              organizationLogo: null,
            },
          ],
        });
      }
      if (pathname.endsWith("/send-verification-otp")) {
        sent += 1;
        return Response.json({ success: true });
      }
      if (pathname.endsWith("/sign-in/email-otp")) {
        const body: unknown = await request.json();
        codes.push(body);
        if (
          !body ||
          typeof body !== "object" ||
          !("otp" in body) ||
          body.otp !== correct
        ) {
          return Response.json(
            { code: "INVALID_OTP", message: "Incorrect code" },
            { status: 400 },
          );
        }
        current = {
          ...MEMBER_SESSION,
          session: { ...MEMBER_SESSION.session, id: "fresh-email" },
        };
        return Response.json({ user: current.user });
      }
      if (pathname.endsWith("/get-session")) {
        return Response.json(current);
      }
      return Response.json({ status: "none", providers: [] });
    },
    { preconnect: () => undefined },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const auth = router.createRoute({
    getParentRoute: () => root,
    path: "/auth",
    component: router.Outlet,
  });
  const signIn = router.createRoute({
    getParentRoute: () => auth,
    path: "/",
    component: SignInPage,
  });
  const otp = router.createRoute({
    getParentRoute: () => auth,
    path: "otp",
    validateSearch: otpSearchSchema,
    beforeLoad: ({ search }) => {
      const next = otpSessionNavigation({ ...search, session: "present" });
      if (next) {
        throw router.redirect(next);
      }
      return { otpEmail: search.email };
    },
    loader: () => ({ devOtp: null }),
    component: OTPPage,
  });
  const picker = router.createRoute({
    getParentRoute: () => auth,
    path: "organization",
    beforeLoad: () => ({ userId: current.user.id, user: current.user }),
    component: OrganizationPage,
  });
  const hash = getOauthHashFragment(
    "client_id=reader&scope=openid&sig=example",
  );
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [`/auth/organization#${hash}`],
    }),
    routeTree: root.addChildren([auth.addChildren([signIn, otp, picker])]),
    isServer: false,
  });
  await appRouter.load();
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <router.RouterProvider router={appRouter} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  const open = spyOn(window, "open").mockReturnValue(null);
  try {
    await ui.findByText(messages.session.sso.accessLost);
    expect(ui.queryByText(messages.auth.createOrganizationButton)).toBeNull();
    fireEvent.click(
      ui.getByRole("button", { name: messages.auth.sso.signInAnotherWay }),
    );
    const href = String(open.mock.calls.at(0)?.[0]);
    expect(href).toBe(`/auth?reauth=1#${hash}`);
    await act(async () => await appRouter.navigate({ href }));
    fireEvent.change(
      await ui.findByPlaceholderText(messages.auth.emailPlaceholder),
      { target: { value: "reader@example.test" } },
    );
    await waitFor(() => expect(asked).toBe(true));
    if (discovery === "found") {
      await ui.findByRole("button", { name: "Continue with Microsoft" });
      ui.getByText(messages.session.sso.chooseCode);
      ui.getByText(
        /Signing in through .*Harbrook.* opens only that organization/u,
      );
    }
    expect(sent).toBe(0);
    fireEvent.click(
      ui.getByRole("button", { name: messages.auth.useEmailCode }),
    );
    await waitFor(() =>
      expect(appRouter.state.location.pathname).toBe("/auth/otp"),
    );
    expect(sent).toBe(1);
    fireEvent.change(await ui.findByRole("textbox"), {
      target: { value: "2".repeat(AUTH_EMAIL_CODE_LENGTH) },
    });
    await waitFor(() => expect(codes).toHaveLength(1));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(appRouter.state.location.pathname).toBe("/auth/otp");
    expect(current.session.id).toBe(MEMBER_SESSION.session.id);
    fireEvent.change(ui.getByRole("textbox"), { target: { value: correct } });
    await waitFor(() =>
      expect(appRouter.state.location.pathname).toBe("/auth/organization"),
    );
    expect(appRouter.state.location.search).toMatchObject({
      redirectTo: `/auth/organization#${hash}`,
    });
    expect(
      (await client.query({ ...sessionOptions, staleTime: 0 }))?.session.id,
    ).toBe("fresh-email");
  } finally {
    delayed.resolve(Response.json({ providers: [] }));
    open.mockRestore();
  }
};

test("an empty company picker returns to the same app after a wrong code and a fresh email sign-in", async () =>
  await returnFromPicker("found"));
test("a slow provider lookup does not delay a requested email code", async () =>
  await returnFromPicker("slow"));
test("a failed provider lookup leaves the email code available", async () =>
  await returnFromPicker("failed"));

for (const mode of Object.values(SIGN_IN_MODE)) {
  test(`${mode} email entry carries its mode to the OTP route with an existing session`, async () => {
    const sent: unknown[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.includes("capabilities")) {
          return Response.json(capabilities);
        }
        if (url.includes("send-verification-otp")) {
          sent.push(init?.body);
          return Response.json({ success: true });
        }
        return Response.json(null);
      },
      { preconnect: () => undefined },
    );
    const { ui, appRouter } = await mount(mode);
    const email = await ui.findByPlaceholderText(
      messages.auth.emailPlaceholder,
    );
    fireEvent.change(email, { target: { value: "reader@example.test" } });
    fireEvent.click(
      ui.getByRole("button", {
        name: messages.auth.continueWithEmail,
      }),
    );
    await waitFor(() => expect(sent).toHaveLength(1));
    await ui.findByTestId(
      mode === SIGN_IN_MODE.reauthenticate
        ? "otp-challenge"
        : "existing-session",
    );
    if (mode === SIGN_IN_MODE.reauthenticate) {
      expect(appRouter.state.location.search).toEqual({
        email: "reader@example.test",
        redirectTo: "/account",
        mode: SIGN_IN_MODE.reauthenticate,
        signInAttempt: expect.stringMatching(/^[\w-]{43}$/u),
      });
    }
  });
}

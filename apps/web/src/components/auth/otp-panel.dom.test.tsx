import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { SIGN_IN_ATTEMPT_HEADER } from "@stll/api-contract/email-delivery";
import { AUTH_EMAIL_CODE_LENGTH } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

const EMAIL_CODE = "1".repeat(AUTH_EMAIL_CODE_LENGTH);

GlobalRegistrator.register({ url: "http://localhost:3000/auth/sign-in" });
// otp-panel imports the auth client, whose boot prefetch requests the
// session as soon as the module loads. Answer it with no session so the
// request settles instead of staying open until teardown aborts it.
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { cleanup, render, fireEvent, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { InboxQuickJump, PROVIDERS, PROVIDER_ICON_URLS } =
  await import("./inbox-quick-jump");
const { OTPPanelContent, OTPPanelBody } = await import("./otp-panel");

const PUBLIC_DIR = `${import.meta.dir}/../../../public`;

afterEach(() => {
  cleanup();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const withIntl = (ui: ReactNode) =>
  render(
    <IntlProvider locale="en" messages={messages}>
      {ui}
    </IntlProvider>,
  );

const noop = () => undefined;

test.each(PROVIDERS.map((provider) => [provider.name, provider] as const))(
  "the %s inbox button shows its self-hosted logo",
  async (name, provider) => {
    const ui = withIntl(
      <InboxQuickJump email={`someone@${provider.domains[0]}`} />,
    );

    const link = ui.getByRole("link", {
      name: messages.auth.openInProvider.replace("{provider}", () => name),
    });
    const iconUrl = PROVIDER_ICON_URLS[name];
    const icon = link.querySelector("img");
    if (iconUrl === null) {
      expect(icon).toBeNull();
      return;
    }
    const src = icon?.getAttribute("src") ?? "";
    expect(src).toBe(iconUrl);
    expect(src).not.toMatch(/^(?:[a-z]+:)?\/\//iu);
    expect(await Bun.file(`${PUBLIC_DIR}${src}`).exists()).toBe(true);
  },
);

test("a custom domain falls back to Gmail and Outlook, both with local logos", () => {
  const ui = withIntl(<InboxQuickJump email="someone@example.com" />);

  const sources = ui
    .getAllByRole("link")
    .map((link) => link.querySelector("img")?.getAttribute("src"));
  expect(sources).toEqual([
    PROVIDER_ICON_URLS.Gmail,
    PROVIDER_ICON_URLS.Outlook,
  ]);
});

test("the code step names itself on a page, and a dialog's title is not repeated", () => {
  const email = "someone@protonmail.com";
  const page = withIntl(otpContent({ email }));
  expect(
    page.getByRole("heading", { name: messages.auth.checkYourEmail }),
  ).toBeTruthy();
  expect(page.getByText(/Code sent to/u).textContent).toBe(
    `Code sent to ${email}`,
  );
  cleanup();

  const dialog = withIntl(otpContent({ email, hasTitle: false }));
  expect(dialog.queryByRole("heading")).toBeNull();
  expect(dialog.getByText(email)).toBeTruthy();
});

test("Verify waits for the whole code and then sends it", () => {
  const sent: string[] = [];
  const onSubmit = (code: string) => {
    sent.push(code);
  };
  const ui = withIntl(otpContent({ onSubmit, otp: EMAIL_CODE.slice(1) }));
  const verify = () => ui.getByRole("button", { name: messages.common.verify });
  expect(isDisabledControl(verify())).toBe(true);
  fireEvent.click(verify());
  expect(sent).toEqual([]);

  ui.rerender(
    <IntlProvider locale="en" messages={messages}>
      {otpContent({ onSubmit, otp: EMAIL_CODE })}
    </IntlProvider>,
  );
  expect(isDisabledControl(verify())).toBe(false);
  fireEvent.click(verify());
  expect(sent).toEqual([EMAIL_CODE]);
});

const typeCode = (ui: ReturnType<typeof withIntl>, code: string) =>
  fireEvent.change(ui.getByRole("textbox"), { target: { value: code } });

test("a complete code is sent once, however it is changed while it is checked", () => {
  const sent: string[] = [];
  const onSubmit = (code: string) => {
    sent.push(code);
  };
  const ui = withIntl(otpContent({ onSubmit, otp: "" }));
  typeCode(ui, EMAIL_CODE);
  expect(sent).toEqual([EMAIL_CODE]);

  ui.rerender(
    <IntlProvider locale="en" messages={messages}>
      {otpContent({ onSubmit, otp: EMAIL_CODE, verifyPending: true })}
    </IntlProvider>,
  );
  typeCode(ui, `${EMAIL_CODE.slice(0, -1)}9`);
  fireEvent.click(ui.getByRole("button", { name: messages.common.verify }));
  expect(sent).toEqual([EMAIL_CODE]);
});

test("the earlier code is not sent while a new one is on its way", () => {
  const sent: string[] = [];
  const ui = withIntl(
    otpContent({
      onSubmit: (code) => {
        sent.push(code);
      },
      otp: "",
      resendPending: true,
    }),
  );
  typeCode(ui, EMAIL_CODE);
  expect(sent).toEqual([]);
});

test("the code field is described by the line that says where the code is", () => {
  const ui = withIntl(otpContent({ email: "someone@protonmail.com" }));
  const line = ui.getByRole("textbox").getAttribute("aria-describedby") ?? "";
  expect(document.querySelector(`[id="${line}"]`)?.textContent).toBe(
    "Code sent to someone@protonmail.com",
  );
});

test("OTP verification refreshes the existing session before the two-factor route guard", async () => {
  const { QueryClient, QueryClientProvider } =
    await import("@tanstack/react-query");
  const router = await import("@tanstack/react-router");
  const { sessionOptions } = await import("@/lib/auth-query-options");
  const { MEMBER_SESSION } =
    await import("@/lib/account/auth-session.test-fixtures");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const events: string[] = [];
  let twoFactorPending = false;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("sign-in/email-otp")) {
        events.push("verify");
        twoFactorPending = true;
        return Response.json({ twoFactorRedirect: true });
      }
      if (url.includes("get-session")) {
        events.push("session-read");
        return Response.json(twoFactorPending ? null : MEMBER_SESSION);
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  await client.query({
    ...sessionOptions,
    queryFn: async () => {
      events.push("session-read");
      return twoFactorPending ? null : MEMBER_SESSION;
    },
  });
  events.length = 0;
  const root = router.createRootRoute({ component: router.Outlet });
  const otp = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/otp",
    component: () => (
      <OTPPanelBody
        passwordStep="offered"
        email="member@example.test"
        initialOtp={EMAIL_CODE}
        redirectTo="/account"
      />
    ),
  });
  const twoFactor = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/two-factor",
    beforeLoad: () => {
      events.push("two-factor");
      if (client.getQueryData(sessionOptions.queryKey)) {
        throw router.redirect({
          to: "/auth/organization",
          search: { redirectTo: "/account" },
        });
      }
    },
    component: () => <div data-testid="two-factor-challenge" />,
  });
  const organization = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/organization",
    component: () => <div data-testid="existing-session" />,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([otp, twoFactor, organization]),
    history: router.createMemoryHistory({ initialEntries: ["/auth/otp"] }),
    isServer: false,
  });
  try {
    await appRouter.load();
    const ui = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <router.RouterProvider router={appRouter} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(client.getQueryData(sessionOptions.queryKey)).toEqual(
      MEMBER_SESSION,
    );
    fireEvent.click(ui.getByRole("button", { name: messages.common.verify }));
    await ui.findByTestId("two-factor-challenge");
    expect(client.getQueryData(sessionOptions.queryKey)).toBeNull();
    expect(events.indexOf("verify")).toBeLessThan(
      events.indexOf("session-read"),
    );
    expect(events.indexOf("session-read")).toBeLessThan(
      events.indexOf("two-factor"),
    );
  } finally {
    client.clear();
    globalThis.fetch = originalFetch;
  }
});

test.each([
  { zone: "UTC", firm: "org_1", writes: [] },
  { zone: "Europe/Prague", firm: null, writes: [] },
  { zone: "Europe/Prague", firm: "org_1", writes: ["Europe/Prague"] },
  { zone: "Unknown/Zone", firm: "org_1", writes: [] },
])(
  "email code in $zone with firm $firm writes only a changed zone for an open firm",
  async ({ zone, firm, writes }) => {
    const { QueryClient, QueryClientProvider } =
      await import("@tanstack/react-query");
    const router = await import("@tanstack/react-router");
    const { MEMBER_SESSION } =
      await import("@/lib/account/auth-session.test-fixtures");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const session = {
      ...MEMBER_SESSION,
      session: { ...MEMBER_SESSION.session, activeOrganizationId: firm },
    };
    const saved: unknown[] = [];
    const verified = Promise.withResolvers<boolean>();
    const resolve = Intl.DateTimeFormat.prototype.resolvedOptions;
    const clock = spyOn(
      Intl.DateTimeFormat.prototype,
      "resolvedOptions",
    ).mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...resolve.call(this), timeZone: zone };
    });
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url.includes("auth/capabilities")) {
          return Response.json(codeOnlyCapabilities);
        }
        if (req.url.includes("email-otp/sign-in-delivery")) {
          return Response.json({ status: "none" });
        }
        switch (new URL(req.url).pathname) {
          case "/api/auth/sign-in/email-otp":
            return Response.json({ user: session.user });
          case "/api/auth/get-session":
            return Response.json(session);
          case "/api/auth/update-user": {
            saved.push(await req.json());
            return Response.json({ status: true });
          }
          default:
            return Response.json(null);
        }
      },
      { preconnect: originalFetch.preconnect },
    );
    const root = router.createRootRoute({ component: router.Outlet });
    const otp = router.createRoute({
      getParentRoute: () => root,
      path: "/auth/otp",
      component: () => (
        <OTPPanelBody
          passwordStep="offered"
          email={session.user.email}
          initialOtp={EMAIL_CODE}
          redirectTo="/account"
          onVerified={() => verified.resolve(true)}
        />
      ),
    });
    const appRouter = router.createRouter({
      routeTree: root.addChildren([otp]),
      history: router.createMemoryHistory({ initialEntries: ["/auth/otp"] }),
      isServer: false,
    });
    try {
      await appRouter.load();
      const ui = render(
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages}>
            <router.RouterProvider router={appRouter} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      fireEvent.click(ui.getByRole("button", { name: messages.common.verify }));
      await verified.promise;
      await waitFor(() => expect(client.isFetching()).toBe(0));
      if (writes.length) {
        await waitFor(() =>
          expect(saved).toEqual(writes.map((timezoneId) => ({ timezoneId }))),
        );
      }
      ui.unmount();
      expect(saved).toEqual(writes.map((timezoneId) => ({ timezoneId })));
    } finally {
      clock.mockRestore();
      client.clear();
      globalThis.fetch = originalFetch;
    }
  },
);
const codeOnlyCapabilities = {
  emailOtp: true,
  localPassword: false,
  reviewPasswordSignIn: false,
  bootstrap: false,
  social: { google: false, microsoft: false, apple: false },
};

const otpContent = (
  props: Partial<Parameters<typeof OTPPanelContent>[0]> = {},
) => (
  <OTPPanelContent
    email="new.member@example.test"
    hasTitle
    onOtpChange={noop}
    onResend={noop}
    onSubmit={noop}
    onUseDifferentEmail={noop}
    otp=""
    resendPending={false}
    verifyPending={false}
    {...props}
  />
);

test("a recipient server without STARTTLS is explained with its domain, and no code is claimed sent", () => {
  const ui = withIntl(otpContent({ deliveryFailure: "tls_required" }));

  expect(ui.getByRole("alert").textContent).toBe(
    "We can't deliver email to example.test: its mail server doesn't accept encrypted email. Ask your IT to enable TLS (STARTTLS) on the mail server, or use a different email address.",
  );
  expect(ui.queryByText(/Code sent to/u)).toBeNull();
  // The code can still be entered, sent again, or the address changed.
  expect(
    ui.getByRole("button", { name: messages.common.sendAgain }),
  ).toBeTruthy();
  expect(
    ui.getByRole("button", { name: messages.auth.useDifferentEmail }),
  ).toBeTruthy();
});

test.each([
  ["mailbox_missing", "this mailbox doesn't exist"],
  ["mailbox_unavailable", "full or temporarily unavailable"],
  ["other", "We couldn't deliver email to"],
] as const)(
  "a %s failure names the address and what to do",
  (reason, phrase) => {
    const ui = withIntl(otpContent({ deliveryFailure: reason }));

    const alert = ui.getByRole("alert");
    expect(alert.textContent).toContain(phrase);
    expect(alert.textContent).toContain("new.member@example.test");
    expect(alert.textContent).toMatch(/use a different email address\.$/iu);
    expect(ui.queryByText(/Code sent to/u)).toBeNull();
  },
);

test("without a known failure the panel says a code was sent and shows no alert", () => {
  const ui = withIntl(otpContent());

  expect(ui.queryByRole("alert")).toBeNull();
  expect(ui.getByText(/Code sent to/u)).toBeTruthy();
});

test("the panel explains its own code mail's bounce, and a code sent again starts over", async () => {
  const { QueryClient, QueryClientProvider } =
    await import("@tanstack/react-query");
  const router = await import("@tanstack/react-router");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const opening = "a".repeat(43);
  const resent: string[] = [];
  const polled: unknown[] = [];
  const handedBack: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("email-otp/send-verification-otp")) {
        resent.push(
          new Headers(init?.headers).get(SIGN_IN_ATTEMPT_HEADER) ?? "",
        );
        return Response.json({ success: true });
      }
      if (url.includes("auth/capabilities")) {
        return Response.json(codeOnlyCapabilities);
      }
      if (url.includes("email-otp/sign-in-delivery")) {
        const body: unknown =
          typeof init?.body === "string" ? JSON.parse(init.body) : null;
        polled.push(body);
        // Only the attempt that opened the panel bounced.
        return Response.json(
          JSON.stringify(body) === JSON.stringify({ attempt: opening })
            ? { status: "failed", reason: "tls_required" }
            : { status: "none" },
        );
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const otp = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/otp",
    component: () => (
      <OTPPanelBody
        passwordStep="offered"
        email="new.member@example.test"
        redirectTo="/account"
        signInAttempt={opening}
        onSignInAttemptChange={(attempt) => {
          handedBack.push(attempt);
        }}
      />
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([otp]),
    history: router.createMemoryHistory({ initialEntries: ["/auth/otp"] }),
    isServer: false,
  });
  try {
    await appRouter.load();
    const ui = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <router.RouterProvider router={appRouter} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect((await ui.findByRole("alert")).textContent).toContain(
      "its mail server doesn't accept encrypted email",
    );
    expect(ui.queryByText(/Code sent to/u)).toBeNull();

    fireEvent.click(
      ui.getByRole("button", { name: messages.common.sendAgain }),
    );
    await ui.findByText(/Code sent to/u);
    expect(ui.queryByRole("alert")).toBeNull();
    // The new request carried a fresh attempt, and the panel asks about that
    // one only, by its id alone.
    expect(resent).toHaveLength(1);
    expect(resent[0]).toMatch(/^[\w-]{43}$/u);
    expect(resent[0]).not.toBe(opening);
    await waitFor(() => {
      expect(polled.at(-1)).toEqual({ attempt: resent[0] });
    });
    // The owner keeps the new attempt, so a reload follows the new code.
    expect(handedBack).toEqual(resent);
  } finally {
    client.clear();
    globalThis.fetch = originalFetch;
  }
});

test("the code step offers a password in place of the code, for every address alike", async () => {
  const { QueryClient, QueryClientProvider } =
    await import("@tanstack/react-query");
  const router = await import("@tanstack/react-router");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("auth/capabilities")) {
        return Response.json({
          ...codeOnlyCapabilities,
          reviewPasswordSignIn: true,
        });
      }
      if (url.includes("email-otp/sign-in-delivery")) {
        return Response.json({ status: "none" });
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const otp = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/otp",
    component: () => (
      <OTPPanelBody
        passwordStep="offered"
        email="new.member@example.test"
        redirectTo="/account"
      />
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([otp]),
    history: router.createMemoryHistory({ initialEntries: ["/auth/otp"] }),
    isServer: false,
  });
  try {
    await appRouter.load();
    const ui = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <router.RouterProvider router={appRouter} />
        </IntlProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await ui.findByRole("button", { name: messages.auth.usePassword }),
    );

    const password = await ui.findByPlaceholderText(messages.auth.password);
    expect(document.activeElement).toBe(password);
    // The address rides along for password managers without drawing a field.
    const username = document.querySelector('input[autocomplete="username"]');
    expect(
      username
        ?.closest('[data-slot="input-control"]')
        ?.classList.contains("hidden"),
    ).toBe(true);
    expect(
      ui.queryByRole("button", { name: messages.common.sendAgain }),
    ).toBeNull();
    expect(
      ui.getByRole("button", { name: messages.auth.signInWithPassword }),
    ).toBeTruthy();
    expect(ui.getByText(/Enter the password for/u)).toBeTruthy();

    fireEvent.click(
      ui.getByRole("button", { name: messages.auth.useEmailCode }),
    );
    await ui.findByRole("button", { name: messages.common.sendAgain });
    expect(ui.queryByPlaceholderText(messages.auth.password)).toBeNull();
  } finally {
    client.clear();
    globalThis.fetch = originalFetch;
  }
});

test("a caller that withholds the password keeps the code step without one", async () => {
  const { QueryClient, QueryClientProvider } =
    await import("@tanstack/react-query");
  const router = await import("@tanstack/react-router");
  const { authCapabilitiesOptions } = await import("@/lib/auth-capabilities");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("auth/capabilities")) {
        return Response.json({
          ...codeOnlyCapabilities,
          reviewPasswordSignIn: true,
        });
      }
      if (url.includes("email-otp/sign-in-delivery")) {
        return Response.json({ status: "none" });
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const errorStep = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/error",
    component: () => (
      <OTPPanelBody
        email="new.member@example.test"
        onVerified={() => undefined}
        passwordStep="withheld"
        redirectTo="/account"
      />
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([errorStep]),
    history: router.createMemoryHistory({ initialEntries: ["/auth/error"] }),
    isServer: false,
  });
  try {
    await appRouter.load();
    const ui = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <router.RouterProvider router={appRouter} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    await ui.findByRole("button", { name: messages.common.sendAgain });
    await waitFor(() => {
      expect(
        client.getQueryState(authCapabilitiesOptions.queryKey)?.status,
      ).toBe("success");
    });

    expect(
      ui.queryByRole("button", { name: messages.auth.usePassword }),
    ).toBeNull();
  } finally {
    client.clear();
    globalThis.fetch = originalFetch;
  }
});

test("without a password capability the code step offers no password", async () => {
  const ui = withIntl(otpContent());

  expect(
    ui.queryByRole("button", { name: messages.auth.usePassword }),
  ).toBeNull();
});

test.each([
  ["panel", true],
  ["frame", false],
] as const)(
  "with the statement placed in the %s, the code step shows it: %p",
  async (professionalUse, shown) => {
    const { QueryClient, QueryClientProvider } =
      await import("@tanstack/react-query");
    const router = await import("@tanstack/react-router");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.includes("auth/capabilities")) {
          return Response.json(codeOnlyCapabilities);
        }
        if (url.includes("email-otp/sign-in-delivery")) {
          return Response.json({ status: "none" });
        }
        return Response.json(null);
      },
      { preconnect: () => undefined },
    );
    const root = router.createRootRoute({ component: router.Outlet });
    const otp = router.createRoute({
      getParentRoute: () => root,
      path: "/auth/otp",
      component: () => (
        <OTPPanelBody
          passwordStep="offered"
          email="someone@example.test"
          professionalUse={professionalUse}
          redirectTo="/account"
        />
      ),
    });
    const appRouter = router.createRouter({
      routeTree: root.addChildren([otp]),
      history: router.createMemoryHistory({ initialEntries: ["/auth/otp"] }),
      isServer: false,
    });
    try {
      await appRouter.load();
      const ui = render(
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages}>
            <router.RouterProvider router={appRouter} />
          </IntlProvider>
        </QueryClientProvider>,
      );

      await ui.findByRole("button", { name: messages.common.sendAgain });
      expect(
        ui.queryByText(messages.auth.professionalUseStatement) !== null,
      ).toBe(shown);
    } finally {
      client.clear();
      globalThis.fetch = originalFetch;
    }
  },
);

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { ORGANIZATION_SIGN_IN_HEADER } from "@stll/api-contract/sso-entry";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({ url: "http://localhost:3000/consent" });
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { getOauthHashFragment } = await import("@/lib/oauth-provider");
const { organizationListOptions } =
  await import("@/lib/organization/list-options");
const { STALE_TIME } = await import("@/lib/consts");
const { Route } = await import("./consent");

const clients: InstanceType<typeof QueryClient>[] = [];
let heldSession: ReturnType<typeof deferred<Response>> | undefined;

afterEach(() => {
  heldSession?.resolve(Response.json(null));
  heldSession = undefined;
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

/** The connect page of a member of two organizations, at the given address. */
const openConsent = async (
  entry: string,
  {
    organizations = "known",
    activeOrganizationId = MEMBER_SESSION.session.activeOrganizationId,
  }: {
    organizations?: "known" | "asked";
    activeOrganizationId?: string | null;
  } = {},
) => {
  const client = new QueryClient({
    // As long as the app itself takes an answer for current.
    defaultOptions: {
      queries: { retry: false, staleTime: STALE_TIME.FIVE.MINUTES },
    },
  });
  clients.push(client);
  const session = { ...MEMBER_SESSION.session, activeOrganizationId };
  client.setQueryData(sessionOptions.queryKey, { ...MEMBER_SESSION, session });
  if (organizations === "known") {
    client.setQueryData(
      organizationListOptions(MEMBER_SESSION.user.id).queryKey,
      [
        {
          id: "org_1",
          name: "First organization",
          slug: "first",
          createdAt: MEMBER_SESSION.session.createdAt,
        },
        {
          id: "org-other",
          name: "Other organization",
          slug: "other",
          createdAt: MEMBER_SESSION.session.createdAt,
        },
      ],
    );
  }
  if (activeOrganizationId !== null) {
    await client.query(roleOptions);
  }
  const Component = Route.options.component;
  if (Component === undefined) {
    throw new Error("Consent must declare its page component");
  }
  const root = router.createRootRoute();
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/consent",
    beforeLoad: () => ({
      session,
      user: MEMBER_SESSION.user,
      userId: MEMBER_SESSION.user.id,
    }),
    component: Component,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [entry] }),
    routeTree: root.addChildren([page]),
    isServer: false,
  });
  await appRouter.load();
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <FormattingProvider locale="en" timeZone="UTC">
          <router.RouterProvider router={appRouter} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { appRouter, ui };
};

test("an organization switch with a failed confirmation read leaves pending and reports once", async () => {
  const switched: string[] = [];
  const response = deferred<Response>();
  const reached = deferred<undefined>();
  heldSession = response;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/get-active-member-role")) {
        return Response.json({ role: "member" });
      }
      if (url.pathname.endsWith("/set-active")) {
        switched.push(await new Request(input, init).text());
        return Response.json({ id: "org-other" });
      }
      if (url.pathname.endsWith("/get-session")) {
        reached.resolve(undefined);
        return await response.promise;
      }
      throw new Error(`Unexpected consent request: ${url.pathname}`);
    },
    { preconnect: () => undefined },
  );
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  try {
    const { appRouter, ui } = await openConsent("/consent");
    const picker = await ui.findByRole("combobox", {
      name: messages.organization.switchOrganization,
    });
    await act(async () => fireEvent.click(picker));
    const option = await ui.findByRole("option", {
      name: "Other organization",
    });
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.click(option);
    });
    await reached.promise;
    expect(isDisabledControl(picker)).toBe(true);
    await act(async () => {
      response.resolve(
        Response.json(
          {
            code: "INTERNAL_SERVER_ERROR",
            message: "Session could not be read",
          },
          { status: 503 },
        ),
      );
    });
    await ui.findByText(messages.consent.error);
    await waitFor(() => expect(isDisabledControl(picker)).toBe(false));
    expect(switched).toHaveLength(1);
    expect(notice).toHaveBeenCalledTimes(1);
    expect(appRouter.state.location.pathname).toBe("/consent");
  } finally {
    notice.mockRestore();
  }
});

const VERIFIED_APP = { type: "verified", brand: "claude" };
const UNVERIFIED_APP = { type: "unverified", name: "Claude" };

/** The server as the connect page sees it, with an app's details at hand. */
const serveConsent = (
  answer: (body: unknown) => Response,
  {
    activeSession,
    emailOtp = true,
    client = VERIFIED_APP,
    heldScopes = [],
    organizations = () => Response.json([]),
  }: {
    /** The session once the page has switched the organization. */
    activeSession?: () => unknown;
    emailOtp?: boolean;
    client?: typeof VERIFIED_APP | typeof UNVERIFIED_APP;
    heldScopes?: string[] | (() => string[]);
    organizations?: () => Response;
  } = {},
) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/get-active-member-role")) {
        return Response.json({ role: "member" });
      }
      if (pathname.endsWith("/capabilities")) {
        return Response.json({
          emailOtp,
          localPassword: false,
          social: { google: false, apple: false, microsoft: false },
        });
      }
      if (pathname.endsWith("/organization/list")) {
        return organizations();
      }
      if (pathname.endsWith("/oauth2/consent-info")) {
        return Response.json({
          client,
          redirectTargets: ["connector.example"],
          clientIdHost: null,
          aiClientAccess: "allowed",
          heldScopes:
            typeof heldScopes === "function" ? heldScopes() : heldScopes,
        });
      }
      if (activeSession && pathname.endsWith("/set-active")) {
        return Response.json({ id: "org-other" });
      }
      if (activeSession && pathname.endsWith("/get-session")) {
        return Response.json(activeSession());
      }
      if (pathname.endsWith("/oauth2/consent")) {
        return answer(await request.json());
      }
      throw new Error(`Unexpected consent request: ${pathname}`);
    },
    { preconnect: () => undefined },
  );
};

const consentAddress = (scope: string) =>
  `/consent#${getOauthHashFragment(
    new URLSearchParams({
      client_id: "example-connector",
      redirect_uri: "https://connector.example/callback",
      scope,
      sig: "fixture",
    }).toString(),
  )}`;

type Page = Awaited<ReturnType<typeof openConsent>>["ui"];

const switchNamed = async (ui: Page, name: string) =>
  await ui.findByRole("switch", { name });
const isOn = async (ui: Page, name: string) =>
  (await switchNamed(ui, name)).getAttribute("aria-checked") === "true";
const flip = async (ui: Page, name: string) => {
  const control = await switchNamed(ui, name);
  await waitFor(() => expect(isDisabledControl(control)).toBe(false));
  await act(async () => fireEvent.click(control));
};

/** The page with a server that refuses each answer, so it can be answered again. */
const answerable = async (options: Parameters<typeof serveConsent>[1]) => {
  const answers: unknown[] = [];
  serveConsent((body) => {
    answers.push(body);
    return Response.json({ message: "Try again" }, { status: 400 });
  }, options);
  const { ui } = await openConsent(
    consentAddress("stella:read stella:matters_write stella:skills"),
  );
  const press = async (name: string) => {
    const count = answers.length;
    const button = await ui.findByRole("button", { name });
    await waitFor(() => expect(isDisabledControl(button)).toBe(false));
    await act(async () => fireEvent.click(button));
    await waitFor(() => expect(answers).toHaveLength(count + 1));
    return answers.at(-1);
  };
  return { press, ui };
};

const { canChange, canUse, switchesStartOff } = messages.consent;

test.each(["openid", "openid stella:organization_create"])(
  "%s alone requires another sign-in carrying the signed request",
  async (requested) => {
    const open = spyOn(window, "open").mockReturnValue(null);
    try {
      serveConsent(() => Response.json(null), {
        organizations: () =>
          Response.json(
            [{ id: "org_1", name: "First organization", slug: "first" }],
            {
              headers: { [ORGANIZATION_SIGN_IN_HEADER]: "company" },
            },
          ),
      });
      const address = consentAddress(requested);
      const { ui } = await openConsent(address, {
        organizations: "asked",
        activeOrganizationId: requested === "openid" ? null : "org_1",
      });
      const again = await ui.findByRole("button", {
        name: messages.auth.sso.signInAnotherWay,
      });
      expect(
        isDisabledControl(
          await ui.findByRole("button", { name: messages.consent.allow }),
        ),
      ).toBe(true);
      expect(
        await ui.findByText(
          /To use .*Claude.* with your account, sign in with your email/u,
        ),
      ).toBeTruthy();
      await act(async () => fireEvent.click(again));
      expect(open.mock.calls.at(0)?.slice(0, 2)).toEqual([
        `/auth?reauth=1${address.slice(address.indexOf("#"))}`,
        "_blank",
      ]);
    } finally {
      open.mockRestore();
    }
  },
);

test("identity-only consent with no other method explains why there is no way to approve", async () => {
  serveConsent(() => Response.json(null), {
    emailOtp: false,
    organizations: () =>
      Response.json(
        [{ id: "org_1", name: "First organization", slug: "first" }],
        { headers: { [ORGANIZATION_SIGN_IN_HEADER]: "company" } },
      ),
  });
  const { ui } = await openConsent(consentAddress("openid"), {
    organizations: "asked",
  });
  await ui.findByText(messages.session.sso.accountRequired);
  expect(
    ui.queryByRole("button", { name: messages.auth.sso.signInAnotherWay }),
  ).toBeNull();
  expect(
    isDisabledControl(ui.getByRole("button", { name: messages.consent.allow })),
  ).toBe(true);
});

test("a verified app starts with everything on, and what is switched off is not granted", async () => {
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  try {
    const { press, ui } = await answerable({});
    expect(await press(messages.consent.allow)).toMatchObject({
      accept: true,
      scope: "stella:read stella:matters_write stella:skills",
    });
    expect(ui.container.textContent).not.toContain(switchesStartOff);
    await flip(ui, canChange);
    expect(await press(messages.consent.allow)).toMatchObject({
      accept: true,
      scope: "stella:read stella:skills",
    });
    const declined = await press(messages.common.decline);
    expect(declined).toMatchObject({ accept: false });
    expect(declined).not.toHaveProperty("scope");
  } finally {
    notice.mockRestore();
  }
});

test("an unverified app starts with changing and using off, whatever it calls itself", async () => {
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  try {
    const { press, ui } = await answerable({ client: UNVERIFIED_APP });
    expect(await isOn(ui, canChange)).toBe(false);
    expect(await isOn(ui, canUse)).toBe(false);
    expect(ui.container.textContent).toContain(switchesStartOff);
    expect(await press(messages.consent.allow)).toMatchObject({
      accept: true,
      scope: "stella:read",
    });
    await flip(ui, canChange);
    // The reason stays, so nothing moves under the person's hand.
    expect(ui.container.textContent).toContain(switchesStartOff);
    expect(await press(messages.consent.allow)).toMatchObject({
      scope: "stella:read stella:matters_write",
    });
  } finally {
    notice.mockRestore();
  }
});

test("an unverified app that asks again starts with what it was given", async () => {
  serveConsent(() => Response.json({ message: "No" }, { status: 400 }), {
    client: UNVERIFIED_APP,
    heldScopes: ["stella:read", "stella:matters_write"],
  });
  const { ui } = await openConsent(
    consentAddress("stella:read stella:matters_write stella:skills"),
  );
  expect(await isOn(ui, canChange)).toBe(true);
  expect(await isOn(ui, canUse)).toBe(false);
});

test("a verified app starts without what was left off before", async () => {
  serveConsent(() => Response.json({ message: "No" }, { status: 400 }), {
    heldScopes: ["stella:read", "stella:skills"],
  });
  const { ui } = await openConsent(
    consentAddress("stella:read stella:matters_write stella:skills"),
  );
  expect(await isOn(ui, canChange)).toBe(false);
  expect(await isOn(ui, canUse)).toBe(true);
  expect(ui.container.textContent).toContain(
    messages.consent.switchesAsGranted,
  );
});

test("a switch turned on for one organization is off again in another", async () => {
  serveConsent(() => Response.json({ message: "No" }, { status: 400 }), {
    activeSession: () => ({
      ...MEMBER_SESSION,
      session: { ...MEMBER_SESSION.session, activeOrganizationId: "org-other" },
    }),
    client: UNVERIFIED_APP,
  });
  const { ui } = await openConsent(
    consentAddress("stella:read stella:matters_write"),
  );
  await flip(ui, canChange);
  expect(await isOn(ui, canChange)).toBe(true);
  const picker = await ui.findByRole("combobox", {
    name: messages.organization.switchOrganization,
  });
  await act(async () => fireEvent.click(picker));
  const option = await ui.findByRole("option", { name: "Other organization" });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse" });
    fireEvent.click(option);
  });
  await waitFor(async () => expect(await isOn(ui, canChange)).toBe(false));
});

test("coming back to the page shows what the app has by then", async () => {
  let held = ["stella:read", "stella:matters_write"];
  serveConsent(() => Response.json({ message: "No" }, { status: 400 }), {
    client: UNVERIFIED_APP,
    heldScopes: () => held,
  });
  const { ui } = await openConsent(
    consentAddress("stella:read stella:matters_write stella:documents_write"),
  );
  const heldSwitch = await ui.findByRole("switch", { checked: true });
  const heldName = heldSwitch.getAttribute("aria-label") ?? "";
  expect(heldName).toContain(canChange);
  expect(heldName.toLowerCase()).toContain(
    messages.consent.summaryMattersWrite.toLowerCase(),
  );
  await flip(ui, heldName);
  expect(await isOn(ui, heldName)).toBe(false);
  await flip(ui, heldName);
  expect(await isOn(ui, heldName)).toBe(true);
  held = [];
  await act(async () => {
    window.dispatchEvent(new Event("visibilitychange"));
  });
  await waitFor(async () => expect(await isOn(ui, canChange)).toBe(false));
});

test("with nothing left on there is nothing to allow", async () => {
  serveConsent(() => Response.json({ message: "No" }, { status: 400 }), {
    client: UNVERIFIED_APP,
  });
  const { ui } = await openConsent(consentAddress("stella:matters_write"));
  const allow = await ui.findByRole("button", { name: messages.consent.allow });
  expect(await isOn(ui, canChange)).toBe(false);
  expect(isDisabledControl(allow)).toBe(true);
  await flip(ui, canChange);
  await waitFor(() => expect(isDisabledControl(allow)).toBe(false));
});

test("the receipt counts only what was left on", async () => {
  serveConsent(() =>
    Response.json({
      redirect: true,
      url: "https://connector.example/callback?code=example",
    }),
  );
  const { ui } = await openConsent(
    consentAddress("stella:read stella:matters_write stella:skills"),
  );
  const allow = await ui.findByRole("button", { name: messages.consent.allow });
  await waitFor(() => expect(isDisabledControl(allow)).toBe(false));
  for (const name of [messages.consent.canChange, messages.consent.canUse]) {
    await act(async () => fireEvent.click(ui.getByRole("switch", { name })));
  }
  await act(async () => fireEvent.click(allow));
  await ui.findByText("1 permission");
});

test("a next request starts anew", async () => {
  serveConsent(() => Response.json({ message: "No" }, { status: 400 }));
  const { appRouter, ui } = await openConsent(
    consentAddress("stella:read stella:matters_write"),
  );
  const change = async () =>
    await ui.findByRole("switch", { name: messages.consent.canChange });
  await act(async () => fireEvent.click(await change()));
  expect((await change()).getAttribute("aria-checked")).toBe("false");
  await act(async () => {
    appRouter.history.push(
      consentAddress("stella:read stella:documents_write"),
    );
    await appRouter.load();
  });
  await waitFor(async () =>
    expect((await change()).getAttribute("aria-checked")).toBe("true"),
  );
});

test("without the organization the page names the account and waits", async () => {
  let organizationReads = 0;
  serveConsent(() => Response.json({ message: "No" }, { status: 400 }), {
    organizations: () => {
      organizationReads += 1;
      return organizationReads === 1
        ? Response.json({ message: "Unavailable" }, { status: 503 })
        : Response.json([
            {
              id: MEMBER_SESSION.session.activeOrganizationId,
              name: "First organization",
              slug: "first",
              createdAt: MEMBER_SESSION.session.createdAt,
            },
          ]);
    },
  });
  const { ui } = await openConsent(consentAddress("stella:read"), {
    organizations: "asked",
  });
  const retry = await ui.findByRole("button", {
    name: messages.common.tryAgain,
  });
  const allow = ui.getByRole("button", { name: messages.consent.allow });
  expect(ui.container.textContent).toContain(MEMBER_SESSION.user.email);
  expect(isDisabledControl(allow)).toBe(true);
  await act(async () => fireEvent.click(retry));
  await waitFor(() => expect(isDisabledControl(allow)).toBe(false));
  expect(ui.container.textContent).toContain("First organization");
});

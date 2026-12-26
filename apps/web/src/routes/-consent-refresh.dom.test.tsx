import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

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
const { organizationListOptions } = await import("@/lib/organization/queries");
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
  { organizations = "known" }: { organizations?: "known" | "asked" } = {},
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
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
  await client.query(roleOptions);
  const Component = Route.options.component;
  if (Component === undefined) {
    throw new Error("Consent must declare its page component");
  }
  const root = router.createRootRoute();
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/consent",
    beforeLoad: () => ({
      session: MEMBER_SESSION.session,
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

test("what is switched off is not granted, and nothing is narrowed otherwise", async () => {
  const answers: unknown[] = [];
  const clientInfo = {
    client: { type: "unverified", name: "Example connector" },
    redirectTargets: ["connector.example"],
    clientIdHost: null,
    aiClientAccess: "allowed",
  };
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/get-active-member-role")) {
        return Response.json({ role: "member" });
      }
      if (pathname.endsWith("/oauth2/consent-info")) {
        return Response.json(clientInfo);
      }
      if (pathname.endsWith("/oauth2/consent")) {
        answers.push(await request.json());
        // Refused, so the page stays and can be answered again.
        return Response.json({ message: "Try again" }, { status: 400 });
      }
      throw new Error(`Unexpected consent request: ${pathname}`);
    },
    { preconnect: () => undefined },
  );
  const oauthQuery = new URLSearchParams({
    client_id: "example-connector",
    redirect_uri: "https://connector.example/callback",
    scope: "stella:read stella:matters_write stella:skills",
    sig: "fixture",
  }).toString();
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  try {
    const { ui } = await openConsent(
      `/consent#${getOauthHashFragment(oauthQuery)}`,
    );
    const answer = async (name: string) => {
      const count = answers.length;
      const button = await ui.findByRole("button", { name });
      await waitFor(() => expect(isDisabledControl(button)).toBe(false));
      await act(async () => fireEvent.click(button));
      await waitFor(() => expect(answers).toHaveLength(count + 1));
      return answers.at(-1);
    };
    const change = () =>
      ui.getByRole("switch", { name: messages.consent.canChange });

    expect(await answer(messages.consent.allow)).toEqual({
      accept: true,
      oauth_query: oauthQuery,
    });
    await waitFor(() => expect(isDisabledControl(change())).toBe(false));
    await act(async () => fireEvent.click(change()));
    expect(await answer(messages.consent.allow)).toEqual({
      accept: true,
      oauth_query: oauthQuery,
      scope: "stella:read stella:skills",
    });
    expect(await answer(messages.common.decline)).toEqual({
      accept: false,
      oauth_query: oauthQuery,
    });
  } finally {
    notice.mockRestore();
  }
});

/** The server as the connect page sees it, with an app's details at hand. */
const serveConsent = (
  answer: (body: unknown) => Response,
  organizations: () => Response = () => Response.json([]),
) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/get-active-member-role")) {
        return Response.json({ role: "member" });
      }
      if (pathname.endsWith("/organization/list")) {
        return organizations();
      }
      if (pathname.endsWith("/oauth2/consent-info")) {
        return Response.json({
          client: { type: "unverified", name: "Example connector" },
          redirectTargets: ["connector.example"],
          clientIdHost: null,
          aiClientAccess: "allowed",
        });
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

test("a next request starts with everything on again", async () => {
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
  serveConsent(
    () => Response.json({ message: "No" }, { status: 400 }),
    () => {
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
  );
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

import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { SSO_CALLBACK_ERROR_CODES } from "@stll/api-contract/sso";
import type { PublicSsoProviderOption } from "@stll/api-contract/sso";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/auth" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const csMessages = (await import("@/i18n/langs/cs.json")).default;
const { OrganizationSignIn, SsoErrorScreen } =
  await import("./sso-organization-screens");

const PROVIDER_URL = "https://login.microsoftonline.com/tenant/saml2";
const LOGO = "data:image/png;base64,iVBORw0KGgo=";

const provider = (
  overrides: Partial<PublicSsoProviderOption> = {},
): PublicSsoProviderOption => ({
  providerId: "sso_firm_1a2b3c4d",
  displayName: "Firm Entra",
  protocol: "saml",
  brand: "microsoft",
  organizationName: "Harbrook & Partners",
  organizationLogo: null,
  ...overrides,
});

const clients: InstanceType<typeof QueryClient>[] = [];
const observeRedirect = () =>
  spyOn(window.location, "assign").mockImplementation(() => {
    // The provider redirect is observed, not followed.
  });
let assign: ReturnType<typeof observeRedirect>;
beforeEach(() => {
  assign = observeRedirect();
});
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  mock.restore();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mount = async (
  screen: ReactElement,
  providers: PublicSsoProviderOption[],
  locale: keyof typeof CATALOGS = "en",
) => {
  const launched: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("sso/discover")) {
        return Response.json({ providers });
      }
      if (url.includes("/sign-in/sso")) {
        launched.push(
          typeof init?.body === "string" ? JSON.parse(init.body) : null,
        );
        return Response.json({ url: PROVIDER_URL, redirect: true });
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const root = router.createRootRoute({ component: router.Outlet });
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/auth",
    component: () => screen,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/auth"] }),
    routeTree: root.addChildren([page]),
    isServer: false,
  });
  await appRouter.load();
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={CATALOGS[locale]}>
        <router.RouterProvider router={appRouter} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { ui, launched };
};

// Czech copy is hand-written; English is the source every locale follows.
const CATALOGS = { en: messages, cs: csMessages } as const;
const LOCALES = Object.keys(CATALOGS).filter(
  (locale): locale is keyof typeof CATALOGS => Object.hasOwn(CATALOGS, locale),
);

/** What shares the heading's row, the heading itself left out. */
const logoRowOf = (heading: HTMLElement) =>
  [...(heading.parentElement?.children ?? [])].filter(
    (element) => element !== heading,
  );

/** The heading's row holds the heading and one frame around the logo. */
const expectLogoBesideHeading = (heading: HTMLElement, logo: HTMLElement) => {
  const row = logoRowOf(heading);
  expect(row).toHaveLength(1);
  expect(row.at(0)?.contains(logo)).toBe(true);
};

const linkSource = {
  by: "providerId",
  providerId: "sso_firm_1a2b3c4d",
} as const;

test("a company link names the organization, shows its uploaded logo and offers only its provider", async () => {
  const { ui, launched } = await mount(
    <OrganizationSignIn redirectTo="/matters" source={linkSource} />,
    [provider({ organizationLogo: LOGO })],
  );

  const heading = await ui.findByRole("heading", {
    name: "Harbrook & Partners",
  });
  const eyebrow = ui.getByText(messages.auth.sso.company.eyebrow);
  const logo = ui.getByRole("img", { name: "Harbrook & Partners logo" });
  expect(logo.getAttribute("src")).toBe(LOGO);
  // The eyebrow comes first; the logo then sits on one row with the name.
  expect(eyebrow.compareDocumentPosition(logo)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expectLogoBesideHeading(heading, logo);
  expect(
    ui.getByText(
      "You enter your password only with Microsoft. stella has no access to it.",
    ),
  ).toBeTruthy();
  // No social sign-in on an organization's own screen: the one Microsoft
  // button is the organization's provider.
  expect(ui.getAllByRole("button")).toHaveLength(1);
  expect(
    ui.queryByRole("button", { name: messages.auth.continueWithGoogle }),
  ).toBeNull();
  const back = ui.getByRole("link", { name: "Sign in another way" });
  expect(back.getAttribute("href")).toBe("/auth?redirectTo=%2Fmatters");

  fireEvent.click(ui.getByRole("button", { name: "Continue with Microsoft" }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith(PROVIDER_URL));
  expect(launched.at(0)).toMatchObject({ providerId: "sso_firm_1a2b3c4d" });
});

test.each([
  ["no uploaded logo", null],
  [
    "a logo that is not a raster data URL",
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
  ],
])("a company link with %s shows no image", async (_label, logo) => {
  const { ui } = await mount(
    <OrganizationSignIn redirectTo="/" source={linkSource} />,
    [provider({ organizationLogo: logo })],
  );

  const heading = await ui.findByRole("heading", {
    name: "Harbrook & Partners",
  });
  expect(ui.queryByRole("img")).toBeNull();
  // No empty frame holds the logo's place: the row is just the name.
  expect(logoRowOf(heading)).toEqual([]);
});

test("a long organization name stays the heading beside its logo", async () => {
  const name =
    "Harbrook, Ellison, Vanterpool & Partners Rechtsanwaltsgesellschaft mbH";
  const { ui } = await mount(
    <OrganizationSignIn redirectTo="/" source={linkSource} />,
    [provider({ organizationName: name, organizationLogo: LOGO })],
  );

  const heading = await ui.findByRole("heading", { name });
  const logo = ui.getByRole("img", { name: `${name} logo` });
  // The logo is the name's sibling, never inside it, so wrapped lines of the
  // name stay in the heading's own column.
  expect(heading.contains(logo)).toBe(false);
  expectLogoBesideHeading(heading, logo);
});

test("a generic provider is named in words, without a mark", async () => {
  const { ui } = await mount(
    <OrganizationSignIn redirectTo="/" source={linkSource} />,
    [provider({ brand: null })],
  );

  const button = await ui.findByRole("button", {
    name: "Continue with single sign-on",
  });
  expect(button.querySelector("svg")).toBeNull();
});

test("a link to a provider that no longer exists says so and leads back", async () => {
  const { ui } = await mount(
    <OrganizationSignIn redirectTo="/" source={linkSource} />,
    [],
  );

  expect(
    await ui.findByRole("heading", {
      name: messages.auth.sso.company.linkUnavailableTitle,
    }),
  ).toBeTruthy();
  expect(ui.getByRole("link", { name: "Sign in another way" })).toBeTruthy();
});

test.each(SSO_CALLBACK_ERROR_CODES)(
  "%s gets its own heading, reason and next step in Czech and English",
  async (code) => {
    for (const locale of LOCALES) {
      const { ui } = await mount(
        <SsoErrorScreen code={code} redirectTo="/" source={linkSource} />,
        [provider()],
        locale,
      );
      const alert = await ui.findByRole("alert");
      expect(alert.textContent.length).toBeGreaterThan(10);
      expect(alert.textContent).not.toContain("auth.sso");
      expect(ui.getByRole("heading", { level: 2 }).textContent).not.toContain(
        "auth.sso",
      );
      cleanup();
    }
  },
);

test("a wrong account is offered another try at the same provider, with the code for administrators", async () => {
  const { ui, launched } = await mount(
    <SsoErrorScreen
      code="sso_email_domain_not_allowed"
      redirectTo="/"
      source={linkSource}
    />,
    [provider()],
  );

  expect(
    await ui.findByText(
      messages.auth.sso.company.eyebrowWithOrganization.replace(
        "{organization}",
        "Harbrook & Partners",
      ),
    ),
  ).toBeTruthy();
  expect(ui.getByRole("alert").textContent).toBe(
    messages.auth.sso.errors.emailDomainNotAllowed.reason,
  );
  const details = ui.getByRole("button", {
    name: messages.auth.sso.adminDetails,
  });
  expect(details.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(details);
  await waitFor(() =>
    expect(details.getAttribute("aria-expanded")).toBe("true"),
  );
  const panel = ui.getByText("sso_email_domain_not_allowed").closest("dl");
  expect(panel).not.toBeNull();
  expect(
    within(panel ?? document.body).getByText("Firm Entra (SAML 2.0)"),
  ).toBeTruthy();

  fireEvent.click(
    ui.getByRole("button", {
      name: "Try again with another Microsoft account",
    }),
  );
  await waitFor(() => expect(assign).toHaveBeenCalledWith(PROVIDER_URL));
  expect(launched.at(0)).toMatchObject({ providerId: "sso_firm_1a2b3c4d" });
});

test("an error a retry cannot fix leads back to the sign-in options instead", async () => {
  const { ui } = await mount(
    <SsoErrorScreen
      code="sso_account_link_unavailable"
      redirectTo="/"
      source={linkSource}
    />,
    [provider()],
  );

  expect(
    await ui.findByRole("link", { name: "Sign in another way" }),
  ).toBeTruthy();
  expect(ui.queryByRole("button", { name: /Try again/u })).toBeNull();
});

test("an unknown code reads as a failed sign-in and a crafted one is never echoed", async () => {
  const { ui } = await mount(
    <SsoErrorScreen
      code="Call +1 555 0100 to restore access"
      redirectTo="/"
      source={linkSource}
    />,
    [provider()],
  );

  expect(
    await ui.findByRole("heading", {
      name: messages.auth.sso.errors.signInFailed.title,
    }),
  ).toBeTruthy();
  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.sso.adminDetails }),
  );
  expect(ui.queryByText(/555 0100/u)).toBeNull();
});

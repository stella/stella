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

import type { PublicSsoProviderOption } from "@stll/api-contract/sso";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AuthCapabilities } from "./sign-in-panel.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/auth/sign-in" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { otpSearchSchema } = await import("@/routes/auth/-otp.logic");
const { SignInPanel } = await import("./sign-in-panel");

const SSO_DOMAIN = "firm.example.test";
const PROVIDER_URL = "https://login.microsoftonline.com/tenant/saml2";

const firmProvider = {
  providerId: "sso_firm_1a2b3c4d",
  displayName: "Firm Entra",
  protocol: "saml",
  brand: "microsoft",
  organizationName: "Harbrook & Partners",
  organizationLogo: null,
} satisfies PublicSsoProviderOption;

const capabilities = {
  emailOtp: true,
  localPassword: false,
  reviewPasswordSignIn: false,
  bootstrap: false,
  social: { google: false, microsoft: false, apple: false },
} satisfies AuthCapabilities;

type Requests = {
  discovered: string[];
  launched: unknown[];
  codes: string[];
};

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

const serve = (requests: Requests, options: AuthCapabilities) =>
  Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      const body: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : null;
      if (url.includes("auth/capabilities")) {
        return Response.json(options);
      }
      if (url.includes("sso/discover")) {
        const email =
          typeof body === "object" && body !== null && "email" in body
            ? String(body.email)
            : "";
        requests.discovered.push(email);
        return Response.json({
          providers: email.endsWith(`@${SSO_DOMAIN}`) ? [firmProvider] : [],
        });
      }
      if (url.includes("/sign-in/sso")) {
        requests.launched.push(body);
        return Response.json({ url: PROVIDER_URL, redirect: true });
      }
      if (url.includes("email-otp/send-verification-otp")) {
        requests.codes.push(url);
        return Response.json({ success: true });
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );

const mount = async (options: AuthCapabilities = capabilities) => {
  const requests: Requests = { discovered: [], launched: [], codes: [] };
  globalThis.fetch = serve(requests, options);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const root = router.createRootRoute({ component: router.Outlet });
  const signIn = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/sign-in",
    component: () => (
      <SignInPanel
        professionalUse="frame"
        redirectTo="/matters"
        singleSignOn="offered"
      />
    ),
  });
  const otp = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/otp",
    validateSearch: otpSearchSchema,
    component: () => <div data-testid="code-step" />,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/auth/sign-in"] }),
    routeTree: root.addChildren([signIn, otp]),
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
  await ui.findByRole("heading", { name: messages.session.signIn });
  return { ui, requests, appRouter };
};

const mainEmailField = (ui: Awaited<ReturnType<typeof mount>>["ui"]) =>
  ui.getByRole("textbox", { name: messages.common.email });

test("single sign-on is the first option and opens a work email step that replaces every other option", async () => {
  const { ui, requests } = await mount();

  const buttons = ui.getAllByRole("button");
  const entry = ui.getByRole("button", {
    name: messages.session.sso.continueWithSso,
  });
  expect(buttons.at(0)).toBe(entry);
  expect(
    ui.getByText(messages.auth.orSignInWithEmail, { exact: false }),
  ).toBeTruthy();

  fireEvent.click(entry);

  const workEmail = await ui.findByRole("textbox", {
    name: messages.auth.sso.workEmail,
  });
  expect(document.activeElement).toBe(workEmail);
  // One task on screen: no entry button, providers, divider or second field.
  expect(
    ui.queryByRole("button", { name: messages.session.sso.continueWithSso }),
  ).toBeNull();
  expect(
    ui.queryByRole("button", { name: messages.auth.continueWithGoogle }),
  ).toBeNull();
  expect(
    ui.queryByText(messages.auth.orSignInWithEmail, { exact: false }),
  ).toBeNull();
  expect(ui.queryByRole("textbox", { name: messages.common.email })).toBeNull();
  expect(ui.getAllByRole("textbox")).toHaveLength(1);

  fireEvent.change(workEmail, {
    target: { value: "someone@other.example.test" },
  });
  fireEvent.submit(workEmail.closest("form") ?? workEmail);
  expect(
    await ui.findByText(messages.auth.sso.noProviderForDomain),
  ).toBeTruthy();
  expect(requests.launched).toEqual([]);

  // The one back link restores the full list and focuses the entry again.
  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.sso.allSignInOptions }),
  );
  const restored = await ui.findByRole("button", {
    name: messages.session.sso.continueWithSso,
  });
  expect(document.activeElement).toBe(restored);
  expect(mainEmailField(ui)).toBeTruthy();

  fireEvent.click(restored);
  const reopened = await ui.findByRole("textbox", {
    name: messages.auth.sso.workEmail,
  });
  fireEvent.change(reopened, { target: { value: `jana@${SSO_DOMAIN}` } });
  fireEvent.submit(reopened.closest("form") ?? reopened);

  await waitFor(() => expect(assign).toHaveBeenCalledWith(PROVIDER_URL));
  expect(requests.launched).toHaveLength(1);
  expect(requests.launched.at(0)).toMatchObject({
    providerId: firmProvider.providerId,
    providerType: "saml",
    loginHint: `jana@${SSO_DOMAIN}`,
  });
  expect(requests.codes).toEqual([]);
});

test("a work email whose domain uses single sign-on swaps the code step for its provider while the field keeps focus", async () => {
  const { ui, requests } = await mount();
  const field = mainEmailField(ui);
  field.focus();

  fireEvent.change(field, { target: { value: `jana@${SSO_DOMAIN}` } });

  const notice = await ui.findByText(
    "Harbrook & Partners uses single sign-on.",
  );
  expect(notice.closest("[aria-live='polite']")).not.toBeNull();
  expect(document.activeElement).toBe(field);
  expect(
    ui.queryByRole("button", { name: messages.auth.continueWithEmail }),
  ).toBeNull();
  const provider = ui.getByRole("button", { name: "Continue with Microsoft" });
  expect(
    ui.queryByRole("button", { name: messages.auth.usePassword }),
  ).toBeNull();
  expect(provider.querySelector("svg")).not.toBeNull();

  fireEvent.click(provider);
  await waitFor(() => expect(assign).toHaveBeenCalledWith(PROVIDER_URL));
  expect(requests.codes).toEqual([]);

  // Another domain brings the ordinary next step back.
  fireEvent.change(field, { target: { value: "jana@other.example.test" } });
  await ui.findByRole("button", { name: messages.auth.continueWithEmail });
  expect(ui.queryByText("Harbrook & Partners uses single sign-on.")).toBeNull();
});

test("a local password stays available when a work email skips the code step", async () => {
  const { ui, requests } = await mount({
    ...capabilities,
    localPassword: true,
  });
  const email = `jana@${SSO_DOMAIN}`;
  fireEvent.change(mainEmailField(ui), { target: { value: email } });
  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.continueWithEmail }),
  );
  await ui.findByRole("button", { name: "Continue with Microsoft" });
  fireEvent.click(ui.getByRole("button", { name: messages.auth.usePassword }));
  expect(ui.getByDisplayValue(email)).toBeTruthy();
  expect(ui.getByPlaceholderText(messages.auth.password)).toBeTruthy();
  expect(requests.codes).toEqual([]);
  expect(requests.launched).toEqual([]);
  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.sso.allSignInOptions }),
  );
  expect(mainEmailField(ui)).toBe(ui.getByDisplayValue(email));
  fireEvent.click(
    await ui.findByRole("button", { name: "Continue with Microsoft" }),
  );
  await waitFor(() => expect(assign).toHaveBeenCalledWith(PROVIDER_URL));
});

test("submitting a work email before detection shows still goes straight to the provider", async () => {
  const { ui, requests } = await mount();
  const field = mainEmailField(ui);

  fireEvent.change(field, { target: { value: `jana@${SSO_DOMAIN}` } });
  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.continueWithEmail }),
  );

  await waitFor(() => expect(assign).toHaveBeenCalledWith(PROVIDER_URL));
  expect(requests.codes).toEqual([]);
});

test("an address without single sign-on continues to the code step", async () => {
  const { ui, requests, appRouter } = await mount();

  fireEvent.change(mainEmailField(ui), {
    target: { value: "someone@other.example.test" },
  });
  fireEvent.click(
    ui.getByRole("button", { name: messages.auth.continueWithEmail }),
  );

  await ui.findByTestId("code-step");
  expect(requests.codes).toHaveLength(1);
  expect(requests.launched).toEqual([]);
  expect(appRouter.state.location.search).toMatchObject({
    email: "someone@other.example.test",
  });
});

test("the sign-in page leaves the professional-use statement to its frame and offers no password link", async () => {
  const { ui } = await mount();

  expect(ui.queryByText(messages.auth.professionalUseStatement)).toBeNull();
  expect(
    ui.queryByRole("button", { name: messages.auth.usePassword }),
  ).toBeNull();
});

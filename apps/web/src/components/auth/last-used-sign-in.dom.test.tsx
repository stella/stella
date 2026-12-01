import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AuthCapabilities } from "./sign-in-panel.logic";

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
const { cleanup, render, waitFor } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { SignInPanel } = await import("./sign-in-panel");

const LAST_USED_COOKIE = "better-auth.last_used_login_method";
const cookieDescriptor = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(document),
  "cookie",
);
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = stubFetch(null);
  if (cookieDescriptor) {
    Object.defineProperty(document, "cookie", cookieDescriptor);
  }
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

// The server sets this cookie after a sign-in; the page only reads it.
const browserCookie = (read: () => string) => {
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: read,
    set: () => {
      // The fixture exposes the server cookie without persisting client writes.
    },
  });
};

const capabilities = {
  emailOtp: true,
  localPassword: true,
  reviewPasswordSignIn: false,
  bootstrap: false,
  social: { google: false, microsoft: false, apple: false },
} satisfies AuthCapabilities;

const mount = async () => {
  globalThis.fetch = stubFetch(capabilities);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const root = router.createRootRoute({ component: router.Outlet });
  const route = router.createRoute({
    getParentRoute: () => root,
    path: "/auth/sign-in",
    component: () => <SignInPanel redirectTo="/" singleSignOn="none" />,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/auth/sign-in"] }),
    routeTree: root.addChildren([route]),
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
  const emailButton = await waitFor(() =>
    ui.getByRole("button", { name: messages.auth.continueWithEmail }),
  );
  return { ui, emailButton };
};

const isFilled = (button: HTMLElement) =>
  button.classList.contains("bg-primary");

// The page marks the last-used method by emphasis alone: no badge or label
// is drawn on or beside any control.
const LAST_USED_LABEL = /last used/iu;

test.each([
  ["an email-code sign-in", "email-otp"],
  ["a password sign-in, chosen at the code step on this page", "email"],
  ["no stored method", null],
  ["an unknown method", "passkey"],
  ["a method this page does not offer", "google"],
])(
  "%s keeps the email step the filled action without a badge",
  async (_label, stored) => {
    browserCookie(() =>
      stored === null ? "" : `theme=dark; ${LAST_USED_COOKIE}=${stored}`,
    );
    const { ui, emailButton } = await mount();

    expect(isFilled(emailButton)).toBe(true);
    expect(ui.queryByText(LAST_USED_LABEL)).toBeNull();
  },
);

test("blocked cookie storage renders the page without a highlight", async () => {
  browserCookie(() => {
    throw new DOMException("blocked", "SecurityError");
  });
  const { ui, emailButton } = await mount();

  expect(isFilled(emailButton)).toBe(true);
  expect(ui.queryByText(LAST_USED_LABEL)).toBeNull();
});

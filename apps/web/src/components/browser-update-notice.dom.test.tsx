import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { cleanup, render, screen } = await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { default: floor } =
  await import("@/lib/browser-support/browser-floor.gen.json");
const {
  BOOT_NOTICE_ID,
  BOOTED_GLOBAL,
  BROWSER_UPDATE_HELP,
  DETECTED_BROWSER_GLOBAL,
} = await import("@/lib/browser-support/browser-update");
const { markBooted } = await import("@/lib/browser-support/boot-watchdog");
const { BrowserFeatureUnsupportedError } =
  await import("@/lib/browser-support/gated-feature-loader");
const { DefaultErrorComponent } = await import("@/components/route-components");

// What the in-app notices say once the app runs: a lazily loaded feature, or
// a route that failed on a missing API. The boot gate's own page is covered
// in apps/web/scripts/browser-gate.dom.test.ts.

const text = messages.browserUpdate;
const appMinimums = text.minimums
  .replace("{chrome}", () => floor.app.chrome)
  .replace("{edge}", () => floor.app.edge)
  .replace("{firefox}", () => floor.app.firefox)
  .replace("{safari}", () => floor.app.safari);

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(globalThis, DETECTED_BROWSER_GLOBAL);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Shows `/page`, whose loader failed with `failure`. */
const renderRouteError = async (failure: Error) => {
  const root = createRootRoute();
  const page = createRoute({
    getParentRoute: () => root,
    path: "/page",
    loader: () => {
      throw failure;
    },
    errorComponent: DefaultErrorComponent,
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/page"] }),
    isServer: false,
    routeTree: root.addChildren([page]),
  });
  render(
    <IntlProvider locale="en" messages={messages}>
      <RouterProvider router={router} />
    </IntlProvider>,
  );
  await screen.findByRole("status");
};

test("a route that needs a gated feature says how to update the detected browser", async () => {
  Reflect.set(globalThis, DETECTED_BROWSER_GLOBAL, {
    id: "firefox",
    label: "Firefox 128",
  });
  await renderRouteError(
    new BrowserFeatureUnsupportedError({
      message: "missing",
      missing: ["Iterator.prototype.toArray"],
    }),
  );
  const status = screen.getByRole("status");
  expect(
    [...status.querySelectorAll("p")].slice(0, 3).map((p) => p.textContent),
  ).toEqual([
    text.titleNamed.replace("{browser}", () => "Firefox 128"),
    text.reason,
    appMinimums,
  ]);
  expect(appMinimums).toContain(`Firefox ${floor.app.firefox}+`);
  const link = screen.getByRole("link");
  expect([link.textContent, link.getAttribute("href")]).toEqual([
    text.updateBrowser.replace("{browser}", () => "Firefox"),
    BROWSER_UPDATE_HELP.firefox.href,
  ]);
  expect(status.textContent).toContain(text.otherBrowser);
  expect(screen.getByRole("button", { name: text.reload })).toBeDefined();
  expect(screen.getByText(text.details)).toBeDefined();
});

test("Safari on iOS is pointed at the system update", async () => {
  Reflect.set(globalThis, DETECTED_BROWSER_GLOBAL, {
    id: "ios",
    label: "Safari 17.5",
  });
  await renderRouteError(
    new BrowserFeatureUnsupportedError({ message: "missing", missing: [] }),
  );
  expect(screen.getByRole("status").querySelector("p")?.textContent).toBe(
    text.titleNamed.replace("{browser}", () => "Safari 17.5"),
  );
  const link = screen.getByRole("link");
  expect([link.textContent, link.getAttribute("href")]).toEqual([
    text.updateIos,
    BROWSER_UPDATE_HELP.ios.href,
  ]);
  // Nothing to list, so no details.
  expect(screen.queryByText(text.details)).toBeNull();
});

test("an unknown browser gets the generic title and every vendor's help", async () => {
  await renderRouteError(
    new BrowserFeatureUnsupportedError({ message: "missing", missing: [] }),
  );
  expect(screen.getByRole("status").querySelector("p")?.textContent).toBe(
    text.title,
  );
  expect(
    screen.getAllByRole("link").map((link) => link.getAttribute("href")),
  ).toEqual([
    BROWSER_UPDATE_HELP.chrome.href,
    BROWSER_UPDATE_HELP.edge.href,
    BROWSER_UPDATE_HELP.firefox.href,
    BROWSER_UPDATE_HELP.safari.href,
  ]);
});

test("an app that starts after the boot gate's reload bar removes it", () => {
  const bar = document.createElement("div");
  bar.id = BOOT_NOTICE_ID;
  document.body.append(bar);
  try {
    markBooted();
    expect(Reflect.get(globalThis, BOOTED_GLOBAL)).toBe(true);
    expect(document.querySelector(`#${BOOT_NOTICE_ID}`)).toBeNull();
  } finally {
    bar.remove();
    Reflect.deleteProperty(globalThis, BOOTED_GLOBAL);
  }
});

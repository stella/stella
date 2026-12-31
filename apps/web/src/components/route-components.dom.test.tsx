import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, spyOn, test } from "bun:test";

import { ACTION_ADMISSION_REFUSALS } from "@stll/api-contract/action-admission";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
import { intlErrorHandlers } from "@/i18n/intl-errors";
// The fallback views render before the root has loaded a locale, so they
// render here against the shell (`core`) alone: a key from any other domain
// panics through the shared missing-message handler.
import ar from "@/i18n/namespaces/ar/core.json";
import en from "@/i18n/namespaces/en/core.json";
import type { RouteErrorLifecycleController } from "@/lib/analytics/route-error-lifecycle";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });
Object.assign(globalThis, { __APP_VERSION__: "test" });
const { fireEvent, render, cleanup } = await import("@testing-library/react");
const { registerUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const { renderToStaticMarkup } = await import("react-dom/server");
const { within } = await import("@testing-library/dom");
const { CancelledError, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { RouteErrorLifecycleProvider } =
  await import("@/lib/analytics/route-error-lifecycle-context");
const { APIError } = await import("@/lib/errors/api");
const { AuthClientError } = await import("@/lib/errors/auth");
const { DefaultErrorComponent, DefaultNotFoundComponent, ReportProblem } =
  await import("./route-components");

afterAll(async () => await unregisterDomEnvironment());

test("not found renders a message and a route back without redirecting", () => {
  const root = createRootRoute();
  const router = createRouter({
    isServer: true,
    history: createMemoryHistory({ initialEntries: ["/time/invoices"] }),
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/workspaces" }),
    ]),
  });
  const markup = renderToStaticMarkup(
    <IntlProvider
      locale="en"
      messages={en}
      timeZone="UTC"
      {...intlErrorHandlers("en")}
    >
      <RouterContextProvider router={router}>
        <DefaultNotFoundComponent />
      </RouterContextProvider>
    </IntlProvider>,
  );
  const container = document.createElement("div");
  // safe-html: markup comes from React renderToStaticMarkup above, which escapes text.
  container.innerHTML = markup;
  const ui = within(container);

  expect(ui.getByRole("heading").textContent).toBe(
    "This page is not available",
  );
  expect(
    ui
      .getByRole("link", { name: en.navigation.goToMatters })
      .getAttribute("href"),
  ).toBe("/workspaces");
});

const checkReportDialog = async (shell: boolean) => {
  const { default: full } = await import("@/i18n/langs/en.json");
  const client = new QueryClient();
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute(),
  });
  const reference = "ERR-1234-5678-90AB";
  try {
    const view = (messages: typeof en | typeof full) => (
      <QueryClientProvider client={client}>
        <RouterContextProvider router={router}>
          <IntlProvider
            locale="en"
            messages={messages}
            timeZone="UTC"
            {...intlErrorHandlers("en")}
          >
            <ReportProblem errorReference={reference} />
          </IntlProvider>
        </RouterContextProvider>
      </QueryClientProvider>
    );
    const page = render(view(shell ? en : full));
    await pressWhenEnabled(() =>
      page.getByRole("button", { name: en.routeError.reportProblem }),
    );
    const dialog = await page.findByRole("dialog", { name: en.feedback.title });
    expect(within(dialog).queryByText(en.feedback.area) !== null).toBe(!shell);
    const subject = within(dialog).getByLabelText(en.feedback.subject);
    expect(subject).toHaveProperty(
      "value",
      en.feedback.errorTitle.replace("{reference}", () => reference),
    );
    if (shell) {
      subject.focus();
      fireEvent.change(subject, { target: { value: "Meeting notes" } });
      page.rerender(view(full));
      await within(dialog).findByText(en.feedback.area);
      expect(document.activeElement).toBe(subject);
      expect(subject).toHaveProperty("value", "Meeting notes");
    }
  } finally {
    cleanup();
    client.clear();
  }
};

test("the report button opens the loaded feedback dialog with the error reference", async () => {
  await checkReportDialog(false);
});

test("a report with only the core catalogue opens without the area picker", async () => {
  await checkReportDialog(true);
});

for (const dirty of [true, false]) {
  test(`a second report dialog failure offers reload with unsaved work = ${dirty}`, async () => {
    const load = mock(async () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    const release = registerUnsavedWork(() => dirty);
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    try {
      const page = render(
        <IntlProvider
          locale="en"
          messages={en}
          timeZone="UTC"
          {...intlErrorHandlers("en")}
        >
          <ReportProblem errorReference="ERR-1234-5678-90AB" load={load} />
        </IntlProvider>,
      );
      fireEvent.click(
        page.getByRole("button", { name: en.routeError.reportProblem }),
      );
      await pressWhenEnabled(() =>
        page.getByRole("button", { name: en.common.retry }),
      );
      await page.findByRole("button", { name: en.common.reload });
      expect(page.getByRole("alert").textContent).toBe(
        `${en.common.partLoadFailed} ${dirty ? en.common.partSaveReload : en.common.partReload}`,
      );
      expect(reload).not.toHaveBeenCalled();
      await pressWhenEnabled(() =>
        page.getByRole("button", { name: en.common.reload }),
      );
      expect(reload).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      release();
      reload.mockRestore();
    }
  });
}

const errors = [
  { kind: "cancellation", error: new CancelledError({ revert: true }) },
  { kind: "network", error: new TypeError("Failed to fetch") },
  ...[400, 401, 403, 404, 429, 500, 503].map((status) => ({
    kind: `HTTP ${status}`,
    error: new APIError({ status, message: "Request failed" }),
  })),
  {
    kind: "membership",
    error: new AuthClientError({
      status: 403,
      statusText: "Forbidden",
      code: "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
      message: "Membership required",
    }),
  },
  { kind: "unknown", error: new Error("Unexpected failure") },
  ...Object.entries(ACTION_ADMISSION_REFUSALS).map(([code, { status }]) => ({
    kind: `admission ${code}`,
    error: new APIError({ code, status, message: "Action refused" }),
  })),
];

for (const { locale, messages } of [
  { locale: "en", messages: en },
  { locale: "ar", messages: ar },
]) {
  for (const { kind, error } of errors) {
    test(`global ${kind} fallback has visible text and an action immediately in ${locale}`, () => {
      const client = new QueryClient({
        defaultOptions: { queries: { enabled: false, retry: false } },
      });
      const root = createRootRoute();
      const router = createRouter({
        isServer: true,
        history: createMemoryHistory({ initialEntries: ["/law/cases"] }),
        routeTree: root.addChildren([
          createRoute({ getParentRoute: () => root, path: "/law/cases" }),
          createRoute({ getParentRoute: () => root, path: "/workspaces" }),
          createRoute({ getParentRoute: () => root, path: "/auth" }),
        ]),
      });
      const controller = {
        caught: () => undefined,
        routeResolved: () => undefined,
        retryStarted: async () => undefined,
        shown: () => undefined,
        updateInspectorState: () => undefined,
      } satisfies RouteErrorLifecycleController;
      // An error boundary must be useful before effects, automatic retries,
      // or authentication redirects have had a chance to run.
      const markup = renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <IntlProvider
            locale={locale}
            messages={messages}
            timeZone="UTC"
            {...intlErrorHandlers(locale)}
          >
            <RouteErrorLifecycleProvider controller={controller}>
              <RouterContextProvider router={router}>
                <DefaultErrorComponent error={error} reset={() => undefined} />
              </RouterContextProvider>
            </RouteErrorLifecycleProvider>
          </IntlProvider>
        </QueryClientProvider>,
      );
      const container = document.createElement("div");
      // safe-html: markup comes from React renderToStaticMarkup above, which escapes text.
      container.innerHTML = markup;
      const ui = within(container);
      const message =
        ui.queryByRole("heading", { level: 1 }) ?? ui.getByRole("status");
      expect(message.textContent.trim().length).toBeGreaterThan(0);
      // Every failure takes the one shape; a refused action has its own.
      expect(
        container.querySelectorAll('[data-slot="message-page"]'),
      ).toHaveLength(kind.startsWith("admission") ? 0 : 1);
      const actions = [
        ...ui.queryAllByRole("button"),
        ...ui.queryAllByRole("link"),
      ];
      expect(actions.length).toBeGreaterThan(0);
      expect(actions.some((action) => action.textContent.trim())).toBe(true);
      client.clear();
    });
  }
}

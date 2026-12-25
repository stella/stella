import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });
Object.assign(import.meta.env, {
  VITE_API_URL: "http://localhost:3001",
  VITE_BETA_FEATURES_ENABLED: "true",
});

const originalFetch = globalThis.fetch;
// Auth client imports start the boot prefetch before the per-test transport.
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const React = await import("react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { GlobalTimer } = await import("@/features/time-timers/global-timer");
const {
  isTimeBillingPreviewEnabled,
  isTimeBillingRouteEnabled,
  useTimeBillingChromeEnabled,
  useTimeBillingPreviewEnabled,
} = await import("@/hooks/use-time-billing-preview");
const { browserStorage } = await import("@/lib/account/browser-storage");
const { rememberTimeBillingAccess } =
  await import("@/lib/workspaces/time-billing-access-memory");
const { Route: BetaRoute } =
  await import("@/routes/_protected.settings/account.beta");

// The caller the shell renders as (see renderShell).
const CALLER = { userId: "member", organizationId: "org-a" };

const WORKSPACES_NAVIGATION_PATH = "/v1/workspaces/navigation";
const DEPLOYMENT_FEATURES_PATH =
  "/v1/organization-settings/deployment-features";
const FEATURE_ENROLMENTS_PATH = "/v1/organization-settings/feature-enrolments";
const TIME_TIMERS_PATH = "/v1/time-timers";
const expectNoDeploymentFeaturesRequest = (paths: string[]) => {
  expect(paths).not.toContain(DEPLOYMENT_FEATURES_PATH);
};

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Serves the caller's navigation decision and enrolments, recording requests. */
const serve = ({
  enrolled = false,
  offered = true,
  failRead = false,
  failWrite = false,
  beforeWrite,
}: {
  enrolled?: boolean;
  offered?: boolean;
  failRead?: boolean;
  failWrite?: boolean;
  beforeWrite?: () => Promise<unknown>;
} = {}) => {
  const paths: string[] = [];
  let currentEnrolment = enrolled;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      paths.push(url.pathname);
      if (url.pathname.endsWith("/get-session")) {
        return Response.json({
          session: {
            userId: CALLER.userId,
            activeOrganizationId: CALLER.organizationId,
          },
          user: { id: CALLER.userId, email: "member@example.test" },
        });
      }
      if (
        failRead &&
        (url.pathname === WORKSPACES_NAVIGATION_PATH ||
          url.pathname === FEATURE_ENROLMENTS_PATH)
      ) {
        return Response.json({ message: "unavailable" }, { status: 503 });
      }
      if (url.pathname === WORKSPACES_NAVIGATION_PATH) {
        return Response.json({
          items: [],
          workspaces: [],
          limit: 100,
          nextCursor: null,
          features: { timeBilling: offered && currentEnrolment },
        });
      }
      if (url.pathname === FEATURE_ENROLMENTS_PATH) {
        return Response.json({
          features: offered
            ? [
                {
                  featureId: "time-billing",
                  enrolled: currentEnrolment,
                  requires: [],
                },
              ]
            : [],
        });
      }
      if (url.pathname === `${FEATURE_ENROLMENTS_PATH}/time-billing`) {
        await beforeWrite?.();
        if (failWrite) {
          return Response.json({ message: "unavailable" }, { status: 503 });
        }
        currentEnrolment = method === "PUT";
        return Response.json({
          featureId: "time-billing",
          enrolled: currentEnrolment,
        });
      }
      if (url.pathname === TIME_TIMERS_PATH) {
        return Response.json({ items: [], nextCursor: null });
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  return paths;
};

const newQueryClient = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(roleOptions.queryKey, "owner");
  return queryClient;
};

const OfferProbe = () =>
  React.createElement(
    React.Fragment,
    null,
    React.createElement(
      "output",
      { "data-testid": "offer" },
      String(useTimeBillingChromeEnabled()),
    ),
    React.createElement(
      "output",
      { "data-testid": "requests" },
      String(useTimeBillingPreviewEnabled()),
    ),
  );

const BetaPage = BetaRoute.options.component;
if (BetaPage === undefined) {
  throw new Error("The beta settings route has no component.");
}

const renderShell = (queryClient: InstanceType<typeof QueryClient>) =>
  render(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {React.createElement(
          AuthenticatedUserProvider,
          {
            user: {
              activeOrganizationId: "org-a",
              email: "member@example.test",
              id: "member",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            },
          },
          React.createElement(
            FormattingProvider,
            { locale: "en-GB", timeZone: "UTC" },
            React.createElement(OfferProbe),
            React.createElement(GlobalTimer),
            React.createElement(BetaPage),
          ),
        )}
      </IntlProvider>,
    ),
  );

const settle = async () => {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
  });
};

const neverAnswers = () => {
  globalThis.fetch = Object.assign(
    async () => await Promise.withResolvers<Response>().promise,
    {
      preconnect: () => undefined,
    },
  );
};

describe("time billing while the server decision is on its way", () => {
  afterEach(() => browserStorage("local")?.clear());

  test("a caller who has it keeps it across a reload", () => {
    rememberTimeBillingAccess(CALLER.organizationId, true);
    neverAnswers();
    const view = renderShell(newQueryClient());
    expect(view.getByTestId("offer").textContent).toBe("true");
  });

  test("requests wait for the server even when a grant is remembered", () => {
    rememberTimeBillingAccess(CALLER.organizationId, true);
    neverAnswers();
    const view = renderShell(newQueryClient());
    expect(view.getByTestId("requests").textContent).toBe("false");
  });

  test("a caller who was refused stays refused", () => {
    rememberTimeBillingAccess(CALLER.organizationId, false);
    neverAnswers();
    const view = renderShell(newQueryClient());
    expect(view.getByTestId("offer").textContent).toBe("false");
  });

  test("another organization's answer does not carry over", () => {
    rememberTimeBillingAccess("org-b", true);
    neverAnswers();
    const view = renderShell(newQueryClient());
    expect(view.getByTestId("offer").textContent).toBe("false");
  });

  test("the server's answer replaces what was remembered", async () => {
    rememberTimeBillingAccess(CALLER.organizationId, true);
    serve({ offered: false, enrolled: true });
    const view = renderShell(newQueryClient());
    await waitFor(() =>
      expect(view.getByTestId("offer").textContent).toBe("false"),
    );
    cleanup();
    neverAnswers();
    const reloaded = renderShell(newQueryClient());
    expect(reloaded.getByTestId("offer").textContent).toBe("false");
  });
});

describe("time billing access follows the caller's server decision", () => {
  test("the kill switch hides surfaces, avoids timer requests, and hides enrolment", async () => {
    const paths = serve({ offered: false, enrolled: true });
    const view = renderShell(newQueryClient());

    await waitFor(() => expect(paths).toContain(WORKSPACES_NAVIGATION_PATH));
    await settle();

    expect(view.getByTestId("offer").textContent).toBe("false");
    expect(paths).not.toContain(TIME_TIMERS_PATH);
    expectNoDeploymentFeaturesRequest(paths);
    expect(view.queryAllByText(messages.common.timeBilling)).toHaveLength(0);
  });

  test("unenrolled callers may opt in but cannot load billing routes", async () => {
    const paths = serve();
    const queryClient = newQueryClient();
    await queryClient.query(workspacesNavigationOptions(CALLER));
    expect(await isTimeBillingRouteEnabled(queryClient, CALLER)).toBe(false);
    expect(await isTimeBillingPreviewEnabled(queryClient, CALLER)).toBe(false);
    const view = renderShell(queryClient);
    await waitFor(() =>
      expect(
        view.getAllByText(messages.common.timeBilling).length,
      ).toBeGreaterThan(0),
    );
    expect(view.getByTestId("offer").textContent).toBe("false");
    expect(paths).not.toContain(TIME_TIMERS_PATH);
    expect(
      paths.filter((path) => path === WORKSPACES_NAVIGATION_PATH),
    ).toHaveLength(1);
    expectNoDeploymentFeaturesRequest(paths);
  });

  test("enrolled callers load billing routes and poll timers without a browser preference", async () => {
    const paths = serve({ enrolled: true });
    const queryClient = newQueryClient();
    expect(await isTimeBillingRouteEnabled(queryClient, CALLER)).toBe(true);
    expect(await isTimeBillingPreviewEnabled(queryClient, CALLER)).toBe(true);
    const view = renderShell(queryClient);
    await waitFor(() =>
      expect(view.getByTestId("offer").textContent).toBe("true"),
    );
    await waitFor(() => expect(paths).toContain(TIME_TIMERS_PATH));
    expect(
      paths.filter((path) => path === WORKSPACES_NAVIGATION_PATH),
    ).toHaveLength(1);
    expectNoDeploymentFeaturesRequest(paths);
  });

  test("caller navigation decisions stay isolated by user and organization", async () => {
    const paths = serve();
    const queryClient = newQueryClient();
    const otherCaller = { userId: "member-2", organizationId: "org-b" };
    queryClient.setQueryData(workspacesNavigationOptions(CALLER).queryKey, {
      workspaces: [],
      features: { timeBilling: false },
    });
    queryClient.setQueryData(
      workspacesNavigationOptions(otherCaller).queryKey,
      {
        workspaces: [],
        features: { timeBilling: true },
      },
    );

    expect(await isTimeBillingPreviewEnabled(queryClient, CALLER)).toBe(false);
    expect(await isTimeBillingPreviewEnabled(queryClient, otherCaller)).toBe(
      true,
    );
    expect(paths).toHaveLength(0);
    expect(workspacesNavigationOptions(CALLER).queryKey).not.toEqual(
      workspacesNavigationOptions({ ...CALLER, organizationId: "org-c" })
        .queryKey,
    );
    expect(workspacesNavigationOptions(CALLER).queryKey).not.toEqual(
      workspacesNavigationOptions({ ...CALLER, userId: "member-3" }).queryKey,
    );
    expectNoDeploymentFeaturesRequest(paths);
  });

  test("opting in and out reconciles navigation with the server", async () => {
    const paths = serve();
    const queryClient = newQueryClient();
    // The signed-in frame has read the session; a save refreshes for its owner.
    await queryClient.query(sessionOptions);
    const view = renderShell(queryClient);
    await waitFor(() =>
      expect(
        view.getAllByText(messages.common.timeBilling).length,
      ).toBeGreaterThan(0),
    );
    const billingSwitch = view.getByRole("switch", {
      name: messages.common.timeBilling,
    });
    fireEvent.click(billingSwitch);
    await waitFor(() =>
      expect(view.getByTestId("offer").textContent).toBe("true"),
    );
    expect(paths).toContain(`${FEATURE_ENROLMENTS_PATH}/time-billing`);
    await waitFor(() =>
      expect(
        paths.filter((path) => path === WORKSPACES_NAVIGATION_PATH).length,
      ).toBeGreaterThan(1),
    );
    await waitFor(() =>
      expect(billingSwitch.hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(billingSwitch);
    await waitFor(() =>
      expect(view.getByTestId("offer").textContent).toBe("false"),
    );
    expectNoDeploymentFeaturesRequest(paths);
  });

  test("a failed enrolment rolls the optimistic switch back", async () => {
    const writeResponse = Promise.withResolvers();
    const paths = serve({
      failWrite: true,
      beforeWrite: async () => await writeResponse.promise,
    });
    const view = renderShell(newQueryClient());
    await waitFor(() =>
      expect(
        view.getAllByText(messages.common.timeBilling).length,
      ).toBeGreaterThan(0),
    );
    const billingSwitch = view.getByRole("switch", {
      name: messages.common.timeBilling,
    });
    fireEvent.click(billingSwitch);
    await waitFor(() =>
      expect(paths).toContain(`${FEATURE_ENROLMENTS_PATH}/time-billing`),
    );
    await waitFor(() =>
      expect(billingSwitch.getAttribute("aria-checked")).toBe("true"),
    );
    expect(view.getByTestId("offer").textContent).toBe("false");
    writeResponse.resolve(undefined);
    await waitFor(() =>
      expect(billingSwitch.getAttribute("aria-checked")).toBe("false"),
    );
    expect(view.getByTestId("offer").textContent).toBe("false");
    expectNoDeploymentFeaturesRequest(paths);
    expect(paths).not.toContain(TIME_TIMERS_PATH);
  });

  test("failed server answers offer nothing and never poll timers", async () => {
    const paths = serve({ failRead: true });
    const view = renderShell(newQueryClient());
    await waitFor(() => expect(paths).toContain(WORKSPACES_NAVIGATION_PATH));
    await settle();
    expect(view.getByTestId("offer").textContent).toBe("false");
    expect(paths).not.toContain(TIME_TIMERS_PATH);
    expectNoDeploymentFeaturesRequest(paths);
    expect(view.queryAllByText(messages.common.timeBilling)).toHaveLength(0);
    // The failure and the retry that recovers it stand together in its row.
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toBe(
        messages.errors.actionFailed,
      ),
    );
    const row = view.getByRole("alert").closest("li");
    expect(row).not.toBeNull();
    expect(
      within(row ?? document.body).getByRole("button", {
        name: messages.common.retry,
      }),
    ).toBeDefined();
  });
});

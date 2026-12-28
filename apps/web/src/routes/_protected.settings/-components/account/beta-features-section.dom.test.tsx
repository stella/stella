import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/profile",
});
Object.assign(import.meta.env, {
  VITE_API_URL: "http://localhost:3001",
  VITE_BETA_FEATURES_ENABLED: "true",
});

const originalFetch = globalThis.fetch;
// Auth client imports start the boot prefetch before the per-test transport.
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { BetaFeaturesSection } =
  await import("@/routes/_protected.settings/-components/account/beta-features-section");

const FEATURE_ENROLMENTS_PATH = "/v1/organization-settings/feature-enrolments";

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Each read of the enrolment list the page made. */
const reads: string[] = [];

/** Serves the enrolment list and its toggles the way the API answers them. */
const serve = (initial: {
  timeBilling: boolean;
  activity: boolean;
  save?: Promise<void>;
  answer?: "stored" | "lost" | "refused";
}) => {
  const { save, answer = "stored", ...enrolled } = initial;
  const writes: string[] = [];
  reads.length = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url.pathname.endsWith("/get-session")) {
        return Response.json({
          session: { userId: "member", activeOrganizationId: "org-a" },
          user: { id: "member", email: "member@example.test", name: "Member" },
        });
      }
      if (url.pathname.startsWith("/v1/workspaces")) {
        return Response.json({
          items: [],
          workspaces: [],
          nextCursor: null,
          features: { timeBilling: enrolled.timeBilling },
        });
      }
      if (url.pathname === FEATURE_ENROLMENTS_PATH) {
        reads.push(url.pathname);
        return Response.json({
          features: [
            {
              featureId: "time-billing",
              enrolled: enrolled.timeBilling,
              requires: [],
            },
            {
              featureId: "activity-timeline",
              enrolled: enrolled.activity,
              requires: ["time-billing"],
            },
          ],
        });
      }
      if (url.pathname === `${FEATURE_ENROLMENTS_PATH}/time-billing`) {
        writes.push(method);
        await save;
        if (answer === "refused") {
          return Response.json({ message: "Refused" }, { status: 409 });
        }
        enrolled.timeBilling = method === "PUT";
        if (!enrolled.timeBilling) {
          enrolled.activity = false;
        }
        if (answer === "lost") {
          throw new TypeError("Failed to fetch");
        }
        return Response.json({
          featureId: "time-billing",
          enrolled: enrolled.timeBilling,
        });
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  return writes;
};

const renderPage = (
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) =>
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-a",
            email: "member@example.test",
            id: "member",
            image: null,
            name: "Member",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <FormattingProvider locale="en-GB" timeZone="UTC">
            <PendingTextIntlScope formattingLocale="en-GB">
              <BetaFeaturesSection />
            </PendingTextIntlScope>
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

const switchFor = (view: ReturnType<typeof renderPage>, title: string) =>
  view.getByRole("switch", { name: title });

const hover = (element: HTMLElement) => {
  fireEvent.pointerEnter(element, { pointerType: "mouse" });
  fireEvent.pointerMove(element, { pointerType: "mouse" });
  fireEvent.mouseEnter(element);
  fireEvent.mouseMove(element);
};

const openTooltips = () =>
  [...document.querySelectorAll('[data-slot="tooltip-popup"]')].map(
    (popup) => popup.textContent,
  );

const isDisabled = (element: HTMLElement) =>
  element.dataset["disabled"] !== undefined;

test("activity cannot be turned on before time billing and says why", async () => {
  serve({ timeBilling: false, activity: false });
  const view = renderPage();
  await waitFor(() =>
    expect(
      switchFor(view, messages.settings.account.betaActivity),
    ).toBeDefined(),
  );
  const activity = switchFor(view, messages.settings.account.betaActivity);
  expect(isDisabled(activity)).toBe(true);
  expect(isDisabled(switchFor(view, messages.common.timeBilling))).toBe(false);
  const reason = messages.settings.account.betaRequiresFeatures.replace(
    "{features}",
    () => messages.common.timeBilling,
  );
  expect(view.getByText(reason)).toBeDefined();
  act(() => {
    hover(activity);
  });
  await waitFor(() => expect(openTooltips()).toEqual([reason]));
});

test("with time billing on, activity can be turned on and time billing warns that it stops activity", async () => {
  serve({ timeBilling: true, activity: true });
  const view = renderPage();
  await waitFor(() =>
    expect(
      view.getByText(
        `${
          messages.settings.account.betaTimeBillingDescription
        } ${messages.settings.account.betaTurnsOffFeatures.replace(
          "{features}",
          () => messages.settings.account.betaActivity,
        )}`,
      ),
    ).toBeDefined(),
  );
  expect(
    isDisabled(switchFor(view, messages.settings.account.betaActivity)),
  ).toBe(false);
  act(() => {
    switchFor(view, messages.common.timeBilling).click();
  });
  await waitFor(() =>
    expect(
      switchFor(view, messages.settings.account.betaActivity).getAttribute(
        "aria-checked",
      ),
    ).toBe("false"),
  );
  await waitFor(() =>
    expect(
      isDisabled(switchFor(view, messages.settings.account.betaActivity)),
    ).toBe(true),
  );
});

test("saving a dependency pauses self-serve toggles until the change settles", async () => {
  const save = Promise.withResolvers<undefined>();
  const writes = serve({
    timeBilling: false,
    activity: false,
    save: save.promise,
  });
  const view = renderPage();
  const billing = messages.common.timeBilling;
  const activity = messages.settings.account.betaActivity;
  await view.findByRole("switch", { name: billing });
  act(() => {
    view.getByText(billing).click();
  });
  await waitFor(() => {
    expect(writes).toEqual(["PUT"]);
    expect(switchFor(view, billing).getAttribute("aria-checked")).toBe("true");
    expect(isDisabled(switchFor(view, billing))).toBe(true);
    expect(isDisabled(switchFor(view, activity))).toBe(true);
  });
  expect(isDisabled(switchFor(view, messages.settings.account.betaInbox))).toBe(
    false,
  );
  save.resolve(undefined);
  await waitFor(() => {
    expect(isDisabled(switchFor(view, billing))).toBe(false);
    expect(isDisabled(switchFor(view, activity))).toBe(false);
  });
  expect(switchFor(view, billing).getAttribute("aria-checked")).toBe("true");
});

// A refusal reads the list too: another tab may have turned off a feature
// this one requires.
test.each([
  { answer: "stored", checked: "true", navigationStale: true },
  { answer: "lost", checked: "true", navigationStale: true },
  { answer: "refused", checked: "false", navigationStale: false },
] as const)(
  "a change that is $answer reads the list once more",
  async ({ answer, checked, navigationStale }) => {
    const writes = serve({ timeBilling: false, activity: false, answer });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await client.query(sessionOptions);
    // The matters navigation, as another page left it in the cache.
    const { queryKey } = workspacesNavigationOptions({
      organizationId: "org-a",
      userId: "member",
    });
    await client.query({
      ...workspacesNavigationOptions({
        organizationId: "org-a",
        userId: "member",
      }),
    });
    const view = renderPage(client);
    const billing = messages.common.timeBilling;
    await view.findByRole("switch", { name: billing });
    act(() => {
      switchFor(view, billing).click();
    });
    await waitFor(() => {
      expect(writes).toEqual(["PUT"]);
      expect(client.isMutating()).toBe(0);
      expect(client.isFetching()).toBe(0);
    });
    expect(reads).toHaveLength(2);
    expect(switchFor(view, billing).getAttribute("aria-checked")).toBe(checked);
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(navigationStale);
    client.clear();
  },
);

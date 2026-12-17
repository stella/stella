import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/beta",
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
const { BetaFeaturesPage } =
  await import("@/routes/_protected.settings/-account.beta.page");

const FEATURE_ENROLMENTS_PATH = "/v1/organization-settings/feature-enrolments";

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Serves the enrolment list and its toggles the way the API answers them. */
const serve = (initial: {
  timeBilling: boolean;
  activity: boolean;
  save?: Promise<void>;
}) => {
  const { save, ...enrolled } = initial;
  const writes: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url.pathname === FEATURE_ENROLMENTS_PATH) {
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
        enrolled.timeBilling = method === "PUT";
        if (!enrolled.timeBilling) {
          enrolled.activity = false;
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

const renderPage = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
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
              <BetaFeaturesPage />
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
  expect(isDisabled(switchFor(view, messages.common.workflows))).toBe(false);
  save.resolve(undefined);
  await waitFor(() => {
    expect(isDisabled(switchFor(view, billing))).toBe(false);
    expect(isDisabled(switchFor(view, activity))).toBe(false);
  });
  expect(switchFor(view, billing).getAttribute("aria-checked")).toBe("true");
});

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

// A phone: stella desktop runs on none.
GlobalRegistrator.register({
  settings: {
    navigator: {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
    },
  },
  url: "http://localhost:3000/onboarding",
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const messages = (await import("@/i18n/langs/en.json")).default;
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-queries");
const { DownloadStep } = await import("./download-step");

const DESKTOP_PAGE = "http://localhost:3000/settings/account/connections";

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "share");
  globalThis.fetch = originalFetch;
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const openLastStep = async () => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        ...MEMBER_SESSION,
        session: { ...MEMBER_SESSION.session, activeOrganizationId: null },
      }),
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await client.query(sessionOptions);
  const root = router.createRootRoute({
    component: () => (
      <DownloadStep onNext={() => undefined} onPoint={() => undefined} />
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: root,
  });
  await appRouter.load();
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <router.RouterProvider router={appRouter} />
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const offerSharing = (share: (link: ShareData) => Promise<void>) => {
  const shared = mock(share);
  Object.defineProperty(navigator, "share", {
    configurable: true,
    value: shared,
  });
  return shared;
};

test("a phone hands the desktop app's page to a computer, and offers no download", async () => {
  const shared = offerSharing(async () => undefined);
  const ui = await openLastStep();
  expect(ui.queryByText(messages.common.download)).toBeNull();
  fireEvent.click(
    await ui.findByRole("button", { name: messages.onboarding.shareLink }),
  );
  await waitFor(() => expect(shared).toHaveBeenCalledTimes(1));
  expect(shared.mock.calls.at(0)).toEqual([
    {
      title: messages.settings.account.security.desktopApp,
      url: DESKTOP_PAGE,
    },
  ]);
});

test("a device without a share sheet copies the same link", async () => {
  const write = spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const ui = await openLastStep();
  fireEvent.click(
    await ui.findByRole("button", { name: messages.common.copyLink }),
  );
  await ui.findByRole("button", { name: messages.common.copied });
  expect(write).toHaveBeenCalledWith(DESKTOP_PAGE);
});

test("closing the share sheet is not reported as a failure, a refusal is", async () => {
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  const outcomes = ["AbortError", "NotAllowedError"];
  const shared = offerSharing(async () => {
    throw new DOMException("Not shared", outcomes.shift());
  });
  const ui = await openLastStep();
  const button = await ui.findByRole("button", {
    name: messages.onboarding.shareLink,
  });
  fireEvent.click(button);
  await waitFor(() => expect(shared).toHaveBeenCalledTimes(1));
  fireEvent.click(button);
  await waitFor(() => expect(notice).toHaveBeenCalledTimes(1));
  expect(notice.mock.calls.at(0)?.at(0)).toMatchObject({
    title: messages.onboarding.shareLinkFailed,
  });
  expect(shared).toHaveBeenCalledTimes(2);
});

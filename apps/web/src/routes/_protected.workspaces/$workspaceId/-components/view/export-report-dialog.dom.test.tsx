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

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { useState } = await import("react");
const { IntlProvider } = await import("use-intl");
const { Button } = await import("@stll/ui/button");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { assignUserStorage, releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { ExportReportControl } = await import("./export-report-dialog");

const WORKSPACE = "019086ce-4321-7000-8000-000000000001";
const VIEW = "019086ce-4321-7000-8000-000000000002";
const TEMPLATE = "019086ce-4321-7000-8000-000000000003";
const OPEN = "Open the export";
const user = {
  id: MEMBER_SESSION.user.id,
  activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
  email: "member@example.test",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const spyOnToast = () => spyOn(stellaToast, "add").mockReturnValue("notice");
let toast: ReturnType<typeof spyOnToast>;
beforeEach(() => {
  toast = spyOnToast();
  assignUserStorage(user.id);
});
afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  releaseUserStorage();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const Export = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>{OPEN}</Button>
      <ExportReportControl
        onOpenChange={setOpen}
        open={open}
        view={{ id: VIEW }}
        workspaceId={WORKSPACE}
      />
    </>
  );
};

/** Opens the export; the first copy request gets `firstAnswer`, later ones succeed. */
const openExport = async (firstAnswer: () => Response | Promise<Response>) => {
  const copies: { key: string | null; body: unknown }[] = [];
  let lists = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname.endsWith("/reports")) {
        return Response.json({ items: [], nextCursor: null });
      }
      if (!request.url.endsWith("/clone-builtin")) {
        if (new URL(request.url).pathname.endsWith("/reports/templates")) {
          lists += 1;
        }
        return Response.json({
          builtins: [
            { key: "due-diligence", name: "Due Diligence", cloneable: true },
          ],
          stored: [],
        });
      }
      copies.push({
        key: request.headers.get("Idempotency-Key"),
        body: await request.json(),
      });
      return copies.length === 1
        ? await firstAnswer()
        : Response.json({ templateId: TEMPLATE });
    },
    { preconnect: originalFetch.preconnect },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const shell = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const page = router.createRoute({
    getParentRoute: () => shell,
    path: "/",
    component: Export,
  });
  const templates = router.createRoute({
    getParentRoute: () => shell,
    path: "/knowledge/templates",
    component: () => null,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([shell.addChildren([page, templates])]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const press = async (name: string) =>
    fireEvent.click(await screen.findByRole("button", { name }));
  const customize = async () =>
    await screen.findByRole("button", { name: messages.common.customize });
  await press(OPEN);
  await customize();
  return {
    copies,
    lists: () => lists,
    signInAs: (session: typeof MEMBER_SESSION) => {
      client.setQueryData(sessionOptions.queryKey, session);
    },
    copy: async () => fireEvent.click(await customize()),
    copyIsOffered: async () =>
      await waitFor(async () =>
        expect(isDisabledControl(await customize())).toBe(false),
      ),
    reopen: async () => {
      await press(messages.common.cancel);
      await waitFor(() =>
        expect(
          screen.queryAllByRole("button", { name: messages.common.customize })
            .length,
        ).toBe(0),
      );
      await press(OPEN);
    },
    path: () => appRouter.state.location.pathname,
  };
};

test("a copy whose answer was lost is repeated with its key from the reopened dialog", async () => {
  const report = await openExport(() => {
    throw new TypeError("The answer was lost");
  });
  await report.copy();
  await waitFor(() => expect(toast).toHaveBeenCalled());
  await report.reopen();
  await report.copy();
  await waitFor(() => expect(report.path()).toBe("/knowledge/templates"));
  expect(report.copies).toHaveLength(2);
  expect(report.copies.at(0)?.key).toBeTruthy();
  expect(report.copies.at(0)?.body).toEqual({ key: "due-diligence" });
  expect(report.copies.at(1)).toEqual(report.copies.at(0));
});

test("a copy still being made is not requested again from the reopened dialog", async () => {
  const answer = Promise.withResolvers<Response>();
  const report = await openExport(async () => await answer.promise);
  await report.copy();
  await waitFor(() => expect(report.copies).toHaveLength(1));
  await report.reopen();
  await report.copy();
  expect(report.copies).toHaveLength(1);

  await act(async () => answer.reject(new TypeError("The answer was lost")));
  await report.copyIsOffered();
  await report.copy();
  await waitFor(() => expect(report.path()).toBe("/knowledge/templates"));
  expect(report.copies).toHaveLength(2);
  expect(report.copies.at(1)).toEqual(report.copies.at(0));
});

test("a copy that finishes after its dialog was closed leaves the reopened one open", async () => {
  const answer = Promise.withResolvers<Response>();
  const report = await openExport(async () => await answer.promise);
  await report.copy();
  await waitFor(() => expect(report.copies).toHaveLength(1));
  await report.reopen();
  const listsBefore = report.lists();

  await act(async () =>
    answer.resolve(Response.json({ templateId: TEMPLATE })),
  );
  await waitFor(() => expect(toast).toHaveBeenCalled());
  await waitFor(() => expect(report.lists()).toBeGreaterThan(listsBefore));
  await report.copyIsOffered();
  expect(report.path()).toBe("/");
});

const ANOTHER_MEMBER = {
  session: { ...MEMBER_SESSION.session, userId: "another-member" },
  user: { ...MEMBER_SESSION.user, id: "another-member" },
};
const ANOTHER_ORGANIZATION = {
  ...MEMBER_SESSION,
  session: {
    ...MEMBER_SESSION.session,
    activeOrganizationId: "another-organization",
  },
};

test.each([
  { change: "account", outcome: "answered", session: ANOTHER_MEMBER },
  { change: "account", outcome: "lost", session: ANOTHER_MEMBER },
  {
    change: "organization",
    outcome: "answered",
    session: ANOTHER_ORGANIZATION,
  },
  { change: "organization", outcome: "lost", session: ANOTHER_ORGANIZATION },
])(
  "a copy $outcome after the $change changed neither tells nor opens anything",
  async ({ outcome, session }) => {
    const answer = Promise.withResolvers<Response>();
    const report = await openExport(async () => await answer.promise);
    await report.copy();
    await waitFor(() => expect(report.copies).toHaveLength(1));

    assignUserStorage(session.user.id);
    report.signInAs(session);
    await act(async () => {
      if (outcome === "lost") {
        answer.reject(new TypeError("The answer was lost"));
      } else {
        answer.resolve(Response.json({ templateId: TEMPLATE }));
      }
    });
    await report.copyIsOffered();
    expect(toast).not.toHaveBeenCalled();
    expect(report.path()).toBe("/");
  },
);

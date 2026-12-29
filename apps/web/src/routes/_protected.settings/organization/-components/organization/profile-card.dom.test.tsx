import { Suspense } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/general",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { default: messages } = await import("@/i18n/langs/en.json");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationOptions } = await import("@/lib/organization/queries");
const { OrganizationProfileCard } = await import("./profile-card");

const ORGANIZATION_ID = MEMBER_SESSION.session.activeOrganizationId;
const SAVED_NAME = "Hartwell Reyes LLP";
const NEW_NAME = "Hartwell Reyes Lindqvist LLP";
const READ = "read";
const WRITE = { organizationId: ORGANIZATION_ID, data: { name: NEW_NAME } };

const user = {
  activeOrganizationId: ORGANIZATION_ID,
  email: MEMBER_SESSION.user.email,
  id: MEMBER_SESSION.user.id,
  image: null,
  name: MEMBER_SESSION.user.name,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type WriteReply =
  | { type: "lost"; failure: Error }
  | { type: "refused"; status: number }
  | { type: "held"; until: Promise<undefined> };

/** The organization the server holds: a lost reply follows a committed
 *  rename, a refusal leaves the saved name. */
const serveOrganization = (reply: WriteReply) => {
  const organization = {
    id: ORGANIZATION_ID,
    name: SAVED_NAME,
    slug: "hartwell-reyes",
    logo: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    members: [],
    invitations: [],
  };
  const requests: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (
        request.method === "GET" &&
        path === "/api/auth/organization/get-full-organization"
      ) {
        requests.push(READ);
        return Response.json(organization);
      }
      if (
        request.method === "POST" &&
        path === "/api/auth/organization/update"
      ) {
        const body: unknown = await request.json();
        requests.push(body);
        if (reply.type === "refused") {
          return Response.json(
            {
              code: "YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_ORGANIZATION",
              message: "Not allowed",
            },
            { status: reply.status },
          );
        }
        organization.name = v.parse(
          v.object({ data: v.object({ name: v.string() }) }),
          body,
        ).data.name;
        if (reply.type === "held") {
          await reply.until;
          return Response.json(organization);
        }
        throw reply.failure;
      }
      return Response.json(null, { status: 404 });
    },
    { preconnect: () => undefined },
  );
  return requests;
};

const nameField = async () =>
  await screen.findByRole<HTMLInputElement>("textbox");

const renameThroughCard = async (
  reply: WriteReply,
  verify: (context: {
    requests: readonly unknown[];
    reportedErrors: readonly unknown[];
    reader: () => { name: string | undefined; isStale: boolean | undefined };
    reopen: () => Promise<HTMLInputElement>;
  }) => Promise<void>,
) => {
  const requests = serveOrganization(reply);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  // Organization reads refresh only for the signed-in owner.
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(roleOptions.queryKey, "owner");
  const reportedErrors: unknown[] = [];
  const analytics = {
    ...noopAnalytics,
    captureError: (error: unknown) => {
      reportedErrors.push(error);
    },
  };
  const mount = () =>
    render(
      <AnalyticsContext value={analytics}>
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <TooltipProvider>
                <Suspense fallback={null}>
                  <OrganizationProfileCard />
                </Suspense>
              </TooltipProvider>
            </AuthenticatedUserProvider>
          </IntlProvider>
        </QueryClientProvider>
      </AnalyticsContext>,
    );
  const toast = spyOn(stellaToast, "add");
  try {
    const view = mount();
    const field = await nameField();
    expect(field.value).toBe(SAVED_NAME);
    expect(requests).toEqual([READ]);
    const saveButton = () =>
      screen.queryByRole("button", { name: messages.common.saveChanges });
    // A name that is not changed offers nothing to save, and cancelling a
    // change brings the saved name back.
    expect(saveButton()).toBeNull();
    fireEvent.change(field, { target: { value: NEW_NAME } });
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.cancel }),
    );
    await waitFor(() => expect(field.value).toBe(SAVED_NAME));
    expect(saveButton()).toBeNull();

    fireEvent.change(field, { target: { value: NEW_NAME } });
    const save = screen.getByRole("button", {
      name: messages.common.saveChanges,
    });
    await waitFor(() =>
      expect(save.matches(":disabled, [aria-disabled=true]")).toBe(false),
    );
    await act(async () => {
      fireEvent.click(save);
    });
    await waitFor(() => expect(reportedErrors).toHaveLength(1));
    await waitFor(() => expect(client.isMutating()).toBe(0));

    // Neither outcome reports success or drops the typed name.
    expect(toast.mock.calls.map(([{ type }]) => type)).toEqual(["error"]);
    expect(field.value).toBe(NEW_NAME);

    const { queryKey } = organizationOptions(ORGANIZATION_ID);
    await verify({
      requests,
      reportedErrors,
      reader: () => ({
        name: client.getQueryData(queryKey)?.name,
        isStale: client.getQueryState(queryKey)?.isInvalidated,
      }),
      reopen: async () => {
        view.unmount();
        mount();
        return await nameField();
      },
    });
  } finally {
    toast.mockRestore();
    cleanup();
    client.clear();
  }
};

test.each([
  { reply: "dropped", failure: () => new TypeError("Failed to fetch") },
  {
    reply: "timed out",
    failure: () => new DOMException("Fetch timed out", "TimeoutError"),
  },
])(
  "a committed rename is read back once when its reply is $reply",
  async ({ failure: createFailure }) => {
    const failure = createFailure();
    await renameThroughCard(
      { type: "lost", failure },
      async ({ requests, reportedErrors, reader, reopen }) => {
        await waitFor(() =>
          expect(reader()).toEqual({ name: NEW_NAME, isStale: false }),
        );
        expect(requests).toEqual([READ, WRITE, READ]);
        expect(reportedErrors.at(0)).toBe(failure);
        expect((await reopen()).value).toBe(NEW_NAME);
      },
    );
  },
);

test("a refused rename keeps the saved organization without reading it again", async () => {
  await renameThroughCard(
    { type: "refused", status: 403 },
    async ({ requests, reportedErrors, reader, reopen }) => {
      expect(reader()).toEqual({ name: SAVED_NAME, isStale: false });
      expect(requests).toEqual([READ, WRITE]);
      expect(reportedErrors.at(0)).toMatchObject({ status: 403 });
      expect((await reopen()).value).toBe(SAVED_NAME);
    },
  );
});

test("nothing can be typed over a name until its save has settled", async () => {
  const held = Promise.withResolvers<undefined>();
  serveOrganization({ type: "held", until: held.promise });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(roleOptions.queryKey, "owner");
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <TooltipProvider>
            <Suspense fallback={null}>
              <OrganizationProfileCard />
            </Suspense>
          </TooltipProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const field = await nameField();
  const locked = () => field.closest("fieldset")?.disabled ?? false;
  fireEvent.change(field, { target: { value: NEW_NAME } });
  expect(locked()).toBe(false);
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(client.isMutating()).toBe(1));
  expect(locked()).toBe(true);
  held.resolve(undefined);
  await waitFor(() => expect(locked()).toBe(false));
  expect(field.value).toBe(NEW_NAME);
  client.clear();
});

test.each([
  { answer: "accepted", status: 200 },
  { answer: "refused", status: 403 },
])(
  "the logo is removed only once the person confirms: $answer",
  async ({ status }) => {
    const logo = "data:image/png;base64,iVBORw0KGgo=";
    const organization = {
      id: ORGANIZATION_ID,
      name: SAVED_NAME,
      slug: "hartwell-reyes",
      logo: v.parse(v.nullable(v.string()), logo),
      createdAt: "2026-01-01T00:00:00.000Z",
      members: [],
      invitations: [],
    };
    const writes: unknown[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method === "GET") {
          return Response.json(organization);
        }
        writes.push(await request.json());
        if (status !== 200) {
          return Response.json({ message: "Not allowed" }, { status });
        }
        organization.logo = null;
        return Response.json(organization);
      },
      { preconnect: () => undefined },
    );
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    client.setQueryData(roleOptions.queryKey, "owner");
    const toast = spyOn(stellaToast, "add");
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <TooltipProvider>
              <Suspense fallback={null}>
                <OrganizationProfileCard />
              </Suspense>
            </TooltipProvider>
          </AuthenticatedUserProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    const name = messages.billing.sellerProfiles.removeLogo;
    const { queryKey } = organizationOptions(ORGANIZATION_ID);
    const savedLogo = () => client.getQueryData(queryKey)?.logo;
    const ask = async () => {
      await pressWhenEnabled(() => screen.getByRole("button", { name }));
      return within(
        await screen.findByRole("alertdialog", {
          name: messages.settings.organization.removeLogoTitle,
        }),
      );
    };
    try {
      await nameField();
      const first = await ask();
      expect(writes).toEqual([]);
      fireEvent.click(
        first.getByRole("button", { name: messages.common.cancel }),
      );
      await waitFor(() =>
        expect(screen.queryByRole("alertdialog") === null).toBe(true),
      );
      expect(writes).toEqual([]);
      expect(savedLogo()).toBe(logo);

      const second = await ask();
      fireEvent.click(second.getByRole("button", { name }));
      if (status === 200) {
        await waitFor(() => expect(savedLogo()).toBeNull());
        await waitFor(() =>
          expect(screen.queryByRole("button", { name }) === null).toBe(true),
        );
      } else {
        // The question stays open with the reason, said once.
        expect((await second.findByRole("alert")).textContent).not.toBe("");
        expect(savedLogo()).toBe(logo);
        expect(toast).not.toHaveBeenCalled();
      }
      expect(writes).toEqual([
        { organizationId: ORGANIZATION_ID, data: { logo: null } },
      ]);
    } finally {
      toast.mockRestore();
      cleanup();
      client.clear();
    }
  },
);

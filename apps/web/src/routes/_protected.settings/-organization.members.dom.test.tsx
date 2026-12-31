import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/members",
});
const { act, render, cleanup, screen, within, fireEvent, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { organizationAiClientAccessOptions } =
  await import("@/lib/organization/ai-client-access");
const { roleOptions } = await import("@/lib/auth-queries");
const { organizationOptions, organizationGroupsOptions } =
  await import("@/lib/organization/queries");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { loadOrganizationMembers } =
  await import("./-organization.members.loader");
const { MembersPage } = await import("./-organization.members.page");

afterAll(async () => {
  await unregisterDomEnvironment();
});

const withDirectory = async (
  actor: (typeof ORGANIZATION_ROLE_NAMES)[number],
  exercise: (
    requests: readonly unknown[],
    history: ReturnType<typeof router.createMemoryHistory>,
  ) => Promise<void>,
  reply: "refused" | "lost" | "interrupted" = "refused",
  mode: "all_members" | "allowed_members" = "all_members",
) => {
  const user = {
    activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
    id: "00000000-0000-7000-8000-00000000fffe",
    email: "reader@example.test",
    image: null,
    name: "Directory Reader",
    preferredName: null,
    timezoneId: "UTC",
    wordEditShortcut: null,
  };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const viewer = {
    organizationId: user.activeOrganizationId,
    userId: user.id,
  };
  client.setQueryData(roleOptions.queryKey, actor);
  client.setQueryData([...organizationAiClientAccessOptions(viewer).queryKey], {
    mode,
    membersToDisconnect: 0,
    allowedMemberIds: ["membership-member"],
  });
  client.setQueryData([...workspacesNavigationOptions(viewer).queryKey], {
    features: { timeBilling: false },
  });
  const directory = {
    members: [
      {
        id: "reader",
        userId: user.id,
        user,
        role: actor,
        billingAccess: false,
        createdAt: new Date("2026-01-01"),
      },
      ...ORGANIZATION_ROLE_NAMES.map((role) => ({
        id: `membership-${role}`,
        userId: role,
        user: {
          ...user,
          id: role,
          email: `${role}@example.test`,
          name: `Directory ${role}`,
        },
        role,
        billingAccess: false,
        createdAt: new Date("2026-01-01"),
      })),
    ],
    invitations: [],
  };
  client.setQueryData(
    [...organizationOptions(viewer.organizationId).queryKey],
    structuredClone(directory),
  );
  const originalFetch = globalThis.fetch;
  const toast = spyOn(stellaToast, "add");
  const requests: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (
        request.method === "GET" &&
        path === "/api/auth/organization/get-full-organization"
      ) {
        requests.push("read");
        return Response.json(directory);
      }
      if (
        request.method === "POST" &&
        path === "/api/auth/organization/remove-member"
      ) {
        const body: unknown = await request.json();
        requests.push(body);
        if (reply === "refused" && requests.length === 1) {
          return Response.json(
            { code: "MEMBER_NOT_FOUND", message: "Member unavailable" },
            { status: 400 },
          );
        }
        const { memberIdOrEmail } = v.parse(
          v.object({ memberIdOrEmail: v.string() }),
          body,
        );
        directory.members = directory.members.filter(
          ({ id }) => id !== memberIdOrEmail,
        );
        if (reply === "lost") {
          throw new DOMException("Reply interrupted", "TimeoutError");
        }
        return Response.json({ member: null });
      }
      if (
        request.method === "POST" &&
        path === "/api/auth/organization/update-member-role"
      ) {
        const body: unknown = await request.json();
        requests.push(body);
        const { memberId, role } = v.parse(
          v.object({
            memberId: v.string(),
            role: v.picklist(ORGANIZATION_ROLE_NAMES),
          }),
          body,
        );
        if (reply === "interrupted" && requests.length === 1) {
          throw new TypeError("Failed to fetch");
        }
        const target = directory.members.find(({ id }) => id === memberId);
        if (!target) {
          return Response.json(null, { status: 404 });
        }
        target.role = role;
        if (reply === "lost") {
          throw new TypeError("Failed to fetch");
        }
        return Response.json(target);
      }
      return Response.json(null, { status: 404 });
    },
    { preconnect: () => undefined },
  );

  const groups = Promise.withResolvers<{ groups: [] }>();
  const options = organizationGroupsOptions(viewer);
  const request = client.query({
    ...options,
    queryFn: async () => await groups.promise,
  });
  try {
    const root = router.createRootRoute({ component: router.Outlet });
    const layout = router.createRoute({
      getParentRoute: () => root,
      id: "_protected",
      beforeLoad: () => ({ user }),
      component: router.Outlet,
    });
    const organization = router.createRoute({
      getParentRoute: () => layout,
      path: "/settings/organization",
      component: router.Outlet,
    });
    const members = router.createRoute({
      getParentRoute: () => organization,
      path: "members",
      loader: async () => await loadOrganizationMembers(client, user),
      component: MembersPage,
    });
    const app = router.createRouter({
      routeTree: root.addChildren([
        layout.addChildren([organization.addChildren([members])]),
      ]),
      history: router.createMemoryHistory({
        initialEntries: ["/settings/organization/members"],
      }),
      isServer: false,
    });
    await app.load();
    render(
      <AnalyticsContext value={noopAnalytics}>
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <AuthenticatedUserProvider user={user}>
                <TooltipProvider>
                  <router.RouterProvider router={app} />
                </TooltipProvider>
              </AuthenticatedUserProvider>
            </FormattingProvider>
          </IntlProvider>
        </QueryClientProvider>
      </AnalyticsContext>,
    );
    await screen.findByText(user.name);
    await exercise(requests, app.history);
    if (requests.length) {
      expect(client.getQueryState(options.queryKey)?.isInvalidated).toBe(true);
      expect(
        toast.mock.calls.filter(
          ([notification]) => notification.type === "error",
        ),
      ).toEqual([]);
    }
    expect(client.getQueryState(options.queryKey)?.fetchStatus).toBe(
      "fetching",
    );
  } finally {
    toast.mockRestore();
    globalThis.fetch = originalFetch;
    cleanup();
    groups.resolve({ groups: [] });
    await request;
    client.clear();
  }
};

test.each(ORGANIZATION_ROLE_NAMES)(
  "the member directory shows only permitted actions for %s while the group request is pending",
  async (actor) =>
    await withDirectory(actor, async () => {
      for (const [name, canManage] of [
        ["Directory Reader", false],
        ...ORGANIZATION_ROLE_NAMES.map(
          (role) =>
            [
              `Directory ${role}`,
              actor === "owner" || (actor === "admin" && role !== "owner"),
            ] as const,
        ),
      ] as const) {
        const row = (await screen.findByText(name)).closest("li");
        if (!row) {
          throw new TypeError("Directory member must render in a list item");
        }
        fireEvent.click(screen.getByText(name));
        const actions = within(row).queryByRole("button", {
          name: messages.organization.members.moreActions,
        });
        expect(actions !== null).toBe(canManage);
        const switches = within(row).queryAllByRole("switch", {
          name: `${messages.settings.organization.aiClientsKeepAccess} ${name}`,
        });
        expect(switches).toHaveLength(
          (actor === "owner" || actor === "admin") &&
            [
              "Directory member",
              "Directory intern",
              "Directory external",
            ].includes(name)
            ? 1
            : 0,
        );
      }
    }),
);

const selectedMemberRow = () => {
  const memberRow = screen.getByText("Directory member").closest("li");
  if (!memberRow) {
    throw new TypeError("Expected a member row");
  }

  return memberRow;
};

test("narrow member rows show access for eligible members only", async () => {
  const matchMedia = window.matchMedia.bind(window);
  window.matchMedia = () => matchMedia("(max-width: 1px)");
  try {
    await withDirectory("owner", async () => {
      expect(
        screen.queryByRole("switch", { name: /Keep AI access/u }),
      ).toBeNull();
      for (const [role, state] of [
        ["member", "true"],
        ["intern", "false"],
        ["admin", null],
      ] as const) {
        const row = screen.getByText(`Directory ${role}`).closest("li");
        if (!row) {
          throw new TypeError("Expected a member row");
        }
        fireEvent.click(screen.getByText(`Directory ${role}`));
        const item = within(row).queryByRole("switch", {
          name: /Keep AI access/u,
        });
        expect(item?.getAttribute("aria-checked") ?? null).toBe(state);
        expect(
          within(row).getByText(
            messages.settings.organization.aiClientsKeepAccess,
          ),
        ).toBeTruthy();
      }
    });
  } finally {
    window.matchMedia = matchMedia;
  }
});

const openRemoval = async () => {
  const trigger = screen.getByText("Directory member").closest("button");
  if (trigger?.getAttribute("aria-expanded") === "false") {
    fireEvent.click(trigger);
  }
  fireEvent.click(
    within(selectedMemberRow()).getByRole("button", {
      name: messages.organization.members.moreActions,
    }),
  );
  const item = await screen.findByRole("menuitem", {
    name: messages.common.removeMember,
  });
  await act(async () => {
    fireEvent.click(item);
  });
  return await screen.findByRole("alertdialog");
};

test("returning to a filtered-out member leaves removal closed", async () => {
  await withDirectory("owner", async (requests, history) => {
    await openRemoval();
    await act(async () => {
      history.push("/settings/organization/members?q=intern");
    });
    await waitFor(() =>
      expect(screen.queryByText("Directory member") === null).toBe(true),
    );
    expect(screen.getByText("Directory intern")).toBeTruthy();
    await act(async () => {
      history.back();
    });
    await screen.findAllByText("Directory member");
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    expect(requests).toEqual([]);
  });
});

test.each([{ reply: "refused" }, { reply: "lost" }] as const)(
  "only typed confirmation removes the selected member and preserves other rows (%j)",
  async ({ reply }) => {
    await withDirectory(
      "owner",
      async (requests) => {
        const memberRow = selectedMemberRow();
        const dialog = within(await openRemoval());
        expect(requests).toEqual([]);
        const submit = dialog.getByRole("button", {
          name: messages.common.removeMember,
        });
        // Two members can have the same name; the address tells them apart.
        expect(dialog.queryAllByText("member@example.test").length).toBe(1);
        fireEvent.change(dialog.getByRole("textbox"), {
          target: { value: "Directory intern" },
        });
        expect(submit.matches(":disabled, [aria-disabled=true]")).toBe(true);
        await act(async () => {
          fireEvent.click(
            dialog.getByRole("button", { name: messages.common.cancel }),
          );
        });
        await waitFor(() =>
          expect(screen.queryByRole("alertdialog") === null).toBe(true),
        );
        expect(requests).toEqual([]);
        const retry = within(await openRemoval());
        fireEvent.change(retry.getByRole("textbox"), {
          target: { value: "Directory member" },
        });
        const confirm = retry.getByRole("button", {
          name: messages.common.removeMember,
        });
        const target = { memberIdOrEmail: "membership-member" };
        await act(async () => {
          fireEvent.click(confirm);
        });
        if (reply === "refused") {
          expect(requests).toEqual([target]);
          expect(screen.getByRole("alertdialog").contains(confirm)).toBe(true);
          expect(memberRow.isConnected).toBe(true);
          expect(await retry.findByRole("alert")).toBeTruthy();
          await act(async () => {
            fireEvent.click(confirm);
          });
        }
        await waitFor(() =>
          expect(screen.queryByText("Directory member") === null).toBe(true),
        );
        expect(requests).toEqual(
          reply === "refused" ? [target, target, "read"] : [target, "read"],
        );
        expect(screen.getByText("Directory intern")).toBeTruthy();
        expect(screen.getByText("Directory Reader")).toBeTruthy();
      },
      reply,
    );
  },
);

test.each([{ reply: "lost" }, { reply: "interrupted" }] as const)(
  "the directory reads back the confirmed role (%j)",
  async ({ reply }) => {
    await withDirectory(
      "owner",
      async (requests) => {
        const row = screen.getByText("Directory member").closest("li");
        if (!row) {
          throw new TypeError("Expected a member row");
        }
        fireEvent.click(screen.getByText("Directory member"));
        const picker = () =>
          within(row).getByRole("combobox", { hidden: true });
        await act(async () => {
          fireEvent.mouseDown(picker(), { button: 0 });
        });
        const target = messages.organization.roles.admin;
        const option = (await screen.findAllByRole("option")).find((item) =>
          within(item).queryByText(target),
        );
        if (!option) {
          throw new TypeError("Expected an admin option");
        }
        await act(async () => {
          fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
          fireEvent.click(option);
        });
        const dialog = within(await screen.findByRole("alertdialog"));
        expect(dialog.queryAllByRole("textbox").length).toBe(0);
        const confirm = dialog.getByRole("button", {
          name: messages.organization.members.changeRole,
        });
        const write = { memberId: "membership-member", role: "admin" };
        await act(async () => {
          fireEvent.click(confirm);
        });
        await waitFor(() => expect(requests).toEqual([write, "read"]));
        if (reply === "interrupted") {
          expect(picker().textContent).toContain(
            messages.organization.roles.member,
          );
          expect(confirm.isConnected).toBe(true);
          expect(await dialog.findByRole("alert")).toBeTruthy();
          await act(async () => {
            fireEvent.click(confirm);
          });
        }
        await waitFor(() => expect(picker().textContent).toContain(target));
        await waitFor(() =>
          expect(screen.queryByRole("alertdialog") === null).toBe(true),
        );
        expect(requests).toEqual(
          reply === "lost" ? [write, "read"] : [write, "read", write, "read"],
        );
        expect(screen.getByText("Directory intern")).toBeTruthy();
      },
      reply,
    );
  },
);

test("restricted access describes disconnection only on the allowed person's switch", async () => {
  await withDirectory(
    "owner",
    async () => {
      for (const role of ["member", "intern"]) {
        const name = `Directory ${role}`;
        fireEvent.click(screen.getByText(name));
        const toggle = screen.getByRole("switch", {
          name: `${messages.settings.organization.aiClientsCanConnect} ${name}`,
        });
        expect(toggle.getAttribute("aria-checked")).toBe(
          String(role === "member"),
        );
        const description = toggle.getAttribute("aria-describedby");
        if (role === "member") {
          expect(description).toBe(
            screen.getByText(
              messages.settings.organization.aiClientsDisconnectNotice,
            ).id,
          );
        } else {
          expect(description).toBeNull();
        }
      }
    },
    "refused",
    "allowed_members",
  );
});

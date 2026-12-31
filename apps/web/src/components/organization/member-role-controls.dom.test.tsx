import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import * as v from "valibot";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { assignableRoles } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import type { Role } from "@/lib/auth-client";
import { defaultInviteRole } from "@/lib/organization/role-assignment.logic";
import type { MemberInvitation } from "@/routes/_protected.settings/organization/-components/members-invitations";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/members",
});

const words = messages.organization.invitations;
const originalFetch = globalThis.fetch;
const inviteCases = [{ reply: "received" }, { reply: "lost" }] as const;
const invitations: MemberInvitation[] = [];
let inviteReply:
  (typeof inviteCases)[number]["reply"] | "interrupted" | undefined;
const NOW = new Date("2026-03-10T12:00:00Z");

const requests: { path: string; body: unknown }[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/api/auth/get-session") {
      return Response.json(null);
    }
    if (
      request.method === "GET" &&
      path === "/api/auth/organization/get-full-organization"
    ) {
      return Response.json({ id: "organization", members: [], invitations });
    }
    const body: unknown = await request.json();
    requests.push({ path, body });
    if (path === "/api/auth/organization/cancel-invitation") {
      const { invitationId } = v.parse(
        v.object({ invitationId: v.string() }),
        body,
      );
      const selected = invitations.find((item) => item.id === invitationId);
      if (!selected) {
        return Response.json({ code: "NOT_FOUND" }, { status: 404 });
      }
      selected.status = "canceled";
      throw new DOMException(
        "Connection lost after cancellation",
        "TimeoutError",
      );
    }
    if (inviteReply && path === "/api/auth/organization/invite-member") {
      const invite = v.parse(
        v.object({
          email: v.pipe(v.string(), v.email()),
          role: v.picklist(ORGANIZATION_ROLE_NAMES),
        }),
        body,
      );
      if (inviteReply === "interrupted") {
        throw new TypeError("Failed to fetch");
      }
      const pending = {
        ...invite,
        id: "new-invite",
        status: "pending",
        createdAt: NOW,
        expiresAt: "2026-03-12T12:00:00Z",
      } satisfies MemberInvitation;
      invitations.push(pending);
      if (inviteReply === "lost") {
        throw new TypeError("Failed to fetch");
      }
      return Response.json(pending);
    }
    return Response.json({
      id: "membership-change",
      ...v.parse(v.record(v.string(), v.unknown()), body),
    });
  },
  { preconnect: () => undefined },
);

const { act, useState } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { MembersInvitations } =
  await import("@/routes/_protected.settings/organization/-components/members-invitations");
const { useCancelInvitation } = await import("@/lib/organization/mutations");
const { organizationOptions } = await import("@/lib/organization/queries");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { IntlProvider } = await import("use-intl");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { InviteMemberDialog } = await import("./invite-member-dialog");
const { RoleCell } =
  await import("@/routes/_protected.settings/organization/-components/organization/member-role-cell");

const USER = {
  activeOrganizationId: "organization",
  email: "owner@example.com",
  id: "user_owner",
  image: null,
  name: "Owner",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  await act(async () => stellaToast.dismiss());
  mock.restore();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  requests.length = 0;
  invitations.length = 0;
  inviteReply = undefined;
});
afterAll(async () => {
  await act(async () => {
    cleanup();
  });
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mount = (actorRole: Role, children: ReactElement) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(sessionOptions.queryKey, {
    session: {
      ...MEMBER_SESSION.session,
      activeOrganizationId: USER.activeOrganizationId,
      userId: USER.id,
    },
    user: { ...MEMBER_SESSION.user, id: USER.id },
  });
  client.setQueryData(roleOptions.queryKey, actorRole);
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={USER}>
          {children}
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const openPicker = async () => {
  await act(async () => {
    fireEvent.mouseDown(screen.getByRole("combobox"), { button: 0 });
  });
  return await screen.findAllByRole("option");
};

const optionValues = (options: HTMLElement[]) =>
  options.map((option) => {
    expect(option.getAttribute("aria-disabled")).not.toBe("true");
    expect(Object.hasOwn(option.dataset, "disabled")).toBe(false);
    const role = ORGANIZATION_ROLE_NAMES.find(
      (value) =>
        within(option).queryByText(messages.organization.roles[value], {
          exact: true,
        }) !== null,
    );
    expect(role).toBeDefined();
    return role;
  });

const chooseRole = async (options: HTMLElement[], role: Role) => {
  const index = optionValues(options).indexOf(role);
  const option = index === -1 ? undefined : options.at(index);
  if (option === undefined) {
    panic("Expected role option is unavailable");
  }
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
    fireEvent.click(option);
  });
};

const openInvite = async () => {
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.invite }),
    );
  });
  await screen.findByRole("dialog");
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "member@example.com" },
  });
};

const sendInvitation = async (attempt = 1) => {
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", {
        name: "Send invitation",
      }),
    );
  });
  await waitFor(() => expect(requests).toHaveLength(attempt));
  expect(requests.at(-1)?.path).toBe("/api/auth/organization/invite-member");
};
const submitInvitation = async () => {
  await sendInvitation();
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
};

const PendingInvitations = () => {
  const { data } = useQuery(organizationOptions("organization"));
  const cancel = useCancelInvitation();
  if (!data) {
    return null;
  }
  return (
    <MembersInvitations
      manageableRoles={assignableRoles("owner")}
      invitations={data.invitations}
      now={NOW}
      onResend={() => {}}
      onCancel={(id) => cancel.mutate(id)}
      resendPending={false}
      cancelPending={cancel.isPending}
    />
  );
};

const mountInvitations = async () => {
  invitations.push({
    id: "old-invite",
    email: "another@example.com",
    role: "member",
    status: "pending",
    createdAt: NOW,
    expiresAt: "2026-03-12T12:00:00Z",
  });
  mount(
    "owner",
    <FormattingProvider locale="en" timeZone="UTC">
      <TooltipProvider>
        <InviteMemberDialog />
        <PendingInvitations />
      </TooltipProvider>
    </FormattingProvider>,
  );
  await screen.findByText("another@example.com");
};

test("a cancelled invitation disappears from pending after a timeout", async () => {
  await mountInvitations();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: messages.organization.invitations.cancelInvitation,
    }),
  );
  const confirmation = await screen.findByRole("alertdialog");
  expect(confirmation.textContent).toContain("another@example.com");
  fireEvent.click(
    within(confirmation).getByRole("button", {
      name: messages.organization.invitations.cancelInvitation,
    }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("region", {
        name: messages.settings.organization.pendingInvitations,
      }) === null,
    ).toBe(true),
  );
  const history = await screen.findByRole("region", {
    name: messages.settings.organization.pastInvitations,
  });
  fireEvent.click(within(history).getByRole("button"));
  expect(within(history).getByText("another@example.com")).toBeTruthy();
  expect(requests).toEqual([
    {
      path: "/api/auth/organization/cancel-invitation",
      body: { invitationId: "old-invite" },
    },
  ]);
});

test("an interrupted invite says so and keeps the role for an explicit retry", async () => {
  inviteReply = "interrupted";
  await mountInvitations();
  await openInvite();
  await chooseRole(await openPicker(), "admin");
  await sendInvitation();
  await screen.findByText(words.unconfirmedReason);
  const retry = await screen.findByRole("button", { name: "Retry 1 address" });
  expect(screen.getByText("another@example.com")).toBeTruthy();
  inviteReply = "received";
  await act(async () => {
    fireEvent.click(retry);
  });
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests.at(1)?.body).toEqual(requests.at(0)?.body);
  expect(requests.at(1)?.body).toMatchObject({
    email: "member@example.com",
    role: "admin",
  });
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  await screen.findByText("member@example.com");
});

test.each(inviteCases)(
  "pending invitations show the chosen recipient and role (%j)",
  async ({ reply }) => {
    inviteReply = reply;
    await mountInvitations();
    await openInvite();
    await chooseRole(await openPicker(), "admin");
    await sendInvitation();
    // The dialog names the address as well while an answer is missing.
    const row = await waitFor(
      () =>
        screen
          .getAllByText("member@example.com")
          .map((name) => name.closest("tr"))
          .find((found) => found !== null) ??
        panic("Expected pending invitation row"),
    );
    expect(
      within(row).getByText(messages.organization.roles.admin),
    ).toBeTruthy();
    expect(screen.getByText("another@example.com")).toBeTruthy();
    expect(requests).toHaveLength(1);
    await waitFor(() =>
      expect(screen.queryByRole("dialog") === null).toBe(reply === "received"),
    );
  },
);

describe("mounted membership role controls", () => {
  for (const actorRole of ORGANIZATION_ROLE_NAMES) {
    test(`${actorRole} sees the roles it may assign as invitation options`, async () => {
      const expected = [...assignableRoles(actorRole)];
      const view = mount(actorRole, <InviteMemberDialog />);
      if (expected.length === 0) {
        expect(view.queryByRole("button")).toBeNull();
        expect(view.queryByRole("combobox")).toBeNull();
        return;
      }
      await openInvite();
      expect(optionValues(await openPicker())).toEqual(expected);
    });

    if (assignableRoles(actorRole).length > 0) {
      test(`${actorRole} submits a default taken from its assignment policy`, async () => {
        mount(actorRole, <InviteMemberDialog />);
        await openInvite();
        await submitInvitation();
        expect(requests.at(0)?.body).toMatchObject({
          email: "member@example.com",
          role: defaultInviteRole(assignableRoles(actorRole)),
        });
      });
    }

    for (const targetRole of assignableRoles(actorRole)) {
      test(`${actorRole} submits the rendered ${targetRole} invitation option`, async () => {
        mount(actorRole, <InviteMemberDialog />);
        await openInvite();
        await chooseRole(await openPicker(), targetRole);
        await submitInvitation();
        expect(requests.at(0)?.body).toMatchObject({
          email: "member@example.com",
          role: targetRole,
        });
      });

      test(`${actorRole} submits the rendered ${targetRole} member-role option`, async () => {
        const memberRole =
          assignableRoles(actorRole).find((role) => role !== targetRole) ??
          panic("A role update needs a different initial role");
        mount(
          actorRole,
          <RoleCell
            currentUserRole={actorRole}
            isSelf={false}
            memberEmail="member@example.com"
            memberId="member-row"
            memberName="Eva Example"
            memberRole={memberRole}
          />,
        );
        await chooseRole(await openPicker(), targetRole);
        await screen.findByRole("alertdialog");
        for (const field of screen.queryAllByRole("textbox")) {
          fireEvent.change(field, { target: { value: "Eva Example" } });
        }
        const confirmation = screen.getByRole("button", {
          name: messages.organization.members.changeRole,
        });
        expect(isDisabledControl(confirmation)).toBe(false);
        await act(async () => {
          fireEvent.click(confirmation);
        });
        await waitFor(() => expect(requests).toHaveLength(1));
        expect(requests.at(0)?.path).toBe(
          "/api/auth/organization/update-member-role",
        );
        expect(requests.at(0)?.body).toMatchObject({
          memberId: "member-row",
          role: targetRole,
        });
        await waitFor(() =>
          expect(screen.queryByRole("alertdialog") === null).toBe(true),
        );
      });
    }

    for (const memberRole of ORGANIZATION_ROLE_NAMES) {
      test(`${actorRole} edits ${memberRole} only within its assignment policy`, async () => {
        const expected = [...assignableRoles(actorRole)];
        const view = mount(
          actorRole,
          <RoleCell
            currentUserRole={actorRole}
            isSelf={false}
            memberEmail="member@example.com"
            memberId="member-row"
            memberName="Eva Example"
            memberRole={memberRole}
          />,
        );
        if (!expected.includes(memberRole)) {
          expect(view.queryByRole("combobox")).toBeNull();
          expect(
            view.getByText(messages.organization.roles[memberRole]),
          ).toBeDefined();
          return;
        }
        expect(optionValues(await openPicker())).toEqual(expected);
      });
    }

    test(`${actorRole} leaves its own role read-only`, () => {
      const view = mount(
        actorRole,
        <RoleCell
          currentUserRole={actorRole}
          isSelf
          memberEmail="member@example.com"
          memberId="member-row"
          memberName="Eva Example"
          memberRole={actorRole}
        />,
      );
      expect(view.queryByRole("combobox")).toBeNull();
    });
  }

  test("the question stays the same when the saved role arrives under it", async () => {
    const cell = (memberRole: Role) => (
      <RoleCell
        currentUserRole="owner"
        isSelf={false}
        memberEmail="member@example.com"
        memberId="member-row"
        memberName="Eva Example"
        memberRole={memberRole}
      />
    );
    const Saved = () => {
      const [role, setRole] = useState<Role>("admin");
      return (
        <>
          {cell(role)}
          <button onClick={() => setRole("member")} type="button">
            {messages.common.save}
          </button>
        </>
      );
    };
    mount("owner", <Saved />);
    await chooseRole(await openPicker(), "member");
    const field = await screen.findByRole("textbox");
    const asked = screen.getByRole("alertdialog").textContent;
    await act(async () => {
      fireEvent.click(screen.getByText(messages.common.save));
    });
    expect(
      screen.getByRole("combobox", { hidden: true }).textContent,
    ).toContain(messages.organization.roles.member);
    expect(screen.getByRole("textbox") === field).toBe(true);
    expect(screen.getByRole("alertdialog").textContent).toBe(asked);
  });

  for (const [from, to, memberName, asks] of [
    ["member", "admin", "Eva Example", "plain"],
    ["admin", "member", "Eva Example", "name"],
    ["member", "owner", "Eva Example", "name"],
    ["owner", "admin", "Eva Example", "name"],
    // Nobody types an address: without a name the question is plain.
    ["admin", "member", "", "plain"],
    ["owner", "admin", "member@example.com", "plain"],
  ] as const) {
    test(`${from} to ${to} for “${memberName}” asks: ${asks}`, async () => {
      mount(
        "owner",
        <RoleCell
          currentUserRole="owner"
          isSelf={false}
          memberEmail="member@example.com"
          memberId="member-row"
          memberName={memberName}
          memberRole={from}
        />,
      );
      await chooseRole(await openPicker(), to);
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog.textContent).toContain("member@example.com");
      expect(
        dialog.textContent.includes(
          messages.organization.members.confirmRoleChangeEndsAi,
        ),
      ).toBe(to === "member");
      expect(within(dialog).queryAllByRole("textbox").length).toBe(
        asks === "name" ? 1 : 0,
      );
      expect(
        isDisabledControl(
          within(dialog).getByRole("button", {
            name: messages.organization.members.changeRole,
          }),
        ),
      ).toBe(asks === "name");
    });
  }
});

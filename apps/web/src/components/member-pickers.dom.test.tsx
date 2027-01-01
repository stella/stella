import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";

// Every surface that asks for a person saves the member chosen in its
// MemberCombobox. The server is a stub keyed by request path: reads answer
// with fixtures, writes are recorded so each test asserts what was sent.

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

type Write = { method: string; path: string; body: Record<string, unknown> };
const writes: Write[] = [];
const writeResponses: Promise<Response>[] = [];
const readPaths: string[] = [];
let reads: { pattern: RegExp; body: unknown }[] = [];

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "GET") {
      readPaths.push(path);
      const read = reads.find(({ pattern }) => pattern.test(path));
      if (read === undefined) {
        // An unexpected read stays pending, so it never overwrites a fixture.
        return await new Promise<Response>(() => {});
      }
      return Response.json(read.body);
    }
    const text = await request.text();
    writes.push({
      method: request.method,
      path,
      body: v.parse(
        v.record(v.string(), v.unknown()),
        text === "" ? {} : JSON.parse(text),
      ),
    });
    return await (writeResponses.shift() ?? Response.json({}));
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const query = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { Suspense, useState } = await import("react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { AddMemberDialog } =
  await import("@/components/workspaces/add-member-dialog");
const { LeadSection } = await import("@/components/workspaces/lead-section");
const { AssigneePicker, OwnerPicker } =
  await import("@/components/workspaces/tasks/task-metadata");
const { CorrespondenceAssigneeField } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/correspondence-assignee-field");
const { ContactOwnersEditor } =
  await import("@/routes/_protected.contacts/-components/contact-owners-editor");
const { stellaToast } = await import("@stll/ui/toast");
const { BillingCodesDialog } =
  await import("@/components/billing/billing-codes-dialog");
const { RateManagementDialog } =
  await import("@/components/billing/rate-management-dialog");
const { toSafeId } = await import("@/lib/safe-id");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { DeletionTaskReassignments } =
  await import("@/routes/_protected.settings/-components/account/deletion-task-reassignments");

const USER_ID = "00000000-0000-7000-8000-0000000000ff";
const ORGANIZATION = "00000000-0000-7000-8000-00000000f001";
const WORKSPACE = "00000000-0000-7000-8000-00000000f002";
const TASK = "00000000-0000-7000-8000-00000000f003";
const CORRESPONDENCE = "00000000-0000-7000-8000-00000000f004";
const CONTACT = "00000000-0000-7000-8000-00000000f005";
const RATE_TABLE = "00000000-0000-7000-8000-00000000f006";

const person = (suffix: string, name: string, email: string) => ({
  id: `00000000-0000-7000-8000-0000000000${suffix}`,
  name,
  email,
  image: null,
});
const DVORAK = person("a1", "Eva Dvořák", "eva@kancelar.example");
const HORAK = person("a2", "Tomáš Horák", "th@kancelar.example");
const PEOPLE = [DVORAK, HORAK];

const organizationRead = {
  pattern: /\/organization\/get-full-organization$/u,
  body: {
    id: ORGANIZATION,
    name: "Kancelář",
    slug: "kancelar",
    createdAt: "2026-01-01T00:00:00.000Z",
    invitations: [],
    members: PEOPLE.map((user) => ({
      id: `member-${user.id}`,
      organizationId: ORGANIZATION,
      role: "member",
      createdAt: "2026-01-01T00:00:00.000Z",
      userId: user.id,
      user,
    })),
  },
};
const roleRead = {
  pattern: /\/organization\/get-active-member-role$/u,
  body: { role: "owner" },
};
const matterMembersRead = (people: readonly (typeof DVORAK)[]) => ({
  pattern: new RegExp(`/workspaces/${WORKSPACE}/members$`, "u"),
  body: people.map((user) => ({
    id: `workspace-member-${user.id}`,
    userId: user.id,
    createdAt: "2026-01-01T00:00:00.000Z",
    user,
  })),
});

const taskPeopleRead = (people: readonly (typeof DVORAK)[]) => ({
  pattern: new RegExp(`/tasks/${WORKSPACE}/people$`, "u"),
  body: {
    people: people.map(({ id, name, email, image }) => ({
      userId: id,
      name,
      email,
      image,
    })),
  },
});

const clients: InstanceType<typeof query.QueryClient>[] = [];
afterEach(() => {
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  writes.length = 0;
  dismissals.length = 0;
  writeResponses.length = 0;
  readPaths.length = 0;
  reads = [];
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/** Mounts `children` under the app's providers and a signed-in route. */
const mount = async (children: () => ReactNode) => {
  const client = new query.QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  const signedInSession = {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: USER_ID },
    session: {
      ...MEMBER_SESSION.session,
      userId: USER_ID,
      activeOrganizationId: ORGANIZATION,
    },
  } satisfies typeof MEMBER_SESSION;
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: ORGANIZATION,
      userId: USER_ID,
    }),
    { timeZone: "UTC" },
  );
  client.setQueryData(sessionOptions.queryKey, signedInSession);
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { activeOrganizationId: ORGANIZATION } }),
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/",
    component: () => <Suspense fallback={null}>{children()}</Suspense>,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  return testing.render(
    <query.QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: ORGANIZATION,
              email: "owner@kancelar.example",
              id: USER_ID,
              image: null,
              name: "Owner",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </query.QueryClientProvider>,
  );
};

const pickerInput = async (name: string) => {
  const input = await testing.screen.findByRole("combobox", { name });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError(`Expected the ${name} picker input`);
  }
  await testing.waitFor(() => expect(isDisabledControl(input)).toBe(false));
  return input;
};

/** Types a search, then picks the one match with the keyboard. */
const choose = async (input: HTMLInputElement, search: string) => {
  await testing.act(async () => {
    input.focus();
    testing.fireEvent.input(input, {
      target: { value: search },
      inputType: "insertText",
    });
  });
  await testing.waitFor(() =>
    expect(testing.screen.getAllByRole("option").length).toBe(1),
  );
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "ArrowDown" });
  });
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "Enter" });
  });
};

const sent = async (method: string, path: RegExp) =>
  await testing.waitFor(() => {
    const write = writes.find(
      (entry) => entry.method === method && path.test(entry.path),
    );
    expect(write).toBeDefined();
    return write?.body ?? {};
  });

const billingCodesRead = {
  pattern: new RegExp(`/billing-codes/${WORKSPACE}$`, "u"),
  body: { items: [] },
};

const dismissals: boolean[] = [];
const recordDismissal = (open: boolean) => {
  dismissals.push(open);
};

const openMatterRates = async () => {
  reads = [
    organizationRead,
    roleRead,
    billingCodesRead,
    {
      pattern: /\/entries$/u,
      body: { items: [] },
    },
    {
      pattern: new RegExp(`/rates/${WORKSPACE}$`, "u"),
      body: {
        items: [
          {
            id: RATE_TABLE,
            name: "Standard",
            currency: "CZK",
            isDefault: true,
            entryCount: 0,
          },
        ],
      },
    },
  ];
  await mount(() => (
    <RateManagementDialog
      onOpenChange={recordDismissal}
      open={true}
      owner={{ scope: "matter", workspaceId: WORKSPACE }}
    />
  ));
};

describe("member pickers save the chosen member", () => {
  test("adding a matter member: existing members are disabled; Enter picks, Enter adds", async () => {
    reads = [organizationRead, roleRead, matterMembersRead([HORAK])];
    await mount(() => (
      <AddMemberDialog
        onOpenChange={() => {}}
        open={true}
        workspaceId={WORKSPACE}
      />
    ));
    const input = await pickerInput(messages.workspaces.members.addMember);

    await testing.act(async () => {
      input.focus();
      testing.fireEvent.input(input, {
        target: { value: "horak" },
        inputType: "insertText",
      });
    });
    const existing = await testing.screen.findByRole("option");
    expect(existing.textContent).toContain(
      messages.workspaces.members.alreadyOnMatter,
    );
    expect(existing.getAttribute("aria-disabled")).toBe("true");

    await choose(input, "dvorak");
    await testing.waitFor(() => expect(input.value).toBe(DVORAK.name));
    expect(writes).toEqual([]);
    await testing.act(async () => {
      testing.fireEvent.keyDown(input, { key: "Enter" });
    });

    expect(await sent("PUT", /\/members$/u)).toEqual({ userId: DVORAK.id });
  });

  test("matter lead", async () => {
    reads = [
      roleRead,
      matterMembersRead(PEOPLE),
      {
        pattern: new RegExp(`/workspaces/${WORKSPACE}$`, "u"),
        body: { id: WORKSPACE, name: "Novák v. Horák", leadUserId: null },
      },
    ];
    await mount(() => <LeadSection workspaceId={WORKSPACE} />);
    await choose(await pickerInput(messages.workspaces.lead), "dvorak");

    expect(
      await sent("POST", new RegExp(`/workspaces/${WORKSPACE}$`, "u")),
    ).toEqual({
      leadUserId: DVORAK.id,
    });
  });

  test("a lead whose account is gone is still named", async () => {
    reads = [
      roleRead,
      matterMembersRead(PEOPLE),
      {
        pattern: new RegExp(`/workspaces/${WORKSPACE}$`, "u"),
        body: {
          id: WORKSPACE,
          name: "Novák v. Horák",
          leadUserId: "00000000-0000-7000-8000-0000000000d1",
        },
      },
    ];
    await mount(() => <LeadSection workspaceId={WORKSPACE} />);
    const input = await pickerInput(messages.workspaces.lead);

    expect(input.value).toBe(messages.common.unknownUser);
  });

  test("task owner without one takes the chosen member", async () => {
    reads = [roleRead, taskPeopleRead(PEOPLE)];
    const chosen: string[] = [];
    await mount(() => (
      <OwnerPicker
        onChange={(userId) => {
          chosen.push(userId);
        }}
        owner={null}
        reason=""
        workspaceId={WORKSPACE}
      />
    ));
    await choose(await pickerInput(messages.tasks.owner), "dvorak");
    expect(chosen).toEqual([DVORAK.id]);
  });

  test("task owner: a handover waits for its reason", async () => {
    reads = [roleRead, taskPeopleRead(PEOPLE)];
    await mount(() => (
      <OwnerPicker
        onChange={() => undefined}
        owner={{ id: DVORAK.id, image: null, name: DVORAK.name }}
        reason=" "
        workspaceId={WORKSPACE}
      />
    ));
    const input = await testing.screen.findByRole("combobox", {
      name: messages.tasks.owner,
    });

    expect(input).toHaveProperty("disabled", true);
    expect(input).toHaveProperty("value", DVORAK.name);
  });

  test("task assignee", async () => {
    reads = [roleRead, taskPeopleRead(PEOPLE)];
    await mount(() => (
      <AssigneePicker assignees={[]} taskId={TASK} workspaceId={WORKSPACE} />
    ));
    const trigger = await testing.screen.findByRole("button", {
      name: messages.tasks.addAssignee,
    });
    await testing.act(async () => {
      testing.fireEvent.click(trigger);
    });
    await choose(await pickerInput(messages.tasks.addAssignee), "dvorak");

    expect(await sent("POST", /\/assignees$/u)).toEqual({
      taskId: TASK,
      userId: DVORAK.id,
    });
  });

  /**
   * Shows the role the query cache holds. It renders in the same commit as
   * the picker's permission check, so finding the role proves the picker has
   * seen it rather than a pending role, which also hides the controls.
   */
  const AppliedRole = () => (
    <span>{`role: ${query.useQuery(roleOptions).data ?? "pending"}`}</span>
  );
  const mountAssigneesAs = async (role: string) => {
    reads = [{ ...roleRead, body: { role } }, taskPeopleRead(PEOPLE)];
    await mount(() => (
      <>
        <AppliedRole />
        <AssigneePicker
          assignees={[{ user: DVORAK }]}
          taskId={TASK}
          workspaceId={WORKSPACE}
        />
      </>
    ));
    await testing.screen.findByText(DVORAK.name);
    await testing.screen.findByText(`role: ${role}`);
  };

  test("task assignee: a role that can update entities changes assignees", async () => {
    await mountAssigneesAs("member");

    expect(
      testing.screen.getByRole("button", { name: messages.tasks.addAssignee }),
    ).toBeTruthy();
    expect(
      testing.screen.getByRole("button", { name: messages.common.remove }),
    ).toBeTruthy();
  });

  test("task assignee: someone who can no longer open the matter stays, marked and removable", async () => {
    reads = [roleRead, taskPeopleRead([HORAK])];
    await mount(() => (
      <AssigneePicker
        assignees={[{ user: DVORAK }, { user: HORAK }]}
        taskId={TASK}
        workspaceId={WORKSPACE}
      />
    ));

    expect(
      await testing.screen.findAllByText(messages.tasks.noAccess),
    ).toHaveLength(1);
    expect(testing.screen.getByText(DVORAK.name)).toBeTruthy();
    expect(
      testing.screen.getAllByRole("button", { name: messages.common.remove }),
    ).toHaveLength(2);
  });

  test("task assignee: a role without entity update cannot change assignees", async () => {
    await mountAssigneesAs("intern");

    expect(
      testing.screen.queryByRole("button", {
        name: messages.tasks.addAssignee,
      }),
    ).toBeNull();
    expect(
      testing.screen.queryByRole("button", { name: messages.common.remove }),
    ).toBeNull();
  });

  test("correspondence assignee, and the unassigned row", async () => {
    reads = [roleRead, matterMembersRead(PEOPLE)];
    await mount(() => (
      <CorrespondenceAssigneeField
        assigneeId={HORAK.id}
        correspondenceId={CORRESPONDENCE}
        workspaceId={WORKSPACE}
      />
    ));
    const input = await pickerInput(messages.common.assignee);
    await choose(input, "dvorak");
    expect(await sent("PATCH", /\/correspondence\/[^/]+$/u)).toEqual({
      assigneeId: DVORAK.id,
    });

    writes.length = 0;
    dismissals.length = 0;
    await choose(input, "unassig");
    expect(await sent("PATCH", /\/correspondence\/[^/]+$/u)).toEqual({
      assigneeId: null,
    });
  });

  test("correspondence assignee takes no second line while the members load", async () => {
    // The members' read is not answered. The field stands over the subject, so
    // a line of its own would push the subject down until they arrive.
    reads = [roleRead];
    const { container } = await mount(() => (
      <CorrespondenceAssigneeField
        assigneeId={HORAK.id}
        correspondenceId={CORRESPONDENCE}
        workspaceId={WORKSPACE}
      />
    ));
    await testing.waitFor(() =>
      expect(
        readPaths.some((path) => path.endsWith(`/${WORKSPACE}/members`)),
      ).toBe(true),
    );
    // Read out, not drawn.
    expect(testing.screen.getByRole("status").className).toBe("sr-only");
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(
      1,
    );
  });

  test("contact owner", async () => {
    reads = [organizationRead, roleRead];
    await mount(() => <ContactOwnersEditor contact={contactFixture} />);
    await choose(
      await pickerInput(messages.contacts.attorneys.responsible),
      "dvorak",
    );

    expect(
      await sent("POST", new RegExp(`/contacts/${CONTACT}$`, "u")),
    ).toEqual({
      expectedUpdatedAt: contactFixture.updatedAt,
      responsibleAttorneyId: DVORAK.id,
    });
  });

  test("rate entry holder", async () => {
    await openMatterRates();
    const table = await testing.screen.findByText("Standard");
    await testing.act(async () => {
      testing.fireEvent.click(table);
    });
    const addRate = await testing.screen.findByRole("button", {
      name: messages.billing.rates.addRate,
    });
    await testing.act(async () => {
      testing.fireEvent.click(addRate);
    });
    await choose(await pickerInput(messages.common.user), "dvorak");
    const rate = testing.screen.getByPlaceholderText("350.00");
    await testing.act(async () => {
      testing.fireEvent.change(rate, { target: { value: "2500" } });
    });
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", { name: messages.common.save }),
      );
    });

    expect(await sent("PUT", /\/entries$/u)).toMatchObject({
      userId: DVORAK.id,
    });
  });

  test("client rate card entry holder: the card's own routes and team codes", async () => {
    reads = [
      organizationRead,
      roleRead,
      {
        pattern: /\/entries$/u,
        body: { items: [] },
      },
      {
        pattern: /\/rate-cards$/u,
        body: {
          items: [
            {
              id: RATE_TABLE,
              name: "Smluvní 2026",
              currency: "CZK",
              isDefault: true,
              entryCount: 0,
            },
          ],
        },
      },
      { pattern: /\/firm-billing-codes$/u, body: { items: [] } },
    ];
    await mount(() => (
      <RateManagementDialog
        onOpenChange={() => {}}
        open={true}
        owner={{
          scope: "client",
          organizationId: ORGANIZATION,
          clientId: CONTACT,
        }}
      />
    ));
    expect(
      await testing.screen.findByText(messages.billing.rates.rateCards),
    ).toBeDefined();
    const card = await testing.screen.findByText("Smluvní 2026");
    await testing.act(async () => {
      testing.fireEvent.click(card);
    });
    const addRate = await testing.screen.findByRole("button", {
      name: messages.billing.rates.addRate,
    });
    await testing.act(async () => {
      testing.fireEvent.click(addRate);
    });
    await choose(await pickerInput(messages.common.user), "dvorak");
    const rate = testing.screen.getByPlaceholderText("350.00");
    await testing.act(async () => {
      testing.fireEvent.change(rate, { target: { value: "2500" } });
    });
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", { name: messages.common.save }),
      );
    });

    expect(
      await sent("PUT", new RegExp(`/rate-cards/${RATE_TABLE}/entries$`, "u")),
    ).toMatchObject({
      userId: DVORAK.id,
      currency: "CZK",
    });
    // A client card names only team codes, never a matter's.
    expect(readPaths.some((path) => path.endsWith("/firm-billing-codes"))).toBe(
      true,
    );
    expect(readPaths.some((path) => path.includes("/billing-codes/"))).toBe(
      false,
    );
    expect(writes.some((write) => write.path.includes("/rates/"))).toBe(false);
  });

  test("account deletion: one member takes every task in a matter", async () => {
    const tasks = ["Draft the lease", "File the claim"].map(
      (taskName, index) => ({
        assigneeId: `assignment-${index}`,
        entityId: `task-${index}`,
        role: "assignee" as const,
        taskName,
        workspaceId: WORKSPACE,
        workspaceName: "Novák v. Horák",
      }),
    );
    const seen: Record<string, string | null>[] = [];
    await mount(() => {
      const [reassignments, setReassignments] = useState<
        Record<string, string | null>
      >({});
      seen.push(reassignments);
      return (
        <DeletionTaskReassignments
          groups={[
            {
              workspaceId: WORKSPACE,
              workspaceName: "Novák v. Horák",
              tasks,
              members: PEOPLE.map((user) => ({
                workspaceId: WORKSPACE,
                userId: user.id,
                userName: user.name,
              })),
            },
          ]}
          onReassignmentsChange={setReassignments}
          reassignments={reassignments}
        />
      );
    });
    await choose(
      await pickerInput(
        messages.settings.account.deleteAccountTaskBulkReassign,
      ),
      "dvorak",
    );

    await testing.waitFor(() =>
      expect(seen.at(-1)).toEqual({
        "task-0": DVORAK.id,
        "task-1": DVORAK.id,
      }),
    );
  });
});

describe("billing editors retain the submitted draft until the write settles", () => {
  const { screen, fireEvent, waitFor, act } = testing;
  const { codes, rates } = messages.billing;
  const button = (name: string) => screen.getByRole("button", { name });
  const owner = { scope: "matter", workspaceId: WORKSPACE } as const;

  type RetryOptions = {
    field: HTMLElement;
    controls: () => HTMLElement[];
    path: string;
    initial: string;
    correction: string;
    payload: (value: string) => Record<string, unknown>;
    openPicker?: () => Promise<void>;
  };

  const checkRetry = async ({
    field,
    controls,
    path,
    initial,
    correction,
    payload,
    openPicker,
  }: RetryOptions) => {
    const form = field.closest("form");
    if (!form) {
      throw new TypeError("Missing billing form");
    }
    const first = Promise.withResolvers<Response>();
    const retry = Promise.withResolvers<Response>();
    writeResponses.push(first.promise, retry.promise);
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    const expected = (value: string) => ({
      method: "PUT",
      path: expect.stringMatching(new RegExp(`${path}$`, "u")),
      body: expect.objectContaining(payload(value)),
    });
    const checkLock = (locked: boolean) => {
      // happy-dom does not propagate disabled from fieldsets to their inputs.
      for (const control of [
        field,
        button(messages.common.cancel),
        button(messages.common.save),
        ...controls(),
      ]) {
        expect(control.isConnected).toBe(true);
        expect(control.closest("fieldset[disabled]") !== null).toBe(locked);
        expect(control.closest("fieldset[inert]") !== null).toBe(locked);
      }
    };
    try {
      fireEvent.change(field, { target: { value: initial } });
      await openPicker?.();
      act(() => {
        fireEvent.submit(form);
        fireEvent.submit(form);
      });
      await waitFor(() => {
        expect(writes).toEqual([expected(initial)]);
        checkLock(true);
      });
      fireEvent.submit(form);
      const close = button(messages.common.close);
      fireEvent.click(close);
      fireEvent.click(close);
      expect(dismissals).toEqual([]);
      first.resolve(Response.json({ message: "Refused" }, { status: 409 }));
      await waitFor(() => checkLock(false));
      expect(toast).toHaveBeenCalledTimes(1);
      expect(writes).toEqual([expected(initial)]);
      expect(field).toHaveProperty("value", initial);
      fireEvent.change(field, { target: { value: correction } });
      fireEvent.click(button(messages.common.save));
      await waitFor(() => {
        expect(writes).toEqual([expected(initial), expected(correction)]);
        checkLock(true);
      });
      retry.resolve(Response.json({}));
      await waitFor(() => expect(form.isConnected).toBe(false));
      expect(writes).toHaveLength(2);
      expect(screen.getByRole("dialog").isConnected).toBe(true);
    } finally {
      toast.mockRestore();
    }
  };

  test("a task code cannot change tabs or discard its label", async () => {
    reads = [roleRead, organizationRead, billingCodesRead];
    await mount(() => (
      <BillingCodesDialog owner={owner} onOpenChange={recordDismissal} open />
    ));
    fireEvent.click(
      await screen.findByRole("button", { name: codes.createCode }),
    );
    const code = screen.getByPlaceholderText(codes.codePlaceholder);
    fireEvent.change(code, { target: { value: "L120" } });
    await checkRetry({
      field: screen.getByPlaceholderText(codes.labelPlaceholder),
      controls: () => [
        code,
        button(codes.createCode),
        screen.getByRole("tab", { name: codes.activity }),
      ],
      path: `/billing-codes/${WORKSPACE}`,
      initial: "Analysis",
      correction: "Analysis and strategy",
      payload: (label) => ({ code: "L120", type: "task", label }),
    });
  });

  test("a rate table cannot be replaced by another table's entries", async () => {
    await openMatterRates();
    fireEvent.click(
      await screen.findByRole("button", { name: rates.createRateTable }),
    );
    await checkRetry({
      field: screen.getByPlaceholderText(rates.tableNamePlaceholder),
      controls: () => [
        button(rates.createRateTable),
        screen.getByText("Standard"),
        screen.getByDisplayValue("USD"),
      ],
      path: `/rates/${WORKSPACE}`,
      initial: "Litigation",
      correction: "Litigation 2027",
      payload: (name) => ({ name, currency: "USD" }),
    });
  });

  test("a rate entry keeps its member and closes the role picker while Back is locked", async () => {
    await openMatterRates();
    fireEvent.click(await screen.findByText("Standard"));
    fireEvent.click(await screen.findByRole("button", { name: rates.addRate }));
    await choose(await pickerInput(messages.common.user), "dvorak");
    const role = () =>
      screen.getByRole("combobox", { name: messages.common.role });
    await checkRetry({
      field: screen.getByPlaceholderText("350.00"),
      controls: () => {
        expect(role().getAttribute("aria-expanded")).toBe("false");
        return [
          button(messages.common.back),
          button(rates.addRate),
          role(),
          screen.getByRole("combobox", { name: messages.common.user }),
        ];
      },
      openPicker: async () => {
        fireEvent.mouseDown(role(), { button: 0 });
        await waitFor(() =>
          expect(role().getAttribute("aria-expanded")).toBe("true"),
        );
      },
      path: `/rates/${WORKSPACE}/${RATE_TABLE}/entries`,
      initial: "2500",
      correction: "2750",
      payload: (value) => ({
        userId: DVORAK.id,
        currency: "CZK",
        hourlyRate: value === "2500" ? 250_000 : 275_000,
      }),
    });
  });
});

const contactFixture = {
  externalSource: null,
  externalId: null,
  externalChangeKey: null,
  importedAt: null,
  id: toSafeId<"contact">(CONTACT),
  organizationId: toSafeId<"organization">(ORGANIZATION),
  type: "person",
  displayName: "Novák s.r.o.",
  prefix: null,
  firstName: null,
  middleName: null,
  lastName: null,
  suffix: null,
  organizationName: null,
  notes: null,
  emails: [],
  phones: [],
  addresses: null,
  tags: null,
  metadata: { version: 1, dataBoxes: [], customFields: [] },
  color: null,
  registrationNumber: null,
  taxId: null,
  vatId: null,
  vatPayer: null,
  invoiceLanguage: null,
  timeBillingFormat: "categories",
  bankAccounts: null,
  billingAddress: null,
  defaultHourlyRate: null,
  currency: null,
  paymentTermDays: null,
  originatingAttorneyId: null,
  responsibleAttorneyId: null,
  originatingAttorney: null,
  responsibleAttorney: null,
  dateOfBirth: null,
  nationalityCodes: [],
  sanctionsMonitoringMode: "included",
  createdBy: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  clientMatterCount: 0,
  clientMatters: [],
  partyCount: 0,
  partyMatters: [],
} satisfies ContactData;

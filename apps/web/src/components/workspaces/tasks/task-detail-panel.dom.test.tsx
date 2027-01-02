import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });
Object.assign(import.meta.env, { VITE_FEATURE_GOVERNED_WORKFLOW: "true" });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, QueryObserver } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { stellaToast } = await import("@stll/ui/toast");
const { roleOptions } = await import("@/lib/auth-queries");
const { taskDetailOptions } = await import("@/lib/workspaces/queries/tasks");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { myWorkKeys } = await import("@/lib/workspaces/queries/my-work");
const { useTabDrafts } = await import("@/components/inspector/tab-drafts");
const { TaskDetailPanel } = await import("./task-detail-panel");

const ORGANIZATION = "00000000-0000-7000-8000-00000000f001";
const WORKSPACE = "00000000-0000-7000-8000-00000000f002";
const OTHER_WORKSPACE = "00000000-0000-7000-8000-00000000f005";
const TASK = "00000000-0000-7000-8000-00000000f003";
const OTHER_TASK = "00000000-0000-7000-8000-00000000f004";
const USER = "00000000-0000-7000-8000-0000000000ff";

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
  useTabDrafts.setState(useTabDrafts.getInitialState(), true);
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

type ObligationStatus =
  "awaiting_acknowledgement" | "cancelled" | "completed" | "open";

const taskIn = (id: string, status: ObligationStatus) => ({
  id,
  name: "File the reply",
  createdAt: "2026-01-03T09:00:00.000Z",
  status: "open",
  priority: "none",
  listItemType: "task",
  dueDate: null,
  assignees: [],
  children: [],
  linksAsSource: [],
  linksAsTarget: [],
  workObligation: {
    type: "task",
    status,
    ownerUserId: USER,
    owner: { id: USER, name: "Owner", image: null, deletedAt: null },
    hardDeadlineDate: null,
    sourceDescription: null,
    sourceType: "manual",
    events: [],
  },
});

const signedInClient = (timeZone = "UTC") => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: ORGANIZATION,
      userId: USER,
    }),
    {
      timeZone,
      declaredFeatureIds: [],
      deploymentFeatures: { legalLists: false, invoiceLinks: false },
      capabilities: {},
    },
  );
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: USER },
    session: {
      ...MEMBER_SESSION.session,
      userId: USER,
      activeOrganizationId: ORGANIZATION,
    },
  });
  return client;
};

const renderPanel = (client: InstanceType<typeof QueryClient>, taskId = TASK) =>
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: ORGANIZATION,
              email: "owner@example.test",
              id: USER,
              image: null,
              name: "Owner",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <router.RouterContextProvider
              router={router.createRouter({
                history: router.createMemoryHistory(),
                routeTree: router.createRootRoute(),
              })}
            >
              <TaskDetailPanel taskId={taskId} workspaceId={WORKSPACE} />
            </router.RouterContextProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

const steps = [
  {
    from: "awaiting_acknowledgement",
    button: messages.tasks.acknowledge,
    path: "acknowledge",
  },
  {
    from: "completed",
    button: messages.tasks.reopenWork,
    path: "transition",
  },
] as const;

test.each(
  steps.flatMap((step) =>
    [{ outcome: "saved" }, { outcome: "refused" }].map(({ outcome }) => ({
      ...step,
      outcome,
    })),
  ),
)(
  "$path on a task's work reads that task back once ($outcome)",
  async ({ from, button, path, outcome }) => {
    const calls: string[] = [];
    let status: ObligationStatus = from;
    const taskPath = (id: string) =>
      `/v1/tasks/${id === TASK ? WORKSPACE : OTHER_WORKSPACE}/${id}`;
    const writePath = `/v1/work-obligations/${WORKSPACE}/${TASK}/${path}`;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        calls.push(`${request.method} ${pathname}`);
        if (request.method === "POST" && pathname === writePath) {
          if (outcome === "refused") {
            return Response.json({ message: "Refused" }, { status: 409 });
          }
          status = "open";
          return Response.json({});
        }
        for (const id of [TASK, OTHER_TASK]) {
          if (pathname === taskPath(id)) {
            return Response.json(taskIn(id, status));
          }
        }
        // Reads outside this test stay pending.
        return await new Promise<Response>(() => {});
      },
      { preconnect: () => undefined },
    );
    const client = signedInClient();
    const toasts = spyOn(stellaToast, "add");
    // Another matter's task, held by another tab of the inspector.
    const stop = new QueryObserver(
      client,
      taskDetailOptions({
        workspaceId: OTHER_WORKSPACE,
        taskId: OTHER_TASK,
        organizationId: ORGANIZATION,
      }),
    ).subscribe(() => undefined);
    const reads = (id: string) =>
      calls.filter((call) => call === `GET ${taskPath(id)}`).length;
    try {
      renderPanel(client);
      const action = await screen.findByRole("button", { name: button });
      await waitFor(() => expect(reads(OTHER_TASK)).toBe(1));
      expect(reads(TASK)).toBe(1);

      await act(async () => {
        fireEvent.click(action);
      });
      await waitFor(() => expect(calls).toContain(`POST ${writePath}`));
      await waitFor(() => expect(client.isMutating()).toBe(0));

      const refused = outcome === "refused";
      expect(screen.queryByRole("button", { name: button }) !== null).toBe(
        refused,
      );
      expect(reads(TASK)).toBe(refused ? 1 : 2);
      expect(reads(OTHER_TASK)).toBe(1);
      expect(toasts.mock.calls.some(([toast]) => toast.type === "error")).toBe(
        refused,
      );
    } finally {
      stop();
      toasts.mockRestore();
    }
  },
);

test.each([false, true])(
  "an undated task shows its title once and only offers populated lists (populated: %s)",
  async (populated) => {
    const subtask = {
      id: OTHER_TASK,
      name: "Check the filing date",
      status: "open",
    };
    const opened: string[] = [];
    const linked = {
      id: OTHER_TASK,
      name: "Prepare the cover letter",
      kind: "task",
    };
    const task = {
      ...taskIn(TASK, "open"),
      children: populated ? [subtask] : [],
      linksAsTarget: populated ? [{ sourceEntity: linked }] : [],
    };
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(new Request(input, init).url);
        if (pathname.endsWith(`/${linked.id}`)) {
          opened.push(linked.id);
          return Response.json({ ...linked, fields: [] });
        }
        if (pathname === `/v1/tasks/${WORKSPACE}/${TASK}`) {
          return Response.json(task);
        }
        return await new Promise<Response>(() => {});
      },
      { preconnect: () => undefined },
    );
    renderPanel(signedInClient());
    await screen.findByRole("button", {
      name: messages.workspaces.lists.addDate,
    });
    expect(screen.getAllByText(task.name)).toHaveLength(1);
    expect(screen.getByText(messages.tasks.priorityValues.none)).toBeDefined();
    expect(screen.queryByText(messages.tasks.owner)).toBeNull();
    if (!populated) {
      expect(
        screen.queryByRole("button", {
          name: (label) => label.startsWith(messages.tasks.subtasks),
        }),
      ).toBeNull();
      expect(screen.queryByText(messages.tasks.links)).toBeNull();
      await openDetails();
      expect(screen.getByText(messages.common.edited)).toBeDefined();
      expect(screen.queryByText(messages.tasks.activity)).toBeNull();
      expect(screen.queryByText(messages.tasks.noActivity)).toBeNull();
      expect(
        screen.queryByPlaceholderText(messages.tasks.delegationReason),
      ).toBeNull();
      return;
    }
    const subtasks = screen.getByRole("button", {
      name: `${messages.tasks.subtasks} (1)`,
    });
    const links = screen.getByRole("button", { name: messages.tasks.links });
    await act(async () => {
      fireEvent.click(subtasks);
    });
    expect(screen.getByText(subtask.name)).toBeDefined();
    await act(async () => {
      fireEvent.click(links);
    });
    expect(screen.queryByText(subtask.name)).toBeNull();
    expect(
      screen.queryByRole("button", { name: messages.common.details }),
    ).toBeNull();
    expect(screen.getByText(messages.common.edited)).toBeDefined();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: linked.name }));
    });
    await waitFor(() =>
      expect(useInspectorTabsStore.getState().tabs).toContainEqual(
        expect.objectContaining({ id: linked.id, type: "task" }),
      ),
    );
    expect(opened).toEqual([linked.id]);
    expect(screen.queryByText(messages.tasks.linkedEntities)).toBeNull();
    await act(async () => {
      fireEvent.click(links);
    });
    expect(screen.queryByText(linked.name)).toBeNull();
  },
);

const openDetails = async () => {
  const details = await screen.findByRole("button", {
    name: messages.common.details,
  });
  await act(async () => {
    fireEvent.click(details);
  });
};

test.each([{ outcome: "saved" }, { outcome: "refused" }])(
  "the kind of work shows what was chosen while it is saved ($outcome)",
  async ({ outcome }) => {
    const { deadline, task: taskKind } = messages.tasks.workTypeValues;
    const answer = Promise.withResolvers<undefined>();
    let kind = "task";
    let patches = 0;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (request.method === "PATCH") {
          patches += 1;
          await answer.promise;
          if (outcome === "refused") {
            return Response.json({ message: "Refused" }, { status: 409 });
          }
          kind = "deadline";
          return Response.json({});
        }
        if (pathname === `/v1/tasks/${WORKSPACE}/${TASK}`) {
          const task = taskIn(TASK, "open");
          return Response.json({
            ...task,
            workObligation: { ...task.workObligation, type: kind },
          });
        }
        return await new Promise<Response>(() => {});
      },
      { preconnect: () => undefined },
    );
    const client = signedInClient();
    renderPanel(client);
    await openDetails();
    await screen.findByText(messages.tasks.owner);
    const kindControl = (label: string) =>
      screen
        .getAllByRole("combobox")
        .find((control) => control.textContent === label);
    const control = kindControl(taskKind);
    if (control === undefined) {
      throw new TypeError("No control for the kind of work");
    }
    await act(async () => {
      fireEvent.mouseDown(control, { button: 0 });
    });
    const option = await screen.findByRole("option", { name: deadline });
    await act(async () => {
      fireEvent.pointerDown(option, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(option, { button: 0, pointerType: "mouse" });
      fireEvent.click(option, { button: 0, detail: 1 });
    });
    await waitFor(() => expect(patches).toBe(1));
    expect(kindControl(deadline)).toBeDefined();
    answer.resolve(undefined);
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await waitFor(() =>
      expect(
        kindControl(outcome === "saved" ? deadline : taskKind),
      ).toBeDefined(),
    );
  },
);

test("a hard deadline changed again while its first date is saved carries the reason", async () => {
  const answer = Promise.withResolvers<undefined>();
  const bodies: unknown[] = [];
  let deadline: string | null = null;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (request.method === "PATCH") {
        const body = v.parse(
          v.object({
            hardDeadlineDate: v.string(),
            reason: v.optional(v.string()),
          }),
          await request.json(),
        );
        bodies.push(body);
        if (bodies.length === 1) {
          await answer.promise;
        }
        // The server's rule: revising a deadline needs a reason.
        if (deadline !== null && body.reason === undefined) {
          return Response.json({ message: "Refused" }, { status: 400 });
        }
        deadline = body.hardDeadlineDate;
        return Response.json({});
      }
      if (pathname === `/v1/tasks/${WORKSPACE}/${TASK}`) {
        const task = taskIn(TASK, "open");
        return Response.json({
          ...task,
          workObligation: {
            ...task.workObligation,
            hardDeadlineDate: deadline,
          },
        });
      }
      return await new Promise<Response>(() => {});
    },
    { preconnect: () => undefined },
  );
  const client = signedInClient();
  renderPanel(client);
  await openDetails();
  const label = await screen.findByText(messages.tasks.hardDeadline);
  fireEvent.change(
    screen.getByRole("textbox", { name: messages.tasks.delegationReason }),
    {
      target: { value: "Court order" },
    },
  );
  const trigger = label.parentElement?.querySelector("button");
  if (!trigger) {
    throw new TypeError("No control for the hard deadline");
  }
  // Reopen while the first write is pending and choose a different day.
  const pick = async (day: string) => {
    await act(async () => {
      fireEvent.click(trigger);
    });
    const dialog = await screen.findByRole("dialog", {
      name: messages.common.datePicker.label,
    });
    const choice = dialog.querySelector(`[data-date$="-${day}"]`);
    if (choice === null) {
      throw new TypeError(`No day ${day}`);
    }
    await act(async () => {
      fireEvent.click(choice);
    });
  };
  await pick("15");
  await waitFor(() => expect(bodies).toHaveLength(1));
  await pick("16");
  answer.resolve(undefined);
  await waitFor(() => expect(bodies).toHaveLength(2));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(bodies).toEqual([
    { hardDeadlineDate: expect.stringMatching(/-15$/u) },
    {
      hardDeadlineDate: expect.stringMatching(/-16$/u),
      reason: "Court order",
    },
  ]);
  expect(deadline).toEndWith("-16");
});

// 25 hours apart: the two are never on the same calendar day.
const overdueCases = [
  {
    browser: "Pacific/Pago_Pago",
    organization: "Pacific/Kiritimati",
    beforeMidnight: "2026-01-06T09:59:00.000Z",
    afterMidnight: "2026-01-06T10:01:00.000Z",
    due: "2026-01-06",
  },
  {
    browser: "Pacific/Kiritimati",
    organization: "Pacific/Pago_Pago",
    beforeMidnight: "2026-01-06T10:59:00.000Z",
    afterMidnight: "2026-01-06T11:01:00.000Z",
    due: "2026-01-05",
  },
] as const;

test.each(
  overdueCases.flatMap((zones) => [
    { ...zones, status: "open", work: "open", overdue: 2 } as const,
    { ...zones, status: "done", work: "completed", overdue: 0 } as const,
    { ...zones, status: "cancelled", work: "cancelled", overdue: 0 } as const,
  ]),
)(
  "both dates of a task in $status become overdue at midnight in $organization, not in $browser",
  async ({
    afterMidnight,
    beforeMidnight,
    browser,
    due,
    organization,
    overdue,
    status,
    work,
  }) => {
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(new Request(input, init).url);
        if (pathname !== `/v1/tasks/${WORKSPACE}/${TASK}`) {
          return await new Promise<Response>(() => {});
        }
        const task = taskIn(TASK, work);
        return Response.json({
          ...task,
          status,
          dueDate: due,
          workObligation: { ...task.workObligation, hardDeadlineDate: due },
        });
      },
      { preconnect: () => undefined },
    );
    setSystemTime(new Date(beforeMidnight));
    const zone = spyOn(Temporal.Now, "timeZoneId").mockReturnValue(browser);
    try {
      renderPanel(signedInClient(organization));
      await screen.findByText(messages.inbox.evidence.dueAt);
      await waitFor(() =>
        expect(screen.queryAllByText(messages.common.today).length).toBe(
          status === "open" ? 1 : 0,
        ),
      );
      await openDetails();
      await screen.findByText(messages.tasks.hardDeadline);
      expect(screen.queryAllByText(messages.tasks.overdue)).toHaveLength(0);

      setSystemTime(new Date(afterMidnight));
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(screen.queryAllByText(messages.common.today).length).toBe(0);
      expect(screen.queryAllByText(messages.tasks.overdue)).toHaveLength(
        overdue,
      );
    } finally {
      zone.mockRestore();
      setSystemTime();
    }
  },
);

test.each([{ kind: "subtask" }, { kind: "link" }])(
  "Add creates the first $kind and reads the parent back",
  async ({ kind }) => {
    const client = signedInClient();
    client.setQueryData(roleOptions.queryKey, "owner");
    const other = {
      id: OTHER_TASK,
      name: "Check the filing date",
      kind: "task",
      status: "open",
    };
    const writes: unknown[] = [];
    let reads = 0;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        const base = `/v1/tasks/${WORKSPACE}`;
        if (path === `/v1/entities/${WORKSPACE}/query-window`) {
          const item = {
            kind: "task",
            fields: [],
            createdAt: "2026-01-01T00:00:00Z",
            cellMetadata: [],
            parentId: null,
            readOnly: false,
          };
          return Response.json({
            items: [
              { ...item, entityId: other.id, name: other.name },
              { ...item, entityId: TASK, name: "Current task" },
              { ...item, entityId: USER, name: "Locked task", readOnly: true },
            ],
            nextCursor: null,
          });
        }
        if (path === `${base}/${TASK}`) {
          reads += 1;
          return Response.json({
            ...taskIn(TASK, "open"),
            children: writes.length && kind === "subtask" ? [other] : [],
            linksAsSource:
              writes.length && kind === "link" ? [{ targetEntity: other }] : [],
          });
        }
        if (
          (path === base && request.method === "PUT") ||
          (path === `${base}/links` && request.method === "POST")
        ) {
          writes.push(await request.json());
          return Response.json({ entityId: OTHER_TASK });
        }
        return await new Promise<Response>(() => {});
      },
      { preconnect: () => undefined },
    );
    renderPanel(client);
    const add = await screen.findByRole("button", {
      name: messages.common.add,
    });
    await act(async () => {
      fireEvent.click(add);
    });
    const action = await screen.findByRole("menuitem", {
      name:
        kind === "subtask"
          ? messages.tasks.addSubtask
          : messages.tasks.linkEntity,
    });
    await act(async () => {
      fireEvent.click(action);
    });
    if (kind === "subtask") {
      const field = await screen.findByRole("textbox", {
        name: messages.tasks.addSubtask,
      });
      expect(writes).toEqual([]);
      fireEvent.change(field, { target: { value: ` ${other.name} ` } });
      await act(async () => {
        fireEvent.keyDown(field, { key: "Enter" });
      });
    }
    if (kind === "link") {
      const input = await screen.findByRole("combobox", {
        name: messages.tasks.linkEntity,
      });
      await act(async () => {
        input.focus();
        fireEvent.keyDown(input, { key: "ArrowDown" });
      });
      const option = await screen.findByRole("option", { name: other.name });
      expect(option.querySelector("svg")).not.toBeNull();
      expect(screen.queryAllByRole("option").length).toBe(1);
      await act(async () => {
        fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
        fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 });
        fireEvent.click(option, { button: 0, detail: 1 });
      });
    }
    await waitFor(() =>
      expect(writes).toEqual([
        kind === "subtask"
          ? { name: other.name, parentId: TASK }
          : { sourceEntityId: TASK, targetEntityId: OTHER_TASK },
      ]),
    );
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    await screen.findByRole("button", {
      name:
        kind === "subtask"
          ? `${messages.tasks.subtasks} (1)`
          : messages.tasks.links,
    });
  },
);

test.each([{ projected: true }, { projected: false }])(
  "a subtask change uses the child's own version (projected: $projected)",
  async ({ projected }) => {
    const parent = taskIn(TASK, "open");
    const updatedAt = "2026-01-04T10:00:00.000Z";
    const child = {
      id: OTHER_TASK,
      parentId: TASK,
      status: "open",
      name: "Check the filing date",
      readOnly: false,
      createdAt: "2026-01-02T09:00:00.000Z",
    };
    const writes: unknown[] = [];
    let childReads = 0;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        const base = `/v1/tasks/${WORKSPACE}`;
        if (path === base && request.method === "PATCH") {
          writes.push(await request.json());
          child.status = "done";
          return Response.json({});
        }
        if (path === `${base}/${OTHER_TASK}`) {
          childReads += 1;
          return Response.json({ ...child, updatedAt });
        }
        if (path === `${base}/${TASK}`) {
          return Response.json({
            ...parent,
            children: [projected ? { ...child, updatedAt } : child],
          });
        }
        return await new Promise<Response>(() => {});
      },
      { preconnect: () => undefined },
    );
    const client = signedInClient();
    renderPanel(client);
    const open = await screen.findByRole("button", {
      name: `${messages.tasks.subtasks} (1)`,
    });
    await act(async () => {
      fireEvent.click(open);
    });
    const row = screen.getByRole("button", { name: messages.tasks.markDone });
    await act(async () => {
      fireEvent.click(row);
    });
    await waitFor(() =>
      expect(writes).toEqual([
        expect.objectContaining({
          taskId: OTHER_TASK,
          expectedUpdatedAt: updatedAt,
          status: "done",
        }),
      ]),
    );
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(childReads).toBe(projected ? 0 : 1);
  },
);

const chooseStatus = async (status: "cancelled" | "done") => {
  const control = screen.getByRole("combobox", { name: messages.tasks.status });
  await act(async () => {
    fireEvent.mouseDown(control, { button: 0 });
  });
  const choice = await screen.findByRole("option", {
    name: messages.tasks.statusValues[status],
  });
  await act(async () => {
    fireEvent.pointerDown(choice, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(choice, { button: 0, pointerType: "mouse" });
    fireEvent.click(choice, { button: 0, detail: 1 });
  });
};

const listBesidePanel = { read: async (): Promise<null> => null };

const SAVE_ORDER_CASES = [
  { change: "never", reopened: false, statuses: [200, 200] },
  { change: "never", reopened: true, statuses: [200, 200] },
  { change: "before the first save", reopened: false, statuses: [409, 409] },
  { change: "never, first save fails", reopened: false, statuses: [500, 200] },
  { change: "never, first save fails", reopened: true, statuses: [500, 200] },
  { change: "between the saves", reopened: false, statuses: [200, 409] },
  { change: "between the saves", reopened: true, statuses: [200, 409] },
] as const;

test.each(
  SAVE_ORDER_CASES.flatMap((saveCase) => [
    { ...saveCase, readBack: true },
    { ...saveCase, readBack: false },
  ]),
)(
  "a status chosen while the name is saved follows that save (changed elsewhere $change, reopened $reopened, read back $readBack)",
  async ({ change, readBack, reopened, statuses }) => {
    const version = (second: number) => `2026-01-04T10:00:0${second}.000Z`;
    const task = { ...taskIn(TASK, "open"), updatedAt: version(0) };
    const held = Promise.withResolvers<null>();
    const answered: { field: string; status: number }[] = [];
    let patches = 0;
    let isRead = false;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        const base = `/v1/tasks/${WORKSPACE}`;
        if (path === base && request.method === "PATCH") {
          const { expectedUpdatedAt, name, status } = v.parse(
            v.object({
              expectedUpdatedAt: v.string(),
              name: v.optional(v.string()),
              status: v.optional(v.string()),
            }),
            await request.json(),
          );
          const field = name === undefined ? "status" : "name";
          patches += 1;
          const updatedAt = version(patches);
          if (patches === 1) {
            await held.promise;
            if (change === "before the first save") {
              task.updatedAt = version(9);
            }
            if (change === "never, first save fails") {
              answered.push({ field, status: 500 });
              return Response.json({ message: "Failed" }, { status: 500 });
            }
          }
          if (expectedUpdatedAt !== task.updatedAt) {
            answered.push({ field, status: 409 });
            return Response.json(
              { code: "version_conflict", message: "Changed" },
              { status: 409 },
            );
          }
          Object.assign(task, {
            updatedAt,
            ...(name === undefined ? {} : { name }),
            ...(status === undefined ? {} : { status }),
          });
          answered.push({ field, status: 200 });
          if (change === "between the saves") {
            task.updatedAt = version(9);
          }
          return Response.json({ success: true, updatedAt });
        }
        if (path === `${base}/${TASK}` && (readBack || !isRead)) {
          isRead = true;
          return Response.json(task);
        }
        return Response.json({ message: "Unavailable" }, { status: 400 });
      },
      { preconnect: () => undefined },
    );
    const client = signedInClient();
    // A list beside the panel is read back after the task, so the panel shows
    // the task as it is now before the second save is sent.
    const listHeld = Promise.withResolvers<null>();
    let listReads = 0;
    listBesidePanel.read = async () => {
      listReads += 1;
      return listReads === 1 ? null : await listHeld.promise;
    };
    const list = new QueryObserver(client, {
      queryKey: [...myWorkKeys.all, "beside-the-panel"],
      queryFn: async () => await listBesidePanel.read(),
    });
    const closeList = list.subscribe(() => undefined);
    const panel = renderPanel(client);
    const name = await screen.findByText(task.name);
    await act(async () => {
      fireEvent.click(name);
    });
    const field = screen.getByRole("textbox", { name: messages.common.name });
    await act(async () => {
      fireEvent.change(field, { target: { value: "File the appeal" } });
    });
    await act(async () => {
      fireEvent.blur(field);
    });
    await waitFor(() => expect(patches).toBe(1));
    if (reopened) {
      panel.unmount();
      renderPanel(client);
      await screen.findByRole("combobox", { name: messages.tasks.status });
    }
    await chooseStatus("done");
    held.resolve(null);
    if (statuses[0] === 200) {
      await waitFor(() => expect(listReads).toBeGreaterThan(1));
      const { queryKey } = taskDetailOptions({
        workspaceId: WORKSPACE,
        taskId: TASK,
        organizationId: ORGANIZATION,
      });
      await waitFor(() => expect(client.isFetching({ queryKey })).toBe(0));
      await act(async () => {});
    }
    listHeld.resolve(null);
    await waitFor(() => expect(client.isMutating()).toBe(0));
    closeList();
    expect(answered).toEqual([
      { field: "name", status: statuses[0] },
      { field: "status", status: statuses[1] },
    ]);
  },
);

const versionAt = (second: number) => `2026-01-04T10:00:0${second}.000Z`;

/** Answers each status save in turn; the task is read back only `reads` times. */
const serveStatusSaves = ({
  reads,
  hold,
}: {
  reads: number;
  hold: Promise<null>;
}) => {
  const sent: { status: string; expectedUpdatedAt: string }[] = [];
  let readCount = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname === `/v1/tasks/${WORKSPACE}` && request.method === "PATCH") {
        sent.push(
          v.parse(
            v.object({ status: v.string(), expectedUpdatedAt: v.string() }),
            await request.json(),
          ),
        );
        const updatedAt = versionAt(sent.length);
        await hold;
        return Response.json({ success: true, updatedAt });
      }
      if (pathname === `/v1/tasks/${WORKSPACE}/${TASK}` && readCount < reads) {
        readCount += 1;
        return Response.json({
          ...taskIn(TASK, "open"),
          updatedAt: versionAt(0),
        });
      }
      return Response.json({ message: "Unavailable" }, { status: 400 });
    },
    { preconnect: () => undefined },
  );
  return sent;
};

test("a status chosen before a change made elsewhere is drawn is sent on the version on screen", async () => {
  const sent = serveStatusSaves({ reads: 1, hold: Promise.resolve(null) });
  const client = signedInClient();
  renderPanel(client);
  const control = await screen.findByRole("combobox", {
    name: messages.tasks.status,
  });
  await act(async () => {
    fireEvent.mouseDown(control, { button: 0 });
  });
  const choice = await screen.findByRole("option", {
    name: messages.tasks.statusValues.done,
  });
  const { queryKey } = taskDetailOptions({
    workspaceId: WORKSPACE,
    taskId: TASK,
    organizationId: ORGANIZATION,
  });
  await act(async () => {
    fireEvent.pointerDown(choice, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(choice, { button: 0, pointerType: "mouse" });
    client.setQueryData(
      queryKey,
      (read) =>
        read && { ...read, status: "cancelled", updatedAt: versionAt(9) },
    );
    fireEvent.click(choice, { button: 0, detail: 1 });
  });
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent).toEqual([{ status: "done", expectedUpdatedAt: versionAt(0) }]);
  await waitFor(() => expect(client.isMutating()).toBe(0));
});

test.each([{ isClosed: false }, { isClosed: true }])(
  "Undo restores a completed task that was not read back (panel closed $isClosed)",
  async ({ isClosed }) => {
    const sent = serveStatusSaves({ reads: 1, hold: Promise.resolve(null) });
    const toasts = spyOn(stellaToast, "add");
    try {
      const client = signedInClient();
      const panel = renderPanel(client);
      await screen.findByRole("combobox", { name: messages.tasks.status });
      await chooseStatus("done");
      await waitFor(() => expect(client.isMutating()).toBe(0));
      const undo = toasts.mock.calls
        .map(([toast]) => toast)
        .find(({ title }) => title === messages.tasks.taskCompleted)?.action;
      if (isClosed) {
        panel.unmount();
      }
      render(
        <button onClick={undo?.onClick} type="button">
          {messages.common.undo}
        </button>,
      );
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: messages.common.undo }),
        );
      });
      await waitFor(() => expect(client.isMutating()).toBe(0));
      expect(sent).toEqual([
        { status: "done", expectedUpdatedAt: versionAt(0) },
        { status: "open", expectedUpdatedAt: versionAt(1) },
      ]);
    } finally {
      toasts.mockRestore();
    }
  },
);

test.each([
  { earlier: "none", offersUndo: true },
  { earlier: "under way", offersUndo: false },
  { earlier: "saved but not read back", offersUndo: false },
] as const)(
  "completing a task in a panel opened again offers Undo only from a status it knows (earlier save $earlier)",
  async ({ earlier, offersUndo }) => {
    const held = Promise.withResolvers<null>();
    const sent = serveStatusSaves({ reads: 1, hold: held.promise });
    const toasts = spyOn(stellaToast, "add");
    try {
      const client = signedInClient();
      const panel = renderPanel(client);
      await screen.findByRole("combobox", { name: messages.tasks.status });
      if (earlier !== "none") {
        await chooseStatus("cancelled");
        await waitFor(() => expect(sent).toHaveLength(1));
      }
      if (earlier === "saved but not read back") {
        held.resolve(null);
        await waitFor(() => expect(client.isMutating()).toBe(0));
      }
      panel.unmount();
      renderPanel(client);
      await screen.findByRole("combobox", { name: messages.tasks.status });
      await chooseStatus("done");
      held.resolve(null);
      await waitFor(() => expect(client.isMutating()).toBe(0));
      const completed = toasts.mock.calls
        .map(([toast]) => toast)
        .filter(({ title }) => title === messages.tasks.taskCompleted);
      expect(completed).toHaveLength(1);
      expect(completed[0]?.action !== undefined).toBe(offersUndo);
      expect(sent.at(-1)).toEqual({
        status: "done",
        expectedUpdatedAt: versionAt(sent.length - 1),
      });
    } finally {
      toasts.mockRestore();
    }
  },
);

test.each([
  {
    parent: { id: TASK, name: "Prepare the hearing", kind: "task" },
    reference: { type: "available", id: TASK },
    shown: "Prepare the hearing",
  },
  {
    parent: null,
    reference: { type: "unavailable" },
    shown: messages.tasks.noAccess,
  },
  { parent: null, reference: null, shown: null },
])(
  "a subtask names its parent: $shown",
  async ({ parent, reference, shown }) => {
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(new Request(input, init).url);
        if (pathname === `/v1/tasks/${WORKSPACE}/${OTHER_TASK}`) {
          return Response.json({
            ...taskIn(OTHER_TASK, "open"),
            parentId: parent?.id ?? null,
            parent,
            parentReference: reference,
          });
        }
        return await new Promise<Response>(() => {});
      },
      { preconnect: () => undefined },
    );
    renderPanel(signedInClient(), OTHER_TASK);
    await screen.findByRole("button", { name: messages.common.details });
    if (shown === null) {
      expect(screen.queryByText(messages.tasks.parentTask)).toBeNull();
      return;
    }
    screen.getByText(messages.tasks.parentTask);
    const value = screen.getByText(shown);
    if (parent === null) {
      expect(value.closest("button")).toBeNull();
      return;
    }
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: shown }));
    });
    expect(useInspectorTabsStore.getState().activeId).toBe(TASK);
  },
);

test("renaming an untitled child opens the name without assigning it", async () => {
  const child = {
    ...taskIn(OTHER_TASK, "open"),
    name: "",
    parentId: TASK,
    readOnly: false,
  };
  const writes: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (request.method !== "GET") {
        writes.push(pathname);
      }
      if (pathname === `/v1/tasks/${WORKSPACE}/${TASK}`) {
        return Response.json({ ...taskIn(TASK, "open"), children: [child] });
      }
      if (pathname === `/v1/tasks/${WORKSPACE}/${OTHER_TASK}`) {
        return Response.json(child);
      }
      return await new Promise<Response>(() => {});
    },
    { preconnect: () => undefined },
  );
  const client = signedInClient();
  const parent = renderPanel(client);
  const subtasks = await screen.findByRole("button", {
    name: `${messages.tasks.subtasks} (1)`,
  });
  await act(async () => {
    fireEvent.click(subtasks);
  });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.tasks.untitled }),
    );
  });
  parent.unmount();
  try {
    expect(useInspectorTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({ id: OTHER_TASK, isNew: false }),
    );
    renderPanel(client, OTHER_TASK);
    const input = await screen.findByRole("textbox", {
      name: messages.common.name,
    });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(writes).toEqual([]);
  } finally {
    cleanup();
    useInspectorTabsStore.getState().closeTab(OTHER_TASK);
  }
});

test("cancelling a task sends the reason even after Details closes", async () => {
  const writes: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "PATCH") {
        writes.push(await request.json());
        return Response.json({});
      }
      if (new URL(request.url).pathname === `/v1/tasks/${WORKSPACE}/${TASK}`) {
        return Response.json(taskIn(TASK, "open"));
      }
      return await new Promise<Response>(() => {});
    },
    { preconnect: () => undefined },
  );
  renderPanel(signedInClient());
  await openDetails();
  const reason = await screen.findByRole("textbox", {
    name: messages.tasks.delegationReason,
  });
  fireEvent.change(reason, { target: { value: "  Superseded  " } });
  await openDetails();
  expect(
    screen.queryByRole("textbox", { name: messages.tasks.delegationReason }),
  ).toBeNull();
  await chooseStatus("cancelled");
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({
    taskId: TASK,
    status: "cancelled",
    workflowReason: "Superseded",
  });
});

/** The Agenda's own row of the task, and the task as `read` answers it. */
const serveAgendaTask = ({
  taskAction,
  read,
}: {
  taskAction: "acknowledge" | "done";
  read: () => Promise<Response>;
}) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      if (pathname === "/v1/inbox/item") {
        return Response.json({
          item: {
            type: "task",
            id: TASK,
            workspaceId: WORKSPACE,
            matterName: "Lease",
            matterColor: null,
            title: "File the reply",
            updatedAt: "2026-01-03T09:00:00.000Z",
            isDeadline: false,
            signalKind: null,
            day: null,
            group: "no-date",
            reason: "yours",
            passedOnBy: null,
            finishable: true,
            outcome: null,
            snoozedUntil: null,
            cancelled: false,
            restoreStatus: null,
            taskAction,
            askedBy: null,
            with: null,
          },
        });
      }
      return pathname === `/v1/tasks/${WORKSPACE}/${TASK}`
        ? await read()
        : await new Promise<Response>(() => {});
    },
    { preconnect: () => undefined },
  );
};

test.each([
  { outcome: "read", showsRetry: false },
  { outcome: "failed", showsRetry: true },
])(
  "an Agenda task keeps one action bar while it loads and once it is $outcome",
  async ({ outcome, showsRetry }) => {
    const answer = Promise.withResolvers<Response>();
    serveAgendaTask({
      taskAction: "done",
      read: async () => await answer.promise,
    });
    useInspectorTabsStore.getState().openTask({
      taskId: TASK,
      workspaceId: WORKSPACE,
      agenda: { list: "needs-you", tab: "reused" },
    });
    try {
      renderPanel(signedInClient());
      const done = await screen.findByRole("button", {
        name: messages.common.done,
      });
      await act(async () => {
        answer.resolve(
          outcome === "read"
            ? Response.json(taskIn(TASK, "open"))
            : Response.json({ message: "Unavailable" }, { status: 400 }),
        );
        await answer.promise;
      });
      await waitFor(() =>
        expect(
          (screen.queryByRole("button", { name: messages.common.retry }) ??
            screen.queryByRole("heading", { name: "File the reply" })) !== null,
        ).toBe(true),
      );
      expect(
        screen.queryByRole("button", { name: messages.common.retry }) !== null,
      ).toBe(showsRetry);
      expect(done.isConnected).toBe(true);
    } finally {
      cleanup();
      useInspectorTabsStore.getState().closeTab(TASK);
    }
  },
);

test("work to acknowledge can be acknowledged once where the task cannot be read", async () => {
  serveAgendaTask({
    taskAction: "acknowledge",
    read: async () =>
      await Promise.resolve(
        Response.json({ message: "Unavailable" }, { status: 400 }),
      ),
  });
  useInspectorTabsStore.getState().openTask({
    taskId: TASK,
    workspaceId: WORKSPACE,
    agenda: { list: "needs-you", tab: "reused" },
  });
  try {
    renderPanel(signedInClient());
    expect(
      await screen.findAllByRole("button", {
        name: messages.tasks.acknowledge,
      }),
    ).toHaveLength(1);
  } finally {
    cleanup();
    useInspectorTabsStore.getState().closeTab(TASK);
  }
});

test("a task deleted elsewhere says so and still shows what was typed into it", async () => {
  const { dropDraftsOfMissingTabs, updateTabDraft } =
    await import("@/components/inspector/tab-drafts");
  let isDeleted = false;
  serveAgendaTask({
    taskAction: "done",
    read: async () =>
      await Promise.resolve(
        isDeleted
          ? Response.json({ message: "Not found" }, { status: 404 })
          : Response.json(taskIn(TASK, "open")),
      ),
  });
  useInspectorTabsStore
    .getState()
    .openTask({ taskId: TASK, workspaceId: WORKSPACE });
  updateTabDraft(TASK, {
    comment: {
      status: "typing",
      content: { body: "Ask the client first", mentions: [] },
    },
  });
  try {
    const client = signedInClient();
    renderPanel(client);
    await screen.findByRole("heading", { name: "File the reply" });
    isDeleted = true;
    await act(async () => {
      await client.invalidateQueries({
        queryKey: taskDetailOptions({
          organizationId: ORGANIZATION,
          taskId: TASK,
          workspaceId: WORKSPACE,
        }).queryKey,
      });
    });
    expect(await screen.findByText(messages.tasks.notFound)).toBeTruthy();
    expect(screen.getByText("Ask the client first")).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: messages.knowledge.agentSkills.textConflict.copyText,
      }),
    ).toBeTruthy();
    expect(useInspectorTabsStore.getState().tabs).toHaveLength(1);
  } finally {
    cleanup();
    dropDraftsOfMissingTabs(new Set());
    useInspectorTabsStore.getState().closeTab(TASK);
  }
});

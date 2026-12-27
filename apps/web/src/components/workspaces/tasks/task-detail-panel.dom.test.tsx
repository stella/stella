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
const { taskDetailOptions } = await import("@/lib/workspaces/queries/tasks");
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
  status: "open",
  priority: "none",
  listItemType: "task",
  dueDate: null,
  assignees: [],
  children: [],
  linksAsSource: [],
  linksAsTarget: [],
  flowReview: null,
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

const renderPanel = (client: InstanceType<typeof QueryClient>) =>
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
            <TaskDetailPanel taskId={TASK} workspaceId={WORKSPACE} />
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
      await screen.findByText(messages.tasks.hardDeadline);
      expect(screen.queryAllByText(messages.tasks.overdue)).toHaveLength(0);

      setSystemTime(new Date(afterMidnight));
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(screen.queryAllByText(messages.tasks.overdue)).toHaveLength(
        overdue,
      );
    } finally {
      zone.mockRestore();
      setSystemTime();
    }
  },
);

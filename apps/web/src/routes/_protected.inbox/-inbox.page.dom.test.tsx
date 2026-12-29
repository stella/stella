import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import {
  INBOX_GROUP,
  INBOX_ITEM_TYPE,
  INBOX_LIST,
  INBOX_REASON,
} from "@stll/api-contract/inbox";
import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
  SIGNAL_STATUS,
  SUGGESTION_KIND,
} from "@stll/api-contract/signals";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { InspectorTab } from "@/components/inspector/inspector-store-types";
import { AGENDA_TAB } from "@/features/inbox/agenda-origin";
import messages from "@/i18n/langs/en.json";
import type { InboxItem, InboxSignalDetail } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/inbox", width: 1280 });
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { stellaToast } = await import("@stll/ui/toast");
const { inboxCountOptions, inboxPageOptions, inboxSignalOptions } =
  await import("@/lib/inbox/queries");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { closeInspectorTabsForEntities, useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { inboxSignalTabId, isInboxSignalViewPayload } =
  await import("@/features/inbox/signal-inspector.logic");
const { SignalInspectorView } =
  await import("@/features/inbox/components/signal-inspector-view");
const { AgendaItemFooter } =
  await import("@/features/inbox/components/agenda-item-footer");
const { useAgendaPaneFocus } =
  await import("@/features/inbox/use-agenda-pane-focus");
const { TaskNameField } =
  await import("@/components/workspaces/tasks/task-name-field");
const {
  dropDraftsOfMissingTabs,
  endTabDraftLeave,
  tabDraft,
  useTabDraftLeave,
} = await import("@/components/inspector/tab-drafts");
const { isWindowLocalTab, reconcileSharedInspectorTabs } =
  await import("@/components/inspector/inspector-tabs-slice");
const { myWorkKeys } = await import("@/lib/workspaces/queries/my-work");
const { InboxPage } = await import("./-inbox.page");

const ORGANIZATION = "00000000-0000-7000-8000-00000000a001";
const USER = "00000000-0000-7000-8000-00000000a002";
const MATTER = "00000000-0000-4000-8000-00000000a003";
const TASK = "00000000-0000-4000-8000-00000000a004";
const REQUEST = "00000000-0000-4000-8000-00000000a005";
const NEXT_REQUEST = "00000000-0000-4000-8000-00000000a006";

const base = {
  workspaceId: toSafeId<"workspace">(MATTER),
  matterName: "Lease",
  matterColor: null,
  updatedAt: "2027-03-01T12:00:00.000Z",
  isDeadline: false,
  day: null,
  group: INBOX_GROUP.NO_DATE,
  reason: INBOX_REASON.YOURS,
  passedOnBy: null,
  finishable: true,
  outcome: null,
  snoozedUntil: null,
  cancelled: false,
  restoreStatus: null,
  with: null,
};
const task: InboxItem = {
  ...base,
  type: INBOX_ITEM_TYPE.TASK,
  id: TASK,
  title: "File the reply",
  signalKind: null,
  taskAction: "done",
  askedBy: null,
};
const requestRow = (id: string, title: string): InboxItem => ({
  ...base,
  type: INBOX_ITEM_TYPE.SIGNAL,
  id,
  title,
  signalKind: SIGNAL_KIND.REQUEST_SUBMITTED,
  taskAction: null,
  askedBy: "Alex Reviewer",
});
const waiting = [
  task,
  requestRow(REQUEST, "Answer the client"),
  requestRow(NEXT_REQUEST, "Check the annex"),
];

/** The proposed days; the last request has none. */
const DUE: Readonly<Record<string, string>> = { [REQUEST]: "2027-03-12" };

const signal = (id: string, title: string): InboxSignalDetail => ({
  id: toSafeId<"signal">(id),
  // The matter's link needs a router, which this page has none of.
  workspaceId: null,
  workspaceName: null,
  workspaceColor: null,
  kind: SIGNAL_KIND.REQUEST_SUBMITTED,
  origin: SIGNAL_KIND_ORIGIN[SIGNAL_KIND.REQUEST_SUBMITTED],
  scoutKey: SCOUT_KEY.MANUAL_REQUEST,
  severity: SIGNAL_SEVERITY.NOTICE,
  confidence: null,
  status: SIGNAL_STATUS.NEW,
  title,
  summary: title,
  subject: { type: "workspace", workspaceId: MATTER },
  evidence: {
    kind: SIGNAL_KIND.REQUEST_SUBMITTED,
    description: `${title}, please`,
    attachments: [],
  },
  suggestions: [
    {
      kind: SUGGESTION_KIND.CREATE_TASK,
      workspaceId: MATTER,
      name: title,
      dueAt: DUE[id] ?? null,
    },
  ],
  assigneeUserId: null,
  assigneeUserName: null,
  assigneeUserImage: null,
  createdByUserId: null,
  dismissReason: null,
  acceptedResult: null,
  snoozedUntil: null,
  resolvedAt: null,
  createdAt: "2027-03-01T12:00:00.000Z",
  updatedAt: "2027-03-01T12:00:00.000Z",
  waitsForComputerUntil: null,
});

/** The task name the server took last. */
let storedName: string | undefined;
const storeName = async (name: string): Promise<string | null> => {
  storedName = name;
  return await Promise.resolve(null);
};
/** How the server answers a new task name: why it was refused, or null. */
let answerRename = storeName;

/** The pane as the shell mounts it, over the signal view, task name and
 *  footer. */
const Inspector = () => {
  const { activeId, closeTab, tabs } = useInspectorTabsStore();
  const tab = tabs.find(({ id }) => id === activeId);
  const paneRef = useAgendaPaneFocus(tab);
  return (
    <div data-slot="inspector" ref={paneRef} tabIndex={-1}>
      {tab?.type === "view" && isInboxSignalViewPayload(tab.payload) && (
        <SignalInspectorView
          onClose={() => closeTab(tab.id)}
          onMoveToMain={() => undefined}
          tab={{ id: tab.id, label: tab.label, payload: tab.payload }}
        />
      )}
      {tab?.type === "task" && tab.agenda && (
        <>
          <TaskNameField
            autoEdit={false}
            key={tab.id}
            name={task.title}
            onRename={async (name) => await answerRename(name)}
            tabId={tab.id}
            updatedAt={task.updatedAt}
          />
          <AgendaItemFooter
            item={{ type: INBOX_ITEM_TYPE.TASK, id: tab.id }}
            list={tab.agenda.list}
          />
        </>
      )}
    </div>
  );
};

type Write = { method: string; path: string; body: unknown };

/** The page and the inspector over a server that keeps what is answered. */
const showAgenda = ({
  role = "owner",
  answer = 200,
  refusal = "refused",
  gone,
  listed = waiting.length,
}: {
  role?: "owner" | "external";
  answer?: number;
  refusal?: string;
  /** A signal that no longer exists. */
  gone?: string;
  /** How many of the waiting items the first page holds. */
  listed?: number;
} = {}) => {
  const writes: Write[] = [];
  let left = waiting;
  const page = () => ({
    items: left.slice(0, listed),
    limit: listed,
    nextCursor: null,
  });
  const counts = () => ({ needsYou: left.length, withOthers: 0, later: 0 });
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (request.method !== "GET") {
        writes.push({
          method: request.method,
          path: pathname,
          body: await request.json(),
        });
        if (answer !== 200) {
          return Response.json(
            { code: refusal, message: "Refused" },
            { status: answer },
          );
        }
        const answered = pathname.startsWith("/v1/tasks")
          ? TASK
          : pathname.split("/").at(3);
        left = left.filter(({ id }) => id !== answered);
        return Response.json({});
      }
      if (pathname === "/v1/inbox") {
        return Response.json(page());
      }
      if (pathname === "/v1/inbox/count") {
        return Response.json(counts());
      }
      if (pathname === "/v1/inbox/item") {
        const { searchParams } = new URL(request.url);
        const asked =
          searchParams.get("taskId") ?? searchParams.get("signalId");
        return Response.json({
          item: left.find(({ id }) => id === asked) ?? null,
        });
      }
      if (gone !== undefined && pathname.endsWith(gone)) {
        return Response.json(
          { code: "not_found", message: "Signal not found" },
          { status: 404 },
        );
      }
      const read = waiting.find(({ id }) => pathname.endsWith(id));
      return Response.json(read ? signal(read.id, read.title) : null);
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(roleOptions.queryKey, role);
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: ORGANIZATION,
      userId: USER,
    }),
    {
      timeZone: "UTC",
      declaredFeatureIds: [],
      deploymentFeatures: { legalLists: false, invoiceLinks: false },
      capabilities: {},
    },
  );
  client.setQueryData(
    inboxPageOptions(ORGANIZATION, USER, INBOX_LIST.NEEDS_YOU).queryKey,
    { pages: [page()], pageParams: [undefined] },
  );
  client.setQueryData(inboxCountOptions(ORGANIZATION, USER).queryKey, counts());
  for (const { id, title } of waiting.slice(1)) {
    client.setQueryData(
      inboxSignalOptions(ORGANIZATION, USER, id).queryKey,
      signal(id, title),
    );
  }
  const shell = (pane: "loaded" | "loading" | "phone") => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: USER,
              activeOrganizationId: ORGANIZATION,
              email: "member@example.test",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <InboxPage />
            {pane !== "loading" && <Inspector key={pane} />}
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(shell("loaded"));
  return {
    writes,
    client,
    /** The pane while its code loads, or in the other of its two shells. */
    showPane: (pane: Parameters<typeof shell>[0]) => rerender(shell(pane)),
    answerElsewhere: (answered: string) => {
      left = left.filter(({ id }) => id !== answered);
    },
  };
};

const list = () => {
  const rows = document.querySelector<HTMLElement>('[data-slot="inbox-rows"]');
  return within(rows ?? document.body);
};
const row = (name: string) => list().getByRole("button", { name });
const inspector = () => {
  const pane = document.querySelector<HTMLElement>('[data-slot="inspector"]');
  expect(pane).not.toBeNull();
  return within(pane ?? document.body);
};
const openTabs = () => useInspectorTabsStore.getState().tabs.length;

const reset = () => {
  cleanup();
  storedName = undefined;
  answerRename = storeName;
  endTabDraftLeave();
  dropDraftsOfMissingTabs(new Set());
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
  globalThis.fetch = originalFetch;
};
afterEach(reset);
afterAll(async () => await unregisterDomEnvironment());

test("a row opens in the inspector, stays marked and keeps its quick action", () => {
  showAgenda();
  const title = row("File the reply");
  fireEvent.click(title);
  expect(title.getAttribute("aria-expanded")).toBe("true");
  const line = title.closest("li");
  expect(
    line && within(line).getByRole("button", { name: "Done" }),
  ).toBeTruthy();
  expect(inspector().getByRole("button", { name: "Pass on" })).toBeTruthy();

  fireEvent.click(row("Answer the client"));
  expect(title.getAttribute("aria-expanded")).toBe("false");
  expect(openTabs()).toBe(1);
  expect(inspector().getByText("Answer the client, please")).toBeTruthy();
  expect(inspector().getByText("Alex Reviewer asks you")).toBeTruthy();
  for (const name of ["Accept", "Dismiss", "Pass on"]) {
    expect(inspector().getByRole("button", { name })).toBeTruthy();
  }
});

test("Escape in the inspector closes the item and returns to its row", () => {
  showAgenda();
  fireEvent.click(row("Answer the client"));
  const { activeElement } = document;
  expect(activeElement?.matches('[data-slot="inspector"]')).toBe(true);
  fireEvent.keyDown(activeElement ?? document.body, { key: "Escape" });
  expect(openTabs()).toBe(0);
  expect(document.activeElement).toBe(row("Answer the client"));
});

test("Escape in a field leaves the item open", () => {
  showAgenda();
  fireEvent.click(row("Answer the client"));
  const field = document.createElement("textarea");
  document.querySelector('[data-slot="inspector"]')?.append(field);
  fireEvent.keyDown(field, { key: "Escape" });
  expect(openTabs()).toBe(1);
  field.remove();
});

test("accepting a request sends its own date, closes it and opens no other", async () => {
  const { writes } = showAgenda();
  fireEvent.click(row("Answer the client"));
  fireEvent.click(inspector().getByRole("button", { name: "Accept" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Answer the client" }) === null,
    ).toBe(true),
  );
  expect(writes).toEqual([
    {
      method: "POST",
      path: `/v1/signals/${REQUEST}/acceptances`,
      body: {
        suggestionKind: SUGGESTION_KIND.CREATE_TASK,
        dueDate: "2027-03-12",
      },
    },
  ]);
  expect(openTabs()).toBe(0);
  expect(row("Check the annex").getAttribute("aria-expanded")).toBe("false");
  expect(row("File the reply")).toBeTruthy();
});

test("a refused answer keeps the item open", async () => {
  const { writes } = showAgenda({ answer: 409 });
  fireEvent.click(row("File the reply"));
  fireEvent.click(inspector().getByRole("button", { name: "Done" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  await waitFor(() =>
    expect(
      isDisabledControl(inspector().getByRole("button", { name: "Done" })),
    ).toBe(false),
  );
  expect(openTabs()).toBe(1);
  expect(row("File the reply").getAttribute("aria-expanded")).toBe("true");
});

test("an item answered from its row leaves another open item alone", async () => {
  showAgenda();
  fireEvent.click(row("Answer the client"));
  const line = row("File the reply").closest("li");
  fireEvent.click(
    within(line ?? document.body).getByRole("button", { name: "Done" }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "File the reply" }) === null,
    ).toBe(true),
  );
  expect(openTabs()).toBe(1);
  expect(row("Answer the client").getAttribute("aria-expanded")).toBe("true");
});

test("a member who may not decide sees the request without its actions", () => {
  showAgenda({ role: "external" });
  fireEvent.click(row("Answer the client"));
  expect(inspector().getByText("Answer the client, please")).toBeTruthy();
  for (const name of ["Accept", "Dismiss", "Pass on"]) {
    expect(inspector().queryByRole("button", { name })).toBeNull();
  }
});

test("an item with nothing to say or do leaves no strip", () => {
  showAgenda();
  act(() =>
    useInspectorTabsStore.getState().openTask({
      taskId: TASK,
      workspaceId: MATTER,
      agenda: { list: INBOX_LIST.WITH_OTHERS, tab: "reused" },
    }),
  );
  const footer = document.querySelector<HTMLElement>(
    '[data-slot="agenda-item-footer"]',
  );
  // An empty bar is not drawn (`empty:hidden`).
  expect(footer?.childNodes.length ?? 0).toBe(0);
});

test("the pane takes the focus once its code has loaded", () => {
  const { showPane } = showAgenda();
  showPane("loading");
  fireEvent.click(row("Answer the client"));
  expect(document.activeElement?.matches('[data-slot="inspector"]')).toBe(
    false,
  );
  showPane("loaded");
  expect(document.activeElement?.matches('[data-slot="inspector"]')).toBe(true);
});

test("an item beyond the first page keeps its actions after a reload", async () => {
  useInspectorTabsStore.getState().openTask({
    taskId: TASK,
    workspaceId: MATTER,
    agenda: { list: INBOX_LIST.NEEDS_YOU, tab: "reused" },
  });
  showAgenda({ listed: 0 });
  expect(screen.queryByRole("button", { name: "Check the annex" })).toBeNull();
  expect(await inspector().findByRole("button", { name: "Done" })).toBeTruthy();
});

test("the actions of an item answered elsewhere go once that is known", async () => {
  const { answerElsewhere, client } = showAgenda();
  fireEvent.click(row("File the reply"));
  expect(inspector().getByRole("button", { name: "Done" })).toBeTruthy();
  answerElsewhere(TASK);
  await client.invalidateQueries({ queryKey: myWorkKeys.all });
  await waitFor(() =>
    expect(inspector().queryByRole("button", { name: "Done" }) === null).toBe(
      true,
    ),
  );
  expect(openTabs()).toBe(1);
});

test("an answer refused because someone else gave one says so", async () => {
  showAgenda({ answer: 409, refusal: "signal_already_decided" });
  const toasts = spyOn(stellaToast, "add");
  try {
    fireEvent.click(row("Answer the client"));
    fireEvent.click(inspector().getByRole("button", { name: "Accept" }));
    await waitFor(() =>
      expect(
        toasts.mock.calls.some(
          ([toast]) =>
            toast.title === messages.inbox.personal.answeredElsewhere,
        ),
      ).toBe(true),
    );
  } finally {
    toasts.mockRestore();
  }
});

test.each([
  {
    refused: "a task that is gone",
    name: "File the reply",
    action: "Done",
    gone: TASK,
    says: messages.inbox.personal.answeredElsewhere,
  },
  {
    refused: "a request that is gone",
    name: "Answer the client",
    action: "Accept",
    gone: REQUEST,
    says: messages.inbox.personal.answeredElsewhere,
  },
  {
    refused: "a request whose matter is gone",
    name: "Answer the client",
    action: "Accept",
    gone: undefined,
    says: messages.inbox.personal.updateFailed,
  },
])(
  "an answer to $refused says what happened",
  async ({ name, action, gone, says }) => {
    showAgenda({
      answer: 404,
      refusal: "not_found",
      ...(gone === undefined ? {} : { gone }),
    });
    const toasts = spyOn(stellaToast, "add");
    try {
      fireEvent.click(row(name));
      fireEvent.click(inspector().getByRole("button", { name: action }));
      await waitFor(() => expect(toasts.mock.calls.length).toBe(1));
      expect(toasts.mock.calls.at(0)?.[0].title).toBe(says);
    } finally {
      toasts.mockRestore();
    }
  },
);

const reasonField = () =>
  screen.queryByRole("textbox", { name: messages.inbox.dismissReason });

/** Shows the reason field of the request in the inspector. */
const openReason = () => {
  if (reasonField() === null) {
    fireEvent.click(inspector().getByRole("button", { name: "Dismiss" }));
  }
  return screen.getByRole("textbox", { name: messages.inbox.dismissReason });
};

test("Escape closes an open popover before the item", async () => {
  showAgenda();
  fireEvent.click(row("Answer the client"));
  const trigger = inspector().getByRole("button", { name: "Dismiss" });
  fireEvent.click(trigger);
  expect(reasonField()).not.toBeNull();
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(openTabs()).toBe(1);
  await waitFor(() => expect(reasonField() === null).toBe(true));
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(openTabs()).toBe(0);
});

test("Escape leaves an item that holds unsaved text open and returns to its row", () => {
  showAgenda();
  fireEvent.click(row("Answer the client"));
  fireEvent.change(openReason(), { target: { value: "Handled by post" } });
  const trigger = inspector().getByRole("button", { name: "Dismiss" });
  fireEvent.keyDown(trigger, { key: "Escape" });
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(openTabs()).toBe(1);
  expect(document.activeElement).toBe(row("Answer the client"));
});

const ROWS = [
  { id: TASK, title: "File the reply" },
  { id: REQUEST, title: "Answer the client" },
  { id: NEXT_REQUEST, title: "Check the annex" },
] as const;

/** What is typed into the item in front, read back from the page. */
const typedInFront = () => {
  const name = inspector().queryByRole<HTMLInputElement>("textbox", {
    name: messages.common.name,
  });
  return name ? name.value : openReason().textContent;
};

/** The field the day of the request in front is typed into. */
const dayField = () =>
  inspector().getByRole<HTMLInputElement>("textbox", {
    name: messages.inbox.personal.optionalDate,
  });
const typeDay = (value: string) => {
  fireEvent.focus(dayField());
  fireEvent.change(dayField(), { target: { value } });
  fireEvent.blur(dayField());
};

/** The tabs as a window sends them that saw no typing: without the ones that
 *  stay in their own window. */
const asSeenElsewhere = (tabs: readonly InspectorTab[]): InspectorTab[] =>
  tabs
    .filter((tab) => !isWindowLocalTab(tab))
    .map((tab) =>
      tab.type === "task" && tab.agenda
        ? { ...tab, agenda: { ...tab.agenda, tab: AGENDA_TAB.REUSED } }
        : tab,
    );
const hearFromElsewhere = () => {
  const { getState, setState } = useInspectorTabsStore;
  act(() =>
    setState(
      reconcileSharedInspectorTabs(
        getState(),
        asSeenElsewhere(getState().tabs),
      ),
    ),
  );
};

/** Types over the name of the task in front. */
const typeName = (value: string) => {
  const edit = inspector().queryByRole("button", { name: "File the reply" });
  if (edit) {
    fireEvent.click(edit);
  }
  fireEvent.change(
    inspector().getByRole("textbox", { name: messages.common.name }),
    { target: { value } },
  );
};

test("a cleared day leaves nothing that keeps the tab", () => {
  showAgenda();
  fireEvent.click(row("Check the annex"));
  const tabId = inboxSignalTabId(NEXT_REQUEST);
  typeDay("2027-04-01");
  expect(tabDraft(tabId)?.dueDate).toBe("2027-04-01");
  typeDay("");
  expect(tabDraft(tabId)).toBeUndefined();
});

test("typed text keeps its tab whatever another window says of it", () => {
  showAgenda();
  fireEvent.click(row("File the reply"));
  typeName("reply to the claim");
  hearFromElsewhere();
  const tab = useInspectorTabsStore.getState().tabs.at(0);
  expect(tab?.type === "task" && tab.agenda?.tab).toBe(AGENDA_TAB.REUSED);
  fireEvent.click(row("Answer the client"));
  expect(openTabs()).toBe(2);
  expect(useTabDraftLeave.getState().type).toBe("idle");
});

test("a deleted task keeps its tab while something is typed into it", () => {
  showAgenda();
  fireEvent.click(row("File the reply"));
  typeName("reply to the claim");
  act(() => closeInspectorTabsForEntities([TASK]));
  expect(openTabs()).toBe(1);
  expect(typedInFront()).toBe("reply to the claim");
});

// Opening and typing come often, so that most sequences have text to lose.
const step = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ type: fc.constant("open"), row: fc.nat(2) }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("type"),
      text: fc.stringMatching(/^[a-z]{3,8}$/u),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      type: fc.constantFrom(
        "escape",
        "answer",
        "resize",
        "elsewhere",
        "refusedClose",
        "clearDay",
        "deleted",
      ),
    }),
  },
);

/** Text in the task, for what could take its tab to follow. */
const TYPED_TASK = [
  { type: "open", row: 0 },
  { type: "type", text: "reply" },
] as const;

test("text typed into an Agenda item stays reachable until it is sent", async () => {
  await assertProperty(
    "text typed into an Agenda item stays reachable until it is sent",
    fc.property(
      fc.array(step, { minLength: 1, maxLength: 12 }),
      async (steps) => {
        // Also after a failed run, for the smaller one tried next.
        reset();
        const { showPane } = showAgenda();
        const typed = new Map<string, string>();
        const store = useInspectorTabsStore;
        const front = () => {
          const { activeId, minimized } = store.getState();
          return minimized
            ? undefined
            : ROWS.find(({ id }) => activeId?.endsWith(id));
        };
        let pane: "loaded" | "phone" = "loaded";
        for (const next of steps) {
          const item = front();
          switch (next.type) {
            case "open": {
              const title = ROWS[next.row]?.title ?? "";
              const button = list().queryByRole("button", { name: title });
              if (button) {
                fireEvent.click(button);
              }
              break;
            }
            case "type": {
              if (item === undefined) {
                break;
              }
              if (item.id === TASK) {
                typeName(next.text);
              } else if (
                inspector().queryByRole("button", { name: "Dismiss" })
              ) {
                fireEvent.change(openReason(), {
                  target: { value: next.text },
                });
              } else {
                break;
              }
              typed.set(item.id, next.text);
              if (item.id === TASK) {
                storedName = undefined;
              }
              break;
            }
            case "escape":
              // In the name, Escape is how the reader takes the edit back.
              if (
                document.activeElement ===
                inspector().queryByRole("textbox", {
                  name: messages.common.name,
                })
              ) {
                typed.delete(TASK);
              }
              fireEvent.keyDown(document.activeElement ?? document.body, {
                key: "Escape",
              });
              break;
            case "answer": {
              const name = item?.id === TASK ? "Done" : "Accept";
              const button =
                item && inspector().queryByRole("button", { name });
              if (item && button) {
                fireEvent.click(button);
                await waitFor(() =>
                  expect(
                    inspector().queryByRole("button", { name }) === null ||
                      front() !== item,
                  ).toBe(true),
                );
                // The answer to a request makes a reason against it moot.
                if (item.id !== TASK) {
                  typed.delete(item.id);
                }
              }
              break;
            }
            case "resize":
              pane = pane === "loaded" ? "phone" : "loaded";
              showPane(pane);
              break;
            case "elsewhere":
              hearFromElsewhere();
              break;
            case "refusedClose": {
              const field =
                item?.id === TASK &&
                inspector().queryByRole("textbox", {
                  name: messages.common.name,
                });
              if (!field || !typed.has(TASK)) {
                break;
              }
              const answer = Promise.withResolvers<string | null>();
              answerRename = async () => await answer.promise;
              fireEvent.keyDown(field, { key: "Enter" });
              act(() => store.getState().closeTab(TASK));
              await act(async () => {
                answer.resolve("Changed meanwhile");
                await answer.promise;
              });
              answerRename = storeName;
              // The reader stays with the text the question was about.
              expect(useTabDraftLeave.getState().type).toBe("confirm");
              act(endTabDraftLeave);
              break;
            }
            case "clearDay":
              if (
                item?.id === NEXT_REQUEST &&
                inspector().queryByRole("button", { name: "Accept" })
              ) {
                typeDay("2027-04-01");
                typeDay("");
                expect(
                  tabDraft(inboxSignalTabId(item.id))?.dueDate,
                ).toBeUndefined();
              }
              break;
            case "deleted":
              act(() => closeInspectorTabsForEntities([TASK]));
              break;
            default:
              next satisfies never;
          }
          const ids = store.getState().tabs.map(({ id }) => id);
          expect(new Set(ids).size).toBe(ids.length);
        }
        // Nothing the reader did asked to close a tab, so nothing asks back.
        expect(useTabDraftLeave.getState().type).toBe("idle");
        for (const [id, text] of typed) {
          // Leaving the name saves it, and saved text is not lost.
          if (id === TASK && storedName === text) {
            continue;
          }
          const tab = store
            .getState()
            .tabs.find((open) => open.id.endsWith(id));
          expect(tab).toBeDefined();
          act(() =>
            store.setState({ activeId: tab?.id ?? null, minimized: false }),
          );
          expect(typedInFront()).toBe(text);
        }
      },
    ),
    {
      numRuns: 60,
      examples: [
        [[...TYPED_TASK, { type: "elsewhere" }, { type: "open", row: 1 }]],
        [
          [
            { type: "open", row: 1 },
            { type: "type", text: "reply" },
            { type: "elsewhere" },
          ],
        ],
        [[...TYPED_TASK, { type: "refusedClose" }]],
        [[...TYPED_TASK, { type: "deleted" }]],
      ],
    },
  );
}, 60_000); // timeout: each run mounts the page and answers over a fake server

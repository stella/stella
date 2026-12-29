import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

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
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import type { InboxItem, InboxSignalDetail } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/inbox", width: 1280 });
const originalFetch = globalThis.fetch;
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { inboxCountOptions, inboxPageOptions, inboxSignalOptions } =
  await import("@/lib/inbox/queries");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { isInboxSignalViewPayload } =
  await import("@/features/inbox/signal-inspector.logic");
const { SignalInspectorView } =
  await import("@/features/inbox/components/signal-inspector-view");
const { AgendaItemFooter } =
  await import("@/features/inbox/components/agenda-item-footer");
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
      dueAt: "2027-03-12",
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

/** The pane as the shell mounts it, over the signal view and task footer. */
const Inspector = () => {
  const { activeId, closeTab, tabs } = useInspectorTabsStore();
  const tab = tabs.find(({ id }) => id === activeId);
  return (
    <div data-slot="inspector" tabIndex={-1}>
      {tab?.type === "view" && isInboxSignalViewPayload(tab.payload) && (
        <SignalInspectorView
          onClose={() => closeTab(tab.id)}
          onMoveToMain={() => undefined}
          tab={{ id: tab.id, label: tab.label, payload: tab.payload }}
        />
      )}
      {tab?.type === "task" && tab.agenda && (
        <AgendaItemFooter
          item={{ type: INBOX_ITEM_TYPE.TASK, id: tab.id }}
          list={tab.agenda.list}
        />
      )}
    </div>
  );
};

type Write = { method: string; path: string; body: unknown };

/** The page and the inspector over a server that keeps what is answered. */
const showAgenda = ({
  role = "owner",
  answer = 200,
}: { role?: "owner" | "external"; answer?: number } = {}) => {
  const writes: Write[] = [];
  let left = waiting;
  const page = () => ({ items: left, limit: 50, nextCursor: null });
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
          return Response.json({ message: "Refused" }, { status: answer });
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
  render(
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
            <Inspector />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return writes;
};

const row = (name: string) => screen.getByRole("button", { name });
const inspector = () => {
  const pane = document.querySelector<HTMLElement>('[data-slot="inspector"]');
  expect(pane).not.toBeNull();
  return within(pane ?? document.body);
};
const openTabs = () => useInspectorTabsStore.getState().tabs.length;

afterEach(() => {
  cleanup();
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
  globalThis.fetch = originalFetch;
});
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
  const writes = showAgenda();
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
  const writes = showAgenda({ answer: 409 });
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

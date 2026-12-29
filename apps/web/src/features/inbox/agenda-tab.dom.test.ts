import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  INBOX_GROUP,
  INBOX_ITEM_TYPE,
  INBOX_LIST,
  INBOX_REASON,
} from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { InboxItem } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { isWindowLocalTab, reconcileSharedInspectorTabs } =
  await import("@/components/inspector/inspector-tabs-slice");
const { dropDraftsOfMissingTabs, updateTabDraft } =
  await import("@/components/inspector/tab-drafts");
const { closeAnsweredAgendaItem, dismissAgendaItem, openAgendaItem } =
  await import("@/features/inbox/agenda-tab");
const { inboxSignalTabId } =
  await import("@/features/inbox/signal-inspector.logic");

const MATTER = "00000000-0000-4000-8000-000000000502";

const item = (type: InboxItem["type"], id: string): InboxItem => ({
  type,
  id,
  workspaceId: toSafeId<"workspace">(MATTER),
  matterName: "Lease",
  matterColor: null,
  title: `Item ${id}`,
  updatedAt: "2027-03-01T12:00:00.000Z",
  isDeadline: false,
  signalKind: null,
  day: null,
  group: INBOX_GROUP.NO_DATE,
  reason: INBOX_REASON.YOURS,
  passedOnBy: null,
  finishable: true,
  outcome: null,
  snoozedUntil: null,
  cancelled: false,
  restoreStatus: null,
  taskAction: null,
  askedBy: null,
  with: null,
});
const first = item(INBOX_ITEM_TYPE.TASK, "task-1");
const second = item(INBOX_ITEM_TYPE.TASK, "task-2");
const request = item(INBOX_ITEM_TYPE.SIGNAL, "signal-1");

const store = () => useInspectorTabsStore.getState();
const open = (row: InboxItem, list: InboxList) =>
  openAgendaItem({ row, list, focus: "stays" });
const tabIds = () => store().tabs.map((tab) => tab.id);

afterEach(() => {
  dropDraftsOfMissingTabs(new Set());
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
});
afterAll(async () => await unregisterDomEnvironment());

const COMMENT = { body: "Ask the client first", mentions: [] };

test("a tab typed into is neither replaced, put away nor closed by an answer", () => {
  open(first, INBOX_LIST.NEEDS_YOU);
  updateTabDraft(first.id, { comment: COMMENT });
  expect(dismissAgendaItem(first)).toBe("stays");
  closeAnsweredAgendaItem({ item: first, returnToList: true });
  expect(store().minimized).toBe(false);
  open(second, INBOX_LIST.NEEDS_YOU);
  expect(tabIds()).toEqual([first.id, second.id]);

  // Sent, it is still the reader's own tab, and its answer closes it.
  updateTabDraft(first.id, { comment: undefined });
  open(request, INBOX_LIST.NEEDS_YOU);
  expect(tabIds()).toEqual([first.id, inboxSignalTabId(request.id)]);
  closeAnsweredAgendaItem({ item: first, returnToList: false });
  expect(tabIds()).toEqual([inboxSignalTabId(request.id)]);
});

test("closing a tab asks about its text, not about a chosen day", () => {
  open(request, INBOX_LIST.NEEDS_YOU);
  const id = inboxSignalTabId(request.id);
  updateTabDraft(id, { dueDate: "2027-03-12", dismissReason: "Done by post" });
  store().closeTab(id);
  expect(tabIds()).toEqual([id]);
  updateTabDraft(id, { dismissReason: undefined });
  store().closeTab(id);
  expect(tabIds()).toEqual([]);
});

test.each([
  { typed: "a due date", draft: { dueDate: "2027-03-12" } },
  { typed: "a reason", draft: { dismissReason: "Done by post" } },
])("a signal tab with $typed stays one tab through broadcasts", ({ draft }) => {
  useInspectorTabsStore
    .getState()
    .openTask({ taskId: "own-task", workspaceId: MATTER });
  open(request, INBOX_LIST.NEEDS_YOU);
  const id = inboxSignalTabId(request.id);
  updateTabDraft(id, draft);
  // What the other window sends: no tab that stays in its own window.
  const sent = store().tabs.filter((tab) => !isWindowLocalTab(tab));
  for (const _ of [1, 2]) {
    useInspectorTabsStore.setState(reconcileSharedInspectorTabs(store(), sent));
    expect(tabIds()).toEqual(["own-task", id]);
  }
});

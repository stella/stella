import { afterEach, expect, test } from "bun:test";

import {
  INBOX_GROUP,
  INBOX_ITEM_TYPE,
  INBOX_LIST,
  INBOX_REASON,
} from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";

import "@/components/inspector/inspector-persistence-references";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { getInspectorPersistenceReference } from "@/components/inspector/view-registry";
import {
  closeAnsweredAgendaItem,
  dismissAgendaItem,
  openAgendaItem,
} from "@/features/inbox/agenda-tab";
import { openAgendaItemKey } from "@/features/inbox/agenda-tab.logic";
import {
  INBOX_SIGNAL_VIEW,
  inboxSignalTabId,
} from "@/features/inbox/signal-inspector.logic";
import type { InboxItem } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";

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
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
});

test("going down the list keeps one tab, whatever the kind of item", () => {
  store().openMatter({ workspaceId: MATTER, label: "Lease" });
  for (const row of [first, second, request, first]) {
    open(row, INBOX_LIST.NEEDS_YOU);
    expect(tabIds()).toHaveLength(2);
    expect(openAgendaItemKey(store())).toBe([row.type, row.id].join(":"));
  }
  expect(tabIds()).toEqual([`matter:${MATTER}`, first.id]);
});

test("a tab opened elsewhere is neither replaced nor closed with its item", () => {
  store().openTask({
    taskId: first.id,
    workspaceId: MATTER,
    openedFrom: "list",
  });
  open(first, INBOX_LIST.NEEDS_YOU);
  const tab = store().tabs.at(0);
  expect(tab?.type === "task" && tab.openedFrom).toBe("list");
  closeAnsweredAgendaItem({ item: first, returnToList: true });
  expect(tabIds()).toEqual([first.id]);
  expect(store().minimized).toBe(false);

  open(second, INBOX_LIST.NEEDS_YOU);
  expect(tabIds()).toEqual([first.id, second.id]);
  open(first, INBOX_LIST.NEEDS_YOU);
  expect(tabIds()).toEqual([first.id]);

  dismissAgendaItem(first);
  expect(tabIds()).toEqual([first.id]);
  expect(openAgendaItemKey(store())).toBeNull();
});

test("opening the Agenda's task again elsewhere keeps its tab", () => {
  open(first, INBOX_LIST.DONE);
  store().openTask({ taskId: first.id, workspaceId: MATTER });
  open(second, INBOX_LIST.NEEDS_YOU);
  expect(tabIds()).toEqual([first.id, second.id]);
});

test("a tab put in a group by hand is kept", () => {
  open(first, INBOX_LIST.NEEDS_YOU);
  const group = store().createGroup({ name: "Hearing", color: "blue" });
  store().setTabGroup(first.id, group);
  open(second, INBOX_LIST.NEEDS_YOU);
  expect(tabIds()).toEqual([first.id, second.id]);
});

test("an answered item closes its own tab only", () => {
  store().openMatter({ workspaceId: MATTER, label: "Lease" });
  open(request, INBOX_LIST.NEEDS_YOU);
  closeAnsweredAgendaItem({ item: first, returnToList: true });
  expect(store().activeId).toBe(inboxSignalTabId(request.id));

  closeAnsweredAgendaItem({ item: request, returnToList: false });
  expect(tabIds()).toEqual([`matter:${MATTER}`]);
  expect(store().minimized).toBe(false);
});

test("on a phone an answered item uncovers the list, not another tab", () => {
  store().openMatter({ workspaceId: MATTER, label: "Lease" });
  open(first, INBOX_LIST.NEEDS_YOU);
  closeAnsweredAgendaItem({ item: first, returnToList: true });
  expect(store().minimized).toBe(true);
});

test("a reloaded request still knows the list it was opened from", () => {
  open(request, INBOX_LIST.LATER);
  const tab = store().tabs.at(0);
  const payload = tab?.type === "view" ? tab.payload : undefined;
  const persistence = getInspectorPersistenceReference(INBOX_SIGNAL_VIEW);
  expect(persistence?.validate(payload)).toBe(true);
  expect(persistence?.project(payload)).toEqual(payload);
  expect(
    persistence?.validate({
      signalId: request.id,
      agenda: { list: "everything", tab: "reused" },
    }),
  ).toBe(false);
});

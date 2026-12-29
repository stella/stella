import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  INBOX_GROUP,
  INBOX_ITEM_TYPE,
  INBOX_LIST,
  INBOX_REASON,
} from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { InspectorTab } from "@/components/inspector/inspector-store-types";
import { AGENDA_TAB } from "@/features/inbox/agenda-origin";
import type { InboxItem } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { closeInspectorTabsForEntities, useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { isWindowLocalTab, reconcileSharedInspectorTabs } =
  await import("@/components/inspector/inspector-tabs-slice");
const {
  dropDraftsOfMissingTabs,
  endTabDraftLeave,
  tabDraft,
  updateTabDraft,
  useTabDraftLeave,
} = await import("@/components/inspector/tab-drafts");
const { closeAnsweredAgendaItem, dismissAgendaItem, openAgendaItem } =
  await import("@/features/inbox/agenda-tab");
const { agendaItemTabId, dueDateDraft } =
  await import("@/features/inbox/agenda-tab.logic");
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

const reset = () => {
  endTabDraftLeave();
  dropDraftsOfMissingTabs(new Set());
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
};
afterEach(reset);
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

/** The tabs as a window sends them that saw no typing: without the ones that
 *  stay in their own window. */
const asSentElsewhere = (tabs: readonly InspectorTab[]): InspectorTab[] =>
  tabs
    .filter((tab) => !isWindowLocalTab(tab))
    .map((tab) =>
      tab.type === "task" && tab.agenda
        ? { ...tab, agenda: { ...tab.agenda, tab: AGENDA_TAB.REUSED } }
        : tab,
    );

const ROWS = [first, second, request] as const;
/** The item on screen in the inspector. */
const front = () => {
  const { activeId, minimized } = store();
  return minimized
    ? undefined
    : ROWS.find((row) => agendaItemTabId(row) === activeId);
};
const TYPED_AT = "2027-03-01T12:00:00.000Z";
/** What was typed into a task's name or a request's reason. */
const textIn = (tabId: string) =>
  tabDraft(tabId)?.name?.text ?? tabDraft(tabId)?.dismissReason;

const step = fc.oneof(
  fc.record({ type: fc.constant("open"), row: fc.nat(ROWS.length - 1) }),
  fc.record({
    type: fc.constant("type"),
    text: fc.stringMatching(/^[a-z]{3,8}$/u),
  }),
  fc.record({
    type: fc.constantFrom(
      "escape",
      "answer",
      "elsewhere",
      "refusedClose",
      "clearDay",
      "deleted",
    ),
  }),
);

/** Text in a task, for what could take its tab to follow. */
const TYPED_TASK = [
  { type: "open", row: 0 },
  { type: "type", text: "reply" },
] as const;
const TYPED_REQUEST = [
  { type: "open", row: 2 },
  { type: "type", text: "reply" },
] as const;

test("text typed into an Agenda item stays reachable until it is sent", async () => {
  await assertProperty(
    "text typed into an Agenda item stays reachable until it is sent",
    fc.property(fc.array(step, { minLength: 1, maxLength: 16 }), (steps) => {
      // Also after a failed run, for the smaller one tried next.
      reset();
      const typed = new Map<string, string>();
      for (const next of steps) {
        const shown = front();
        const id = shown && agendaItemTabId(shown);
        const isTask = shown?.type === INBOX_ITEM_TYPE.TASK;
        switch (next.type) {
          case "open":
            open(ROWS[next.row] ?? first, INBOX_LIST.NEEDS_YOU);
            break;
          case "type":
            if (id !== undefined) {
              updateTabDraft(
                id,
                isTask
                  ? {
                      name: {
                        status: "typing",
                        text: next.text,
                        updatedAt: TYPED_AT,
                      },
                    }
                  : { dismissReason: next.text },
              );
              typed.set(id, next.text);
            }
            break;
          case "escape":
            if (shown) {
              dismissAgendaItem(shown);
            }
            break;
          case "answer":
            if (shown && id !== undefined) {
              // The answer to a request makes a reason against it moot.
              if (!isTask) {
                updateTabDraft(id, {
                  dueDate: undefined,
                  dismissReason: undefined,
                });
                typed.delete(id);
              }
              closeAnsweredAgendaItem({ item: shown, returnToList: false });
            }
            break;
          case "elsewhere":
            useInspectorTabsStore.setState(
              reconcileSharedInspectorTabs(
                store(),
                asSentElsewhere(store().tabs),
              ),
            );
            break;
          case "refusedClose": {
            const name = id === undefined ? undefined : tabDraft(id)?.name;
            if (id === undefined || name === undefined) {
              break;
            }
            updateTabDraft(id, { name: { ...name, status: "saving" } });
            store().closeTab(id);
            expect(useTabDraftLeave.getState().type).toBe("confirm");
            updateTabDraft(id, { name });
            endTabDraftLeave();
            break;
          }
          case "clearDay":
            if (id !== undefined && !isTask) {
              const proposed = null;
              updateTabDraft(id, dueDateDraft({ day: "2027-04-01", proposed }));
              updateTabDraft(id, dueDateDraft({ day: null, proposed }));
              // With nothing else unsaved, nothing keeps the tab.
              expect(tabDraft(id) !== undefined).toBe(typed.has(id));
            }
            break;
          case "deleted":
            closeInspectorTabsForEntities([first.id]);
            break;
          default:
            next satisfies never;
        }
        const ids = tabIds();
        expect(new Set(ids).size).toBe(ids.length);
        // Nothing the reader did asked to close a tab, so nothing asks back.
        expect(useTabDraftLeave.getState().type).toBe("idle");
        for (const [tabId, text] of typed) {
          expect(ids).toContain(tabId);
          expect(textIn(tabId)).toBe(text);
        }
      }
    }),
    {
      numRuns: 300,
      examples: [
        [[...TYPED_TASK, { type: "elsewhere" }, { type: "open", row: 1 }]],
        [[...TYPED_REQUEST, { type: "elsewhere" }, { type: "elsewhere" }]],
        [[...TYPED_TASK, { type: "refusedClose" }]],
        [[...TYPED_TASK, { type: "deleted" }]],
        [[{ type: "open", row: 2 }, { type: "clearDay" }]],
      ],
    },
  );
});

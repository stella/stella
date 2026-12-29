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
import type { NameDraft } from "@/components/inspector/tab-drafts";
import { AGENDA_TAB } from "@/features/inbox/agenda-origin";
import type { InboxItem } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { closeInspectorTabsForEntities, useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { isWindowLocalTab, reconcileSharedInspectorTabs } =
  await import("@/components/inspector/inspector-tabs-slice");
const {
  discardTabDraft,
  dropDraftsOfMissingTabs,
  endSavedTabDraft,
  endTabDraftLeave,
  tabDraft,
  updateTabDraft,
  useTabDraftLeave,
} = await import("@/components/inspector/tab-drafts");
const { tabCommentDraft, tabCommentEditDraft } =
  await import("@/components/inspector/tab-comment-drafts");
const { closeAnsweredAgendaItem, dismissAgendaItem, openAgendaItem } =
  await import("@/features/inbox/agenda-tab");
const { agendaItemTabId, keepDueDate } =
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

const COMMENT = {
  status: "typing",
  content: { body: "Ask the client first", mentions: [] },
} as const;

test("a tab typed into is neither replaced, put away nor closed by an answer", () => {
  open(first, INBOX_LIST.NEEDS_YOU);
  updateTabDraft(first.id, { comment: COMMENT });
  expect(dismissAgendaItem(first)).toBe("stays");
  closeAnsweredAgendaItem({ item: first, returnToList: true });
  expect(store().minimized).toBe(false);
  open(second, INBOX_LIST.NEEDS_YOU);
  expect(tabIds()).toEqual([first.id, second.id]);

  // Sent, it is still the reader's own tab, and its answer closes it.
  endSavedTabDraft(first.id, { comment: COMMENT });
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
  discardTabDraft(id, "dismissReason");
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
const EDITED = "comment-1";
/** How each field of a tab keeps what is typed into it. */
const typeInto = {
  name: (tabId: string, text: string) =>
    updateTabDraft(tabId, {
      name: { status: "typing", text, updatedAt: TYPED_AT },
    }),
  comment: (tabId: string, text: string) =>
    tabCommentDraft(tabId).keep({ body: text, mentions: [] }),
  commentEdits: (tabId: string, text: string) =>
    tabCommentEditDraft(tabId, EDITED).keep({ body: text, mentions: [] }),
  workflowReason: (tabId: string, text: string) =>
    updateTabDraft(tabId, { workflowReason: { text } }),
  dismissReason: (tabId: string, text: string) =>
    updateTabDraft(tabId, { dismissReason: text }),
};
type Field = keyof typeof typeInto;
/** The rest is the one field of a request. */
type TaskField = Exclude<Field, "dismissReason">;

const textIn = (tabId: string, field: Field) => {
  const draft = tabDraft(tabId);
  return {
    name: draft?.name?.text,
    comment: draft?.comment?.content.body,
    commentEdits: draft?.commentEdits?.[EDITED]?.content.body,
    workflowReason: draft?.workflowReason?.text,
    dismissReason: draft?.dismissReason,
  }[field];
};

const step = fc.oneof(
  fc.record({ type: fc.constant("open"), row: fc.nat(ROWS.length - 1) }),
  fc.record({
    type: fc.constant("type"),
    field: fc.constantFrom<TaskField>(
      "name",
      "comment",
      "commentEdits",
      "workflowReason",
    ),
    text: fc.stringMatching(/^[a-z]{3,8}$/u),
  }),
  fc.record({
    type: fc.constantFrom(
      "escape",
      "send",
      "saved",
      "refused",
      "elsewhere",
      "refusedClose",
      "clearDay",
      "deleted",
    ),
  }),
);

type Answer = "saved" | "refused";
type Typed = { tabId: string; field: Field; text: string };
type Save = {
  row: InboxItem;
  settle: (answer: Answer) => void;
  typed: readonly Typed[];
};

/** Sends what a tab holds and is not on its way, as its fields do. */
const sendDraft = (tabId: string) => {
  const { name, comment, commentEdits, workflowReason, dismissReason } =
    tabDraft(tabId) ?? {};
  const edit = commentEdits?.[EDITED];
  const fields = new Set<Field>(["workflowReason", "dismissReason"]);
  const settles: ((answer: Answer) => void)[] = [
    (answer) => {
      if (answer === "saved") {
        endSavedTabDraft(tabId, { workflowReason, dismissReason });
      }
    },
  ];
  if (name?.status === "typing") {
    const sent: NameDraft = { ...name, status: "saving" };
    updateTabDraft(tabId, { name: sent });
    fields.add("name");
    settles.push((answer) => {
      if (answer === "saved") {
        endSavedTabDraft(tabId, { name: sent });
      } else if (tabDraft(tabId)?.name === sent) {
        updateTabDraft(tabId, { name });
      }
    });
  }
  if (comment?.status === "typing") {
    fields.add("comment");
    settles.push(tabCommentDraft(tabId).send(comment.content));
  }
  if (edit?.status === "typing") {
    fields.add("commentEdits");
    settles.push(tabCommentEditDraft(tabId, EDITED).send(edit.content));
  }
  return {
    fields,
    settle: (answer: Answer) => {
      for (const settle of settles) {
        settle(answer);
      }
    },
  };
};
/** Whether typing the same words again leaves nothing new to send. */
const isSameWhenRetyped = (field: Field) =>
  field !== "name" && field !== "workflowReason";

const OPEN_TASK = { type: "open", row: 0 } as const;
const OPEN_OTHER = { type: "open", row: 1 } as const;
const OPEN_REQUEST = { type: "open", row: 2 } as const;
const typing = (field: TaskField, text: string) =>
  ({ type: "type", field, text }) as const;
/** Text in a task, for what could take its tab to follow. A request has one
 *  field, so what is typed there is its reason. */
const TYPED_TASK = [OPEN_TASK, typing("name", "reply")] as const;
const TYPED_REQUEST = [OPEN_REQUEST, typing("name", "reply")] as const;

test("text typed into an Agenda item stays reachable until it is sent", async () => {
  await assertProperty(
    "text typed into an Agenda item stays reachable until it is sent",
    fc.property(fc.array(step, { minLength: 1, maxLength: 16 }), (steps) => {
      // Also after a failed run, for the smaller one tried next.
      reset();
      const typed = new Map<string, Typed>();
      const saves: Save[] = [];
      const typedIn = (tabId: string) =>
        [...typed.values()].filter((entry) => entry.tabId === tabId);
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
              const field = isTask ? next.field : "dismissReason";
              typeInto[field](id, next.text);
              typed.set(`${id}/${field}`, {
                tabId: id,
                field,
                text: next.text,
              });
            }
            break;
          case "escape":
            if (shown) {
              dismissAgendaItem(shown);
            }
            break;
          case "send": {
            if (!shown || id === undefined) {
              break;
            }
            const { fields, settle } = sendDraft(id);
            saves.push({
              row: shown,
              settle,
              typed: typedIn(id).filter(({ field }) => fields.has(field)),
            });
            break;
          }
          // By now another item may be in front, or the same one again with
          // more typed into it.
          case "saved": {
            const save = saves.shift();
            if (save === undefined) {
              break;
            }
            save.settle("saved");
            closeAnsweredAgendaItem({ item: save.row, returnToList: false });
            for (const entry of save.typed) {
              const key = `${entry.tabId}/${entry.field}`;
              const latest = typed.get(key);
              if (
                latest === entry ||
                (isSameWhenRetyped(entry.field) && latest?.text === entry.text)
              ) {
                typed.delete(key);
              }
            }
            break;
          }
          case "refused":
            saves.shift()?.settle("refused");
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
              keepDueDate({ tabId: id, day: "2027-04-01", proposed });
              keepDueDate({ tabId: id, day: null, proposed });
              // With nothing else unsaved, nothing keeps the tab.
              expect(tabDraft(id) !== undefined).toBe(typedIn(id).length > 0);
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
        for (const { tabId, field, text } of typed.values()) {
          expect(ids).toContain(tabId);
          expect(textIn(tabId, field)).toBe(text);
        }
        // What was sent and not typed over is no longer unsaved, and with
        // every send answered nothing waits for one.
        for (const tabId of ids) {
          const { name, comment, commentEdits } = tabDraft(tabId) ?? {};
          const statuses = [name, comment, commentEdits?.[EDITED]].map(
            (held) => held?.status,
          );
          expect(saves.length === 0 && statuses.includes("saving")).toBe(false);
          expect(tabDraft(tabId) !== undefined).toBe(typedIn(tabId).length > 0);
        }
      }
    }),
    {
      numRuns: 300,
      examples: [
        [[...TYPED_TASK, { type: "elsewhere" }, OPEN_OTHER]],
        [[...TYPED_REQUEST, { type: "elsewhere" }, { type: "elsewhere" }]],
        [[...TYPED_TASK, { type: "refusedClose" }]],
        [[...TYPED_TASK, { type: "deleted" }]],
        [[OPEN_REQUEST, { type: "clearDay" }]],
        // Typed while a save is pending.
        [
          [
            ...TYPED_REQUEST,
            { type: "send" },
            typing("name", "newer"),
            { type: "saved" },
            OPEN_OTHER,
          ],
        ],
        // A save that finishes after its panel left the page and came back.
        [
          [
            OPEN_TASK,
            typing("name", "reply"),
            { type: "send" },
            OPEN_OTHER,
            OPEN_TASK,
            typing("name", "newer"),
            { type: "saved" },
            OPEN_OTHER,
          ],
        ],
        [
          [
            OPEN_TASK,
            typing("comment", "reply"),
            { type: "send" },
            OPEN_OTHER,
            OPEN_TASK,
            typing("comment", "newer"),
            { type: "saved" },
            OPEN_OTHER,
          ],
        ],
        [
          [
            OPEN_TASK,
            typing("commentEdits", "reply"),
            { type: "send" },
            OPEN_OTHER,
            OPEN_TASK,
            typing("commentEdits", "newer"),
            { type: "saved" },
            OPEN_OTHER,
          ],
        ],
        [
          [
            OPEN_TASK,
            typing("workflowReason", "reply"),
            { type: "send" },
            OPEN_OTHER,
            OPEN_TASK,
            typing("workflowReason", "newer"),
            { type: "saved" },
            OPEN_OTHER,
          ],
        ],
      ],
    },
  );
});

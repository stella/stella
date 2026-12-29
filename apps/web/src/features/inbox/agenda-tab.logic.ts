import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";

import type { InspectorTab } from "@/components/inspector/inspector-store-types";
import {
  discardTabDraft,
  hasTabDraft,
  updateTabDraft,
} from "@/components/inspector/tab-drafts";
import { AGENDA_TAB } from "@/features/inbox/agenda-origin";
import type { AgendaOrigin } from "@/features/inbox/agenda-origin";
import {
  INBOX_SIGNAL_VIEW,
  inboxSignalTabId,
  isInboxSignalViewPayload,
} from "@/features/inbox/signal-inspector.logic";
import type { InboxItem } from "@/lib/inbox/queries";

export type AgendaItemRef = Pick<InboxItem, "id" | "type">;

export const agendaItemKey = ({ id, type }: AgendaItemRef) =>
  [type, id].join(":");

export const agendaItemTabId = ({ id, type }: AgendaItemRef) =>
  type === INBOX_ITEM_TYPE.TASK ? id : inboxSignalTabId(id);

export const agendaOriginOf = (tab: InspectorTab): AgendaOrigin | undefined => {
  if (tab.type === "task") {
    return tab.agenda;
  }
  return tab.type === "view" &&
    tab.viewType === INBOX_SIGNAL_VIEW &&
    isInboxSignalViewPayload(tab.payload)
    ? tab.payload.agenda
    : undefined;
};

type KeepDueDateArgs = {
  tabId: string;
  /** The day in the field; null once it was cleared. */
  day: string | null;
  proposed: string | null;
};

/** Keeps a chosen day; one that changes nothing leaves nothing unsaved. */
export const keepDueDate = ({ tabId, day, proposed }: KeepDueDateArgs) =>
  day === null || day === proposed
    ? discardTabDraft(tabId, "dueDate")
    : updateTabDraft(tabId, { dueDate: day });

type AgendaTabsState = {
  tabs: readonly InspectorTab[];
  groupAssignments: Readonly<Record<string, string | null>>;
};

/** The tabs the next opened item takes the place of. Putting a tab in a group
 *  by hand keeps it, and so does unsaved input in this window: a tab list from
 *  another window can still call the tab reused. */
export const reusedAgendaTabIds = ({
  tabs,
  groupAssignments,
}: AgendaTabsState): string[] =>
  tabs
    .filter(
      (tab) =>
        agendaOriginOf(tab)?.tab === AGENDA_TAB.REUSED &&
        !Object.hasOwn(groupAssignments, tab.id) &&
        !hasTabDraft(tab.id),
    )
    .map((tab) => tab.id);

const typedOrigin = ({ list }: AgendaOrigin): AgendaOrigin => ({
  list,
  tab: AGENDA_TAB.TYPED,
});

/** The tabs with those the Agenda opened and the reader typed into kept from
 *  reuse; the same array when none changes. */
export const keepTypedAgendaTabs = (
  tabs: InspectorTab[],
  typedInto: ReadonlySet<string>,
): InspectorTab[] => {
  const isKept = (tab: InspectorTab) =>
    typedInto.has(tab.id) && agendaOriginOf(tab)?.tab === AGENDA_TAB.REUSED;
  if (!tabs.some(isKept)) {
    return tabs;
  }
  return tabs.map((tab) => {
    const origin = isKept(tab) ? agendaOriginOf(tab) : undefined;
    if (origin === undefined) {
      return tab;
    }
    if (tab.type === "task") {
      return { ...tab, agenda: typedOrigin(origin) };
    }
    return tab.type === "view" && isInboxSignalViewPayload(tab.payload)
      ? {
          ...tab,
          payload: {
            signalId: tab.payload.signalId,
            agenda: typedOrigin(origin),
          },
        }
      : tab;
  });
};

type InspectorFrontState = {
  tabs: readonly InspectorTab[];
  activeId: string | null;
  minimized: boolean;
};

const frontTab = ({ tabs, activeId, minimized }: InspectorFrontState) =>
  minimized ? undefined : tabs.find((tab) => tab.id === activeId);

const agendaItemOf = (tab: InspectorTab | undefined): AgendaItemRef | null => {
  if (tab?.type === "task") {
    return { type: INBOX_ITEM_TYPE.TASK, id: tab.id };
  }
  return tab?.type === "view" &&
    tab.viewType === INBOX_SIGNAL_VIEW &&
    isInboxSignalViewPayload(tab.payload)
    ? { type: INBOX_ITEM_TYPE.SIGNAL, id: tab.payload.signalId }
    : null;
};

/** The key of the Agenda item on screen in the inspector, however its tab was
 *  opened; null when the pane is folded or shows something else. */
export const openAgendaItemKey = (
  state: InspectorFrontState,
): string | null => {
  const item = agendaItemOf(frontTab(state));
  return item && agendaItemKey(item);
};

/** The item on screen in a tab the Agenda opened, whether or not a list still
 *  shows it. */
export const itemOpenedFromAgenda = (
  state: InspectorFrontState,
): AgendaItemRef | null => {
  const front = frontTab(state);
  return front && agendaOriginOf(front) ? agendaItemOf(front) : null;
};

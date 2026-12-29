import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { AGENDA_TAB } from "@/features/inbox/agenda-origin";
import {
  agendaItemTabId,
  agendaOriginOf,
  reusedAgendaTabIds,
} from "@/features/inbox/agenda-tab.logic";
import type { AgendaItemRef } from "@/features/inbox/agenda-tab.logic";
import { INBOX_SIGNAL_VIEW } from "@/features/inbox/signal-inspector.logic";
import type { InboxItem } from "@/lib/inbox/queries";

/** Opens an Agenda item in the inspector, in place of the one before it. */
export const openAgendaItem = (row: InboxItem, list: InboxList): void => {
  const store = useInspectorTabsStore.getState();
  const id = agendaItemTabId(row);
  const existing = store.tabs.find((tab) => tab.id === id);
  const agenda = {
    list,
    tab:
      existing === undefined ||
      agendaOriginOf(existing)?.tab === AGENDA_TAB.REUSED
        ? AGENDA_TAB.REUSED
        : AGENDA_TAB.KEPT,
  };
  const replaced = reusedAgendaTabIds(store).filter((tabId) => tabId !== id);
  if (row.type === INBOX_ITEM_TYPE.SIGNAL) {
    store.openView({
      type: INBOX_SIGNAL_VIEW,
      id,
      label: row.title,
      payload: { signalId: row.id, agenda },
    });
  } else if (row.workspaceId) {
    store.openTask({
      taskId: row.id,
      workspaceId: row.workspaceId,
      label: row.title,
      agenda,
      ...(existing?.type === "task" && existing.openedFrom
        ? { openedFrom: existing.openedFrom }
        : {}),
    });
  } else {
    return;
  }
  for (const tabId of replaced) {
    store.closeTab(tabId);
  }
};

/** Puts an item away: the Agenda's own tab closes, any other only folds. */
export const dismissAgendaItem = (item: AgendaItemRef): void => {
  const store = useInspectorTabsStore.getState();
  const id = agendaItemTabId(item);
  if (reusedAgendaTabIds(store).includes(id)) {
    store.closeTab(id);
    return;
  }
  store.setMinimized(true);
};

type CloseAnsweredAgendaItemArgs = {
  item: AgendaItemRef;
  /** On a phone the inspector covers the list, so the next tab would too. */
  returnToList: boolean;
};

/** Closes the Agenda's own tab of an item the reader has just answered. */
export const closeAnsweredAgendaItem = ({
  item,
  returnToList,
}: CloseAnsweredAgendaItemArgs): void => {
  const store = useInspectorTabsStore.getState();
  const id = agendaItemTabId(item);
  if (!reusedAgendaTabIds(store).includes(id)) {
    return;
  }
  const wasInFront = store.activeId === id;
  store.closeTab(id);
  if (returnToList && wasInFront) {
    store.setMinimized(true);
  }
};

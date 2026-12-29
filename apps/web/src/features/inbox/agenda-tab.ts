import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";

import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { hasTabDraft } from "@/components/inspector/tab-drafts";
import { AGENDA_TAB } from "@/features/inbox/agenda-origin";
import {
  agendaItemTabId,
  agendaOriginOf,
  reusedAgendaTabIds,
} from "@/features/inbox/agenda-tab.logic";
import type { AgendaItemRef } from "@/features/inbox/agenda-tab.logic";
import { INBOX_SIGNAL_VIEW } from "@/features/inbox/signal-inspector.logic";
import type { InboxItem } from "@/lib/inbox/queries";

type OpenAgendaItemOptions = {
  row: InboxItem;
  list: InboxList;
  /** `inspector`: the pane takes the focus, once its code has loaded. */
  focus: "inspector" | "stays";
};

/** Opens an Agenda item in the inspector, in place of the one before it. */
export const openAgendaItem = ({
  row,
  list,
  focus,
}: OpenAgendaItemOptions): void => {
  const store = useInspectorTabsStore.getState();
  const id = agendaItemTabId(row);
  const existing = store.tabs.find((tab) => tab.id === id);
  const agenda = {
    list,
    tab:
      existing === undefined
        ? AGENDA_TAB.REUSED
        : (agendaOriginOf(existing)?.tab ?? AGENDA_TAB.KEPT),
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
  if (focus === "inspector") {
    useInspectorCommandStore.getState().requestComposerFocus(id);
  }
};

/**
 * Puts an item away: the Agenda's own tab closes and any other only folds.
 * One that holds unsaved input stays where it is.
 */
export const dismissAgendaItem = (item: AgendaItemRef): "away" | "stays" => {
  const store = useInspectorTabsStore.getState();
  const id = agendaItemTabId(item);
  if (hasTabDraft(id)) {
    return "stays";
  }
  if (reusedAgendaTabIds(store).includes(id)) {
    store.closeTab(id);
  } else {
    store.setMinimized(true);
  }
  return "away";
};

type CloseAnsweredAgendaItemArgs = {
  item: AgendaItemRef;
  /** On a phone the inspector covers the list, so the next tab would too. */
  returnToList: boolean;
};

/**
 * Closes the Agenda's own tab of an item the reader has just answered, unless
 * it still holds something unsaved.
 */
export const closeAnsweredAgendaItem = ({
  item,
  returnToList,
}: CloseAnsweredAgendaItemArgs): void => {
  const store = useInspectorTabsStore.getState();
  const id = agendaItemTabId(item);
  const tab = store.tabs.find((candidate) => candidate.id === id);
  const origin = tab && agendaOriginOf(tab)?.tab;
  if (
    hasTabDraft(id) ||
    Object.hasOwn(store.groupAssignments, id) ||
    (origin !== AGENDA_TAB.REUSED && origin !== AGENDA_TAB.TYPED)
  ) {
    return;
  }
  const wasInFront = store.activeId === id;
  store.closeTab(id);
  if (returnToList && wasInFront) {
    store.setMinimized(true);
  }
};

import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";

import type { InspectorTab } from "@/components/inspector/inspector-store-types";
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

type AgendaTabsState = {
  tabs: readonly InspectorTab[];
  groupAssignments: Readonly<Record<string, string | null>>;
};

/** The tabs the next opened item takes the place of. Putting a tab in a group
 *  by hand keeps it. */
export const reusedAgendaTabIds = ({
  tabs,
  groupAssignments,
}: AgendaTabsState): string[] =>
  tabs
    .filter(
      (tab) =>
        agendaOriginOf(tab)?.tab === AGENDA_TAB.REUSED &&
        !Object.hasOwn(groupAssignments, tab.id),
    )
    .map((tab) => tab.id);

type InspectorFrontState = {
  tabs: readonly InspectorTab[];
  activeId: string | null;
  minimized: boolean;
};

/** The key of the Agenda item on screen in the inspector, however its tab was
 *  opened; null when the pane is folded or shows something else. */
export const openAgendaItemKey = ({
  tabs,
  activeId,
  minimized,
}: InspectorFrontState): string | null => {
  const front = minimized ? undefined : tabs.find((tab) => tab.id === activeId);
  if (front?.type === "task") {
    return agendaItemKey({ type: INBOX_ITEM_TYPE.TASK, id: front.id });
  }
  return front?.type === "view" &&
    front.viewType === INBOX_SIGNAL_VIEW &&
    isInboxSignalViewPayload(front.payload)
    ? agendaItemKey({
        type: INBOX_ITEM_TYPE.SIGNAL,
        id: front.payload.signalId,
      })
    : null;
};

import { useRef } from "react";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import type { InspectorTab } from "@/components/inspector/inspector-store-types";
import { agendaOriginOf } from "@/features/inbox/agenda-tab.logic";

/**
 * Hands the inspector the focus asked for with an Agenda item. The request
 * waits for the pane's code, and ends once the reader has moved on.
 */
export const useAgendaPaneFocus = (tab: InspectorTab | undefined) => {
  const paneRef = useRef<HTMLDivElement>(null);
  const tabId = tab && agendaOriginOf(tab) ? tab.id : null;
  const sequence = useInspectorCommandStore(({ pendingComposerFocus }) =>
    pendingComposerFocus !== null && pendingComposerFocus.tabId === tabId
      ? pendingComposerFocus.sequence
      : null,
  );
  useLayoutSyncEffect(() => {
    if (sequence === null) {
      return;
    }
    useInspectorCommandStore.getState().clearComposerFocus(sequence);
    paneRef.current?.focus({ preventScroll: true });
  }, [sequence]);
  return paneRef;
};

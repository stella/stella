import { create } from "zustand";

import {
  getInspectorTabsBroadcastChannelName,
  initializeInspectorTabBroadcast as initializeBroadcast,
} from "@/components/inspector/inspector-broadcast";
import type { InspectorBroadcastScope } from "@/components/inspector/inspector-broadcast";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import type { InspectorTabsStore } from "@/components/inspector/inspector-store-types";
import {
  buildSkillResourceTabId,
  closeTabsForDeletedEntities,
  closeTabsForMatters,
  createInspectorTabsSlice,
  isGenericInspectorTab,
} from "@/components/inspector/inspector-tabs-slice";
import { resolvedRouteIdsStore } from "@/components/inspector/resolved-route-ids";
import {
  dropDraftsOfMissingTabs,
  useTabDrafts,
} from "@/components/inspector/tab-drafts";
import { keepTypedAgendaTabs } from "@/features/inbox/agenda-tab.logic";

export type {
  ChatTab,
  FileTab,
  InspectorTab,
  InspectorTabsStore,
  SkillResourceTab,
} from "@/components/inspector/inspector-store-types";
export type { InspectorBroadcastScope };
export {
  buildSkillResourceTabId,
  getInspectorTabsBroadcastChannelName,
  isGenericInspectorTab,
};

export const useInspectorTabsStore = create<InspectorTabsStore>()((set, get) =>
  createInspectorTabsSlice(set, get),
);

// A route-owned inspector tab describes its page; once the page is no
// longer matched, the tab goes with it. The store can load after the
// router has resolved, so it applies the last resolution first.
const closeTabsOutsideResolvedRoutes = ({
  routeIds,
}: {
  routeIds: ReadonlySet<string> | null;
}) => {
  if (routeIds !== null) {
    useInspectorTabsStore.getState().closeTabsOutsideRoutes(routeIds);
  }
};
closeTabsOutsideResolvedRoutes(resolvedRouteIdsStore.getState());
resolvedRouteIdsStore.subscribe(closeTabsOutsideResolvedRoutes);

// A command addressed to a tab goes with the tab, whether it closed here or
// in another window: a highlight kept for a closed file would come back when
// the file is opened again.
useInspectorTabsStore.subscribe((state, previousState) => {
  if (state.tabs !== previousState.tabs) {
    const openTabIds = new Set(state.tabs.map((tab) => tab.id));
    useInspectorCommandStore.getState().clearCommandsForMissingTabs(openTabIds);
    dropDraftsOfMissingTabs(openTabIds);
  }
});

// The first unsaved input makes a tab the Agenda opened the reader's own, as
// typing keeps a preview tab in an editor. Here, so that no field can forget it.
useTabDrafts.subscribe((drafts) => {
  const { tabs } = useInspectorTabsStore.getState();
  const kept = keepTypedAgendaTabs(tabs, new Set(Object.keys(drafts)));
  if (kept !== tabs) {
    useInspectorTabsStore.setState({ tabs: kept });
  }
});

// A closed tab, a folded pane and another tab in front all end a request for
// the caret, wherever the change came from.
useInspectorTabsStore.subscribe(({ activeId, minimized }) => {
  useInspectorCommandStore
    .getState()
    .retainComposerFocusFor(minimized ? null : activeId);
});

export const initializeInspectorTabBroadcast = (
  scope: InspectorBroadcastScope,
) => initializeBroadcast(useInspectorTabsStore, scope);

/** Close file and task tabs whose backing entities were deleted. */
export const closeInspectorTabsForEntities = (entityIds: string[]): void => {
  applyClosedTabs((state) => closeTabsForDeletedEntities(state, entityIds));
};

/** Close every tab that shows something of these matters. */
export const closeInspectorTabsForMatters = (
  workspaceIds: readonly string[],
): void => {
  applyClosedTabs((state) => closeTabsForMatters(state, workspaceIds));
};

const applyClosedTabs = (
  close: (
    state: InspectorTabsStore,
  ) => ReturnType<typeof closeTabsForDeletedEntities>,
): void => {
  const state = useInspectorTabsStore.getState();
  const next = close(state);
  if (
    next.tabs.length === state.tabs.length &&
    next.reviveSuggestion === state.reviveSuggestion
  ) {
    return;
  }
  useInspectorTabsStore.setState(next);
};

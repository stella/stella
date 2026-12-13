import { enableMapSet } from "immer";
import { create } from "zustand";
import { immer } from "zustand/middleware/immer";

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
  createInspectorTabsSlice,
  isGenericInspectorTab,
} from "@/components/inspector/inspector-tabs-slice";
import { resolvedRouteIdsStore } from "@/components/inspector/resolved-route-ids";

enableMapSet();

export type {
  ChatTab,
  FileTab,
  GenericTab,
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

export const useInspectorTabsStore = create<InspectorTabsStore>()(
  immer((set, get) => createInspectorTabsSlice(set, get)),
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
    useInspectorCommandStore
      .getState()
      .clearCommandsForMissingTabs(new Set(state.tabs.map((tab) => tab.id)));
  }
});

export const initializeInspectorTabBroadcast = (
  scope: InspectorBroadcastScope,
) => initializeBroadcast(useInspectorTabsStore, scope);

/** Close file and task tabs whose backing entities were deleted. */
export const closeInspectorTabsForEntities = (entityIds: string[]): void => {
  const state = useInspectorTabsStore.getState();
  const next = closeTabsForDeletedEntities(state, entityIds);
  if (
    next.tabs.length === state.tabs.length &&
    next.reviveSuggestion === state.reviveSuggestion
  ) {
    return;
  }
  useInspectorTabsStore.setState(next);
};

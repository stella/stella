import { useShallow } from "zustand/shallow";

import { inspectorTabMatterIds } from "@/components/inspector/inspector-tabs-slice";
import {
  closeInspectorTabsForMatters,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import type { InspectorBroadcastScope } from "@/components/inspector/inspector-tabs-store";
import { useMatterAccess } from "@/lib/workspaces/use-matter-access";

/** Closes the tabs, and their saved copies, of matters closed to the member. */
export const useCloseEndedMatterTabs = (scope: InspectorBroadcastScope) => {
  const workspaceIds = useInspectorTabsStore(useShallow(inspectorTabMatterIds));
  useMatterAccess({
    caller: scope,
    workspaceIds,
    onEnded: closeInspectorTabsForMatters,
  });
};

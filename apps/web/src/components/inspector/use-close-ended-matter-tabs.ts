import { useShallow } from "zustand/shallow";

import { inspectorTabMatterId } from "@/components/inspector/inspector-tabs-slice";
import {
  closeInspectorTabsForMatters,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import type { InspectorBroadcastScope } from "@/components/inspector/inspector-tabs-store";
import { useMatterAccess } from "@/lib/workspaces/use-matter-access";

/** Closes the tabs, and their saved copies, of matters closed to the member. */
export const useCloseEndedMatterTabs = (scope: InspectorBroadcastScope) => {
  const workspaceIds = useInspectorTabsStore(
    useShallow(({ tabs }) => [
      ...new Set(
        tabs.map(inspectorTabMatterId).filter((matterId) => matterId !== null),
      ),
    ]),
  );
  useMatterAccess({
    caller: scope,
    workspaceIds,
    onEnded: closeInspectorTabsForMatters,
  });
};

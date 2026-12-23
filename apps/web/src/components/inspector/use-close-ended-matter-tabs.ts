import { useShallow } from "zustand/shallow";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import { inspectorTabMatterId } from "@/components/inspector/inspector-tabs-slice";
import {
  closeInspectorTabsForMatters,
  confirmInspectorMatters,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import type { InspectorBroadcastScope } from "@/components/inspector/inspector-tabs-store";
import { useMatterAccess } from "@/lib/workspaces/use-matter-access";

/**
 * Closes the tabs, and their saved copies, of matters closed to the member, and
 * shows the names of restored tabs once their matter is known to be open.
 */
export const useCloseEndedMatterTabs = (scope: InspectorBroadcastScope) => {
  const workspaceIds = useInspectorTabsStore(
    useShallow(({ tabs }) => [
      ...new Set(tabs.flatMap((tab) => inspectorTabMatterId(tab) ?? [])),
    ]),
  );
  const uncheckedMatterIds = useInspectorTabsStore(
    (state) => state.uncheckedMatterIds,
  );
  const names = useMatterAccess({
    caller: scope,
    workspaceIds,
    onEnded: closeInspectorTabsForMatters,
  });
  const openKey = [...names.keys()].join(",");
  // Before paint, so a matter that is already known never shows as loading.
  useLayoutSyncEffect(() => {
    if (openKey !== "") {
      confirmInspectorMatters(openKey.split(","));
    }
  }, [openKey, uncheckedMatterIds]);
};

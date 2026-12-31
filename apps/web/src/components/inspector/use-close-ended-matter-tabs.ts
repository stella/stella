import { useShallow } from "zustand/shallow";

import { inspectorTabMatterIds } from "@/components/inspector/inspector-tabs-slice";
import {
  closeInspectorTabsForMatters,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import type { InspectorBroadcastScope } from "@/components/inspector/inspector-tabs-store";
import { isInspectorScopeAttached } from "@/components/inspector/use-inspector-scope-attached";
import { useMatterAccess } from "@/lib/workspaces/use-matter-access";

const NO_MATTERS: string[] = [];

/** Closes the tabs, and their saved copies, of matters closed to the member. */
export const useCloseEndedMatterTabs = (scope: InspectorBroadcastScope) => {
  const workspaceIds = useInspectorTabsStore(
    useShallow((state) =>
      isInspectorScopeAttached(state, scope)
        ? inspectorTabMatterIds(state)
        : NO_MATTERS,
    ),
  );
  useMatterAccess({
    caller: scope,
    workspaceIds,
    onEnded: closeInspectorTabsForMatters,
  });
};

import { inspectorScopeKey } from "@/components/inspector/inspector-broadcast";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { InspectorBroadcastScope } from "@/components/inspector/inspector-tabs-store";

/**
 * Whether the store holds this member's tabs in this organization: their saved
 * ones are restored and what they open is saved. Until then it may hold no
 * one's yet, or another scope's, and neither may be read as theirs.
 */
export const isInspectorScopeAttached = (
  { attachedScopeKey }: { attachedScopeKey: string | null },
  scope: InspectorBroadcastScope,
): boolean => attachedScopeKey === inspectorScopeKey(scope);

export const useInspectorScopeAttached = (
  scope: InspectorBroadcastScope,
): boolean =>
  useInspectorTabsStore((state) => isInspectorScopeAttached(state, scope));

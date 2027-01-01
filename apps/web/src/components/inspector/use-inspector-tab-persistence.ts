import { panic } from "better-result";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import {
  inspectorScopeKey,
  readPersistedInspectorPaneOpen,
} from "@/components/inspector/inspector-broadcast";
import {
  initializeInspectorTabBroadcast,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import type { InspectorBroadcastScope } from "@/components/inspector/inspector-tabs-store";
import { useInspectorScopeAttached } from "@/components/inspector/use-inspector-scope-attached";
import type { PublicAudience } from "@/hooks/use-public-audience";
import { useStorageOwner } from "@/lib/account/use-owner-scoped-state";

/**
 * Restores a member's inspector tabs from storage and keeps them persisted
 * and shared across windows, for one user inside one organization.
 *
 * Every shell that docks the inspector for a member calls this: a shell that
 * did not would open on an empty store, so a legal document's chat tab, the
 * thing that carries its one conversation across a reload, would be lost and
 * the reader would start a fresh thread on every visit.
 *
 * A layout effect, so the restored tabs are in the store before any route
 * below seeds its own and before anything paints the previous scope. A page
 * that is not below the shell's member, because it learns of them on its own,
 * waits for `useInspectorSeedOwner` instead.
 */
export const useInspectorTabPersistence = ({
  organizationId,
  userId,
}: InspectorBroadcastScope) => {
  const owner = useStorageOwner();
  useLayoutSyncEffect(() => {
    if (owner.kind !== "user" || owner.userId !== userId) {
      return undefined;
    }
    return initializeInspectorTabBroadcast({ organizationId, userId });
  }, [organizationId, owner, userId]);

  // The authenticated shell already knows the scope. Reserve its saved layout
  // until the tabs are in the store; unknown tabs are not an empty inspector.
  // The first render is always before that, whoever owns the storage: a frame
  // that took it for empty would unfold the sidebar and slide it shut again.
  // Tab contents still restore through the owner gate.
  const isAttached = useInspectorScopeAttached({ organizationId, userId });
  return (
    !isAttached && readPersistedInspectorPaneOpen({ organizationId, userId })
  );
};

const VISITOR_SEED_OWNER = "visitor";

/**
 * Whose inspector a public page may seed its own tabs into, or null while
 * there is none to seed: the member's saved tabs are not restored yet, or the
 * store is still another member's. The page learns of the member from the
 * session, the shell attaches their saved state on its own time, and restoring
 * replaces the store's tabs, so a page that seeded on the session alone would
 * lose its tabs to a restore that came second.
 *
 * A new owner is a new inspector: seed again when the value changes.
 */
export const useInspectorSeedOwner = (
  audience: PublicAudience,
): string | null => {
  const attachedScopeKey = useInspectorTabsStore(
    (state) => state.attachedScopeKey,
  );
  switch (audience.type) {
    case "visitor":
      return attachedScopeKey === null ? VISITOR_SEED_OWNER : null;
    case "member-loading":
      return null;
    case "member": {
      const memberKey = inspectorScopeKey({
        organizationId: audience.user.activeOrganizationId,
        userId: audience.user.id,
      });
      return attachedScopeKey === memberKey ? memberKey : null;
    }
    default:
      audience satisfies never;
      return panic("Unhandled public audience");
  }
};

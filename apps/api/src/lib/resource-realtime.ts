import {
  RESOURCE_TYPE,
  type ResourceChange,
  resourceDeletedRealtimeEvent,
  type ResourceRef,
  resourcesChangedRealtimeEvent,
  resourceSetUpdatedRealtimeEvent,
  type ResourceType,
  resourceUpdatedRealtimeEvent,
} from "@stll/api-contract";

import type { SafeId } from "@/api/lib/branded-types";
import { broadcast, broadcastToOrganization } from "@/api/lib/sse";

/**
 * Broadcast a resource fact within an already-authorized workspace scope.
 * Resource identity does not grant access; callers must supply the workspace
 * from their authenticated mutation or system-owned job context.
 */
export const broadcastWorkspaceResourceUpdated = (
  workspaceId: SafeId<"workspace">,
  resource: ResourceRef,
  broadcastEvent: typeof broadcast = broadcast,
): void => {
  broadcastEvent(workspaceId, resourceUpdatedRealtimeEvent(resource));
};

export const broadcastWorkspaceResourceDeleted = (
  workspaceId: SafeId<"workspace">,
  resource: ResourceRef,
): void => {
  broadcast(workspaceId, resourceDeletedRealtimeEvent(resource));
};

export const broadcastWorkspaceResourceChanges = (
  workspaceId: SafeId<"workspace">,
  changes: readonly ResourceChange[],
): void => {
  broadcast(workspaceId, resourcesChangedRealtimeEvent(changes));
};

type ResourceSetBroadcastOptions = {
  mutationDigest?: string;
  broadcastEvent?: typeof broadcast;
};

export const broadcastWorkspaceResourceSetUpdated = (
  workspaceId: SafeId<"workspace">,
  resourceType: ResourceType,
  {
    mutationDigest,
    broadcastEvent = broadcast,
  }: ResourceSetBroadcastOptions = {},
): void => {
  broadcastEvent(
    workspaceId,
    resourceSetUpdatedRealtimeEvent(resourceType, mutationDigest),
  );
};

/**
 * Tell every open tab of the organization that its address book changed, so
 * contact lists and pages refresh without a reload. Call after the write
 * commits; a static census holds every contact writer to it.
 */
export const announceContactSetChanged = (
  organizationId: SafeId<"organization">,
): void => {
  broadcastOrganizationResourceSetUpdated(
    organizationId,
    RESOURCE_TYPE.CONTACT,
  );
};

/**
 * Tell every open Inbox of the organization that its signals changed. It names
 * no signal: each Inbox reads again what its own reader may see. Delivered once
 * the caller's transaction commits. `signal-and-contact-announcements.census.test.ts`
 * holds every signal writer to it and lists what it cannot see.
 */
export const announceSignalSetChanged = (
  organizationId: SafeId<"organization">,
): void => {
  broadcastOrganizationResourceSetUpdated(organizationId, RESOURCE_TYPE.SIGNAL);
};

/** Organization fan-out carries a public resource type, never a resource ID. */
export const broadcastOrganizationResourceSetUpdated = (
  organizationId: SafeId<"organization">,
  resourceType: ResourceType,
  { mutationDigest }: Pick<ResourceSetBroadcastOptions, "mutationDigest"> = {},
): void => {
  broadcastToOrganization(
    organizationId,
    resourceSetUpdatedRealtimeEvent(resourceType, mutationDigest),
  );
};

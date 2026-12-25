import {
  RESOURCE_TYPE,
  type ResourceChange,
  resourceDeletedRealtimeEvent,
  type ResourceRef,
  resourcesChangedRealtimeEvent,
  resourceSetUpdatedRealtimeEvent,
  type ResourceType,
  resourceUpdatedRealtimeEvent,
  userResourceSetUpdatedRealtimeEvent,
} from "@stll/api-contract";

import type { SafeId } from "@/api/lib/branded-types";
import {
  broadcast,
  broadcastToOrganization,
  broadcastToUser,
} from "@/api/lib/sse";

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
 * contact lists and pages refresh without a reload. For a contact write outside
 * a handler or tool that declares it (`contactRealtimeUpdates`); call it after
 * the write commits. A static census holds every contact writer to one of the
 * two.
 */
export const announceContactSetChanged = (
  organizationId: SafeId<"organization">,
): void => {
  broadcastOrganizationResourceSetUpdated(
    organizationId,
    RESOURCE_TYPE.CONTACT,
  );
};

/** What deleting a contact takes along: the skills bound to a client go with it. */
export const CONTACT_DELETION_RESOURCE_TYPES = [
  RESOURCE_TYPE.CONTACT,
  RESOURCE_TYPE.AGENT_SKILL,
  RESOURCE_TYPE.AGENT_SKILL_COMMENT,
  RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
  RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
  RESOURCE_TYPE.AGENT_SKILL_REVISION,
] as const satisfies readonly ResourceType[];

/** `announceContactSetChanged` for a deletion. */
export const announceContactDeletion = (
  organizationId: SafeId<"organization">,
): void => {
  for (const resourceType of CONTACT_DELETION_RESOURCE_TYPES) {
    broadcastOrganizationResourceSetUpdated(organizationId, resourceType);
  }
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

/** Tell the person's own open tabs in the organization that what only they
 *  read changed. */
export const broadcastUserResourceSetUpdated = (
  userId: SafeId<"user">,
  organizationId: SafeId<"organization">,
  resourceType: ResourceType,
): void => {
  broadcastToUser(
    userId,
    organizationId,
    userResourceSetUpdatedRealtimeEvent(resourceType),
  );
};

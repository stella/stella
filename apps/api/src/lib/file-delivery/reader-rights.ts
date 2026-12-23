import { TaggedError } from "better-result";
import { and, eq, isNull } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import { resolveFeatureAccess } from "@/api/lib/auth/feature-access/context";
import type { OwnedDeliveryFile } from "@/api/lib/file-delivery/grant";
import { isMemberRole } from "@/api/lib/member-roles";
import {
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { VISIBLE_WORKSPACE_FILTER } from "@/api/lib/workspaces/visible-workspace-sql";

/** The rights could not be read, which is neither a yes nor a no. */
export class FileDeliveryReaderUnavailable extends TaggedError(
  "FileDeliveryReaderUnavailable",
)<{
  message: string;
  cause: unknown;
}> {}

export const fileDeliveryReaderUnavailable = (cause: unknown) =>
  new FileDeliveryReaderUnavailable({
    message:
      "The download link could not be checked. Try it again in a moment.",
    cause,
  });

/** Every matter whose content the file holds: the reader needs all of them. */
export const deliveryMatterIds = (source: OwnedDeliveryFile["source"]) => {
  const ids = source.type === "stored" ? source.requiredWorkspaceIds : [];
  return [
    ...new Set(
      source.workspaceId === undefined || source.workspaceId === null
        ? ids
        : [source.workspaceId, ...ids],
    ),
  ].map(brandPersistedWorkspaceId);
};

/**
 * Whether the person a file was made for may still have it: their account and
 * membership, the permissions and feature of the operation that made it, and
 * every matter in it, as they stand now. `tx` is scoped to that person.
 */
export const mayOpenDelivery = async (
  tx: Pick<Transaction, "query" | "select">,
  { organizationId, userId, rights, source }: OwnedDeliveryFile,
): Promise<boolean> => {
  const reader = {
    organizationId: brandPersistedOrganizationId(organizationId),
    userId: brandPersistedUserId(userId),
  };
  const membership = (
    await tx
      .select({ role: member.role, billingAccess: member.billingAccess })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(member.organizationId, reader.organizationId),
          eq(member.userId, reader.userId),
          isNull(user.accessPauseId),
          isNull(user.deletedAt),
        ),
      )
      .limit(1)
  ).at(0);
  if (
    membership === undefined ||
    !isMemberRole(membership.role) ||
    !hasMemberPermission(
      sessionMemberRole(membership.role, membership.billingAccess),
      rights.permissions,
    )
  ) {
    return false;
  }
  if (rights.featureId !== null) {
    const feature = await resolveFeatureAccess({
      tx,
      ...reader,
      featureId: rights.featureId,
    });
    if (feature.status !== "enabled") {
      return false;
    }
  }
  const matterIds = deliveryMatterIds(source);
  if (matterIds.length === 0) {
    return true;
  }
  const readable = await tx.query.workspaces.findMany({
    columns: { id: true },
    where: { id: { in: matterIds }, status: VISIBLE_WORKSPACE_FILTER },
    limit: matterIds.length,
  });
  return readable.length === matterIds.length;
};

import { panic } from "better-result";

import { TASK_STATUS } from "@stll/api-contract/entity-options";
import { sha256Hex } from "@stll/sha256/bun";
import { dbClock } from "@stll/test-kit/db";

import { organization } from "@/api/db/auth-schema";
import {
  desktopEditSessions,
  entities,
  entityVersions,
  properties,
  WORK_OBLIGATION_STATUS,
  workObligations,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { hashDesktopEditSessionToken } from "@/api/lib/desktop-edit-sessions";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";

export const seedMemberRemovalOrganization = async (
  db: GatedTestDb,
  organizationId: SafeId<"organization">,
) => {
  const rows = await db
    .insert(organization)
    .values({
      id: organizationId,
      createdAt: dbClock.now(),
      name: "Review",
      slug: organizationId,
    })
    .returning({ now: organization.createdAt });
  return rows.at(0)?.now ?? panic("Expected the seeded organization timestamp");
};

type MatterOptions = {
  organizationId: SafeId<"organization">;
  owner: SafeId<"user">;
  editor: SafeId<"user">;
  now: Date;
};

export const seedMemberRemovalMatter = async (
  db: GatedTestDb,
  { organizationId, owner, editor, now }: MatterOptions,
) => {
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const taskId = createSafeId<"entity">();
  const membership = {
    id: createSafeId<"workspaceMember">(),
    workspaceId,
    userId: editor,
  };
  const steward = {
    id: createSafeId<"workspaceMember">(),
    workspaceId,
    userId: owner,
  };
  const checkpoint = await minimalDocx(
    "<w:p><w:r><w:t>Draft edits</w:t></w:r></w:p>",
  );
  const session = {
    id: createSafeId<"desktopEditSession">(),
    workspaceId,
    entityId,
    propertyId,
    baseVersionId: createSafeId<"entityVersion">(),
    createdBy: editor,
    status: "open" as const,
    checkpointFileId: createSafeId<"userFile">(),
    checkpointSha256Hex: sha256Hex(checkpoint),
    checkpointSizeBytes: checkpoint.byteLength,
    checkpointUpdatedAt: now,
    finalizedVersionId: null,
  };
  const work = {
    workspaceId,
    entityId: taskId,
    status: WORK_OBLIGATION_STATUS.ACTIVE,
    ownerUserId: editor,
    acknowledgedByUserId: editor,
    acknowledgedAt: now,
  };
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Review",
    reference: workspaceId,
  });
  await db.insert(workspaceMembers).values([membership, steward]);
  await db.insert(entities).values([
    { id: entityId, workspaceId, kind: "document", name: "Agreement" },
    {
      id: taskId,
      workspaceId,
      kind: "task",
      name: "Review",
      status: TASK_STATUS.OPEN,
    },
  ]);
  await db.insert(workObligations).values(work);
  await db
    .insert(entityVersions)
    .values({ id: session.baseVersionId, workspaceId, entityId });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    status: "fresh",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
  });
  await db.insert(desktopEditSessions).values({
    ...session,
    fileType: "docx",
    fileName: "Agreement.docx",
    sessionTokenHash: hashDesktopEditSessionToken(session.id),
    tokenExpiresAt: new Date(now.getTime() + 3_600_000),
    onExpiry: "finalize",
  });
  return {
    workspaceId,
    membership,
    steward,
    work,
    checkpoint,
    session: { ...session, closed: false },
  };
};

import { eq, sql } from "drizzle-orm";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  entities,
  entityVersions,
  fields,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

const seedMatter = async (
  db: GatedTestDb,
  {
    organizationId,
    userId,
  }: { organizationId: SafeId<"organization">; userId: SafeId<"user"> },
) => {
  const workspaceId = createSafeId<"workspace">();
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease review",
    reference: workspaceId,
    visibility: MATTER_VISIBILITY.adminsAndAssigned,
  });
  await db.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId,
    userId,
  });
  return workspaceId;
};

/** A document with two versions; the second is current. */
const seedDocument = async (
  db: GatedTestDb,
  workspaceId: SafeId<"workspace">,
) => {
  const entityId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const earlierVersionId = createSafeId<"entityVersion">();
  const currentVersionId = createSafeId<"entityVersion">();
  const currentFieldId = createSafeId<"field">();
  await db
    .insert(entities)
    .values({ id: entityId, workspaceId, name: "Lease", kind: "document" });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
  await db.insert(entityVersions).values([
    { id: earlierVersionId, entityId, workspaceId, versionNumber: 1 },
    { id: currentVersionId, entityId, workspaceId, versionNumber: 2 },
  ]);
  await db
    .update(entities)
    .set({ currentVersionId })
    .where(eq(entities.id, entityId));
  await db.insert(fields).values(
    [
      { id: createSafeId<"field">(), entityVersionId: earlierVersionId },
      { id: currentFieldId, entityVersionId: currentVersionId },
    ].map((field) => ({
      ...field,
      workspaceId,
      propertyId,
      content: {
        type: "file" as const,
        version: 1 as const,
        id: allocateFileObject(),
        fileName: "lease.docx",
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: 10,
        sha256Hex: "a".repeat(64),
        encrypted: false,
        pdfFileId: null,
      },
    })),
  );
  return {
    entityId,
    propertyId,
    earlierVersionId,
    currentVersionId,
    currentFieldId,
  };
};

/** A member of two matters, with one document in the first. */
export const seedDocumentMatter = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Matter scope",
    slug: organizationId,
    createdAt: sql`now()`,
  });
  await db.insert(user).values({
    id: userId,
    name: "Matter scope",
    email: `${userId}@example.test`,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId,
    role: "member",
    createdAt: sql`now()`,
  });
  const workspaceId = await seedMatter(db, { organizationId, userId });
  const otherWorkspaceId = await seedMatter(db, { organizationId, userId });
  return {
    organizationId,
    userId,
    workspaceId,
    otherWorkspaceId,
    ...(await seedDocument(db, workspaceId)),
  };
};

export type SeededDocumentMatter = Awaited<
  ReturnType<typeof seedDocumentMatter>
>;

/** The matters a transaction reaches, and whether its settings name them. */
export const mattersInScope = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) =>
  await tx
    .select({
      id: workspaces.id,
      named: sql<boolean>`${workspaces.id}::text = ANY(coalesce(nullif(current_setting('app.workspace_ids', true), ''), '{}')::text[])`,
    })
    .from(workspaces)
    .where(eq(workspaces.organizationId, organizationId))
    .orderBy(workspaces.id);

import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { properties, workspaceMembers, workspaces } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

/** A matter with one owner and a file property, on a real Postgres. */
export const seedSharepointMatter = async (adminDb: GatedTestDb) => {
  const suffix = Bun.randomUUIDv7().replaceAll("-", "");
  const matter = {
    organizationId: mintAuthProviderId<"organization">(),
    workspaceId: createSafeId<"workspace">(),
    userId: mintAuthProviderId<"user">(),
  };
  await adminDb.insert(organization).values({
    id: matter.organizationId,
    name: "Berger & Lindqvist",
    slug: `berger-lindqvist-${suffix}`,
    createdAt: new Date("2026-11-30T08:00:00Z"),
  });
  await recordNewOrganizationAccessState(adminDb, {
    organizationId: matter.organizationId,
    now: new Date("2026-11-30T08:00:00Z"),
  });
  await adminDb.insert(user).values({
    id: matter.userId,
    name: "Maja Lindqvist",
    email: `maja.lindqvist-${suffix}@berger-lindqvist.test`,
    emailVerified: true,
  });
  await adminDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: matter.organizationId,
    userId: matter.userId,
    role: "owner",
    createdAt: new Date("2026-11-30T08:00:00Z"),
  });
  await adminDb.insert(workspaces).values({
    id: matter.workspaceId,
    organizationId: matter.organizationId,
    name: "Halvorsen lease dispute",
    reference: `HL-${suffix.slice(0, 8)}`,
  });
  await adminDb
    .insert(workspaceMembers)
    .values({ workspaceId: matter.workspaceId, userId: matter.userId });
  await adminDb.insert(properties).values({
    id: createSafeId<"property">(),
    workspaceId: matter.workspaceId,
    name: "Documents",
    status: "fresh",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
  });
  const cleanUp = async () => {
    await deleteOrganizationsForTest(adminDb, [matter.organizationId]);
    await adminDb.delete(user).where(eq(user.id, matter.userId));
  };
  return { matter, cleanUp };
};

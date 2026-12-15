import { workspaceMembers, workspaces } from "@/api/db/schema";
import { getAuth } from "@/api/lib/auth";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type MatterFixture = {
  owner: HumanBrowser;
  member: HumanBrowser;
  organizationId: string;
  workspaceId: SafeId<"workspace">;
};

/** An organization owner and a plain member, both assigned to one matter. */
export const createMatterWithMember = async (
  testDb: TestDatabase,
): Promise<MatterFixture> => {
  const auth = getAuth();
  const owner = await signInHuman(
    `matter-owner-${Bun.randomUUIDv7()}@stella.dev`,
  );
  const organization = await auth.api.createOrganization({
    body: {
      name: "Matter events",
      slug: `matter-events-${Bun.randomUUIDv7()}`,
    },
    headers: owner.headers(),
  });
  await owner.setActiveOrganization(organization.id);

  const member = await signInHuman(
    `matter-member-${Bun.randomUUIDv7()}@stella.dev`,
  );
  const invitation = await auth.api.createInvitation({
    body: {
      email: member.email,
      role: "member",
      organizationId: organization.id,
    },
    headers: owner.headers(),
  });
  await auth.api.acceptInvitation({
    body: { invitationId: invitation.id },
    headers: member.headers(),
  });
  await member.setActiveOrganization(organization.id);

  const workspaceId = createSafeId<"workspace">();
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId: brandPersistedOrganizationId(organization.id),
    name: "Matter events",
    reference: `ME-${workspaceId.slice(-6)}`,
    status: "active",
  });
  await testDb.insert(workspaceMembers).values([
    {
      id: createSafeId<"workspaceMember">(),
      workspaceId,
      userId: owner.userId,
    },
    {
      id: createSafeId<"workspaceMember">(),
      workspaceId,
      userId: member.userId,
    },
  ]);
  return { owner, member, organizationId: organization.id, workspaceId };
};

import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { assignableRoles, roles } from "@stll/permissions";

import { invitation, member } from "@/api/db/auth-schema";
import { getAuth } from "@/api/lib/auth";
import { isMemberRole } from "@/api/lib/member-roles";
import type { MemberRole } from "@/api/lib/member-roles";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { TestDatabase } from "@/api/tests/security/test-utils";

export const productRoles = Object.keys(roles).filter(isMemberRole);

export const createMembershipTestOrganization = async () => {
  const owner = await signInHuman(
    `role-owner-${Bun.randomUUIDv7()}@stella.dev`,
  );
  const auth = getAuth();
  const organization = await auth.api.createOrganization({
    body: {
      name: "Membership roles",
      slug: `membership-roles-${Bun.randomUUIDv7()}`,
    },
    headers: owner.headers(),
  });
  await owner.setActiveOrganization(organization.id);
  return { auth, owner, organization };
};

export const MEMBERSHIP_ASSIGNMENT_POLICY_SHARD_COUNT = 3;

export const defineMembershipAssignmentPolicyShardTests = ({
  shardIndex,
  shardCount = MEMBERSHIP_ASSIGNMENT_POLICY_SHARD_COUNT,
  getTestDatabase,
}: {
  shardIndex: number;
  shardCount?: number;
  getTestDatabase: () => TestDatabase;
}): void => {
  const actorRoles = productRoles.filter(
    (_, index) => index % shardCount === shardIndex,
  );

  describe(`membership assignment policy (shard ${shardIndex + 1}/${shardCount})`, () => {
    for (const actorRole of actorRoles) {
      test(`${actorRole} submits exactly its offered single roles on add, invite and update`, async () => {
        const { auth, owner, organization } =
          await createMembershipTestOrganization();
        const actor =
          actorRole === "owner"
            ? owner
            : await signInHuman(`role-actor-${Bun.randomUUIDv7()}@stella.dev`);
        if (actorRole !== "owner") {
          await auth.api.addMember({
            body: {
              organizationId: organization.id,
              userId: actor.userId,
              role: actorRole,
            },
            headers: owner.headers(),
          });
          await actor.setActiveOrganization(organization.id);
        }
        const expected = assignableRoles(actorRole);
        const acceptedAdds: MemberRole[] = [];
        const acceptedInvites: MemberRole[] = [];
        const acceptedUpdates: MemberRole[] = [];
        for (const targetRole of productRoles) {
          const target = await signInHuman(
            `role-update-${Bun.randomUUIDv7()}@stella.dev`,
          );
          const existing = await auth.api.addMember({
            body: {
              organizationId: organization.id,
              userId: target.userId,
              role: "member",
            },
            headers: owner.headers(),
          });
          const before = await getTestDatabase()
            .select()
            .from(member)
            .where(eq(member.id, existing.id));
          const update = await auth.api.updateMemberRole({
            body: {
              organizationId: organization.id,
              memberId: existing.id,
              role: targetRole,
            },
            headers: actor.headers(),
            asResponse: true,
          });
          const allowed = expected.some((role) => role === targetRole);
          expect(update.status).toBe(allowed ? 200 : 403);
          const updatedRows = await getTestDatabase()
            .select()
            .from(member)
            .where(eq(member.id, existing.id));
          if (allowed) {
            acceptedUpdates.push(targetRole);
            expect(updatedRows.at(0)?.role).toBe(targetRole);
            expect(isMemberRole(updatedRows.at(0)?.role ?? "")).toBe(true);
          } else {
            expect(updatedRows).toEqual(before);
          }

          const newcomer = await signInHuman(
            `role-add-${Bun.randomUUIDv7()}@stella.dev`,
          );
          const add = await auth.api.addMember({
            body: {
              organizationId: organization.id,
              userId: newcomer.userId,
              role: targetRole,
            },
            headers: actor.headers(),
            asResponse: true,
          });
          expect(add.status).toBe(allowed ? 200 : 403);
          const newRows = await getTestDatabase()
            .select()
            .from(member)
            .where(
              and(
                eq(member.organizationId, organization.id),
                eq(member.userId, newcomer.userId),
              ),
            );
          if (allowed) {
            acceptedAdds.push(targetRole);
            expect(newRows).toHaveLength(1);
            expect(newRows.at(0)?.role).toBe(targetRole);
            expect(isMemberRole(newRows.at(0)?.role ?? "")).toBe(true);
          } else {
            expect(newRows).toEqual([]);
            expect(await add.json()).toMatchObject({
              code: "member_role_not_assignable",
            });
          }

          const invitee = await signInHuman(
            `role-invitee-${Bun.randomUUIDv7()}@stella.dev`,
          );
          const invite = await auth.api.createInvitation({
            body: {
              organizationId: organization.id,
              email: invitee.email,
              role: targetRole,
            },
            headers: actor.headers(),
            asResponse: true,
          });
          expect(invite.status).toBe(allowed ? 200 : 403);
          const invitations = await getTestDatabase()
            .select()
            .from(invitation)
            .where(
              and(
                eq(invitation.organizationId, organization.id),
                eq(invitation.email, invitee.email),
              ),
            );
          if (allowed) {
            acceptedInvites.push(targetRole);
            expect(invitations).toHaveLength(1);
            const savedInvitation = invitations.at(0);
            expect(savedInvitation?.role).toBe(targetRole);
            if (!savedInvitation) {
              panic("Accepted invitation was not persisted");
            }
            const accept = await auth.api.acceptInvitation({
              body: { invitationId: savedInvitation.id },
              headers: invitee.headers(),
              asResponse: true,
            });
            expect(accept.status).toBe(200);
            const joined = await getTestDatabase()
              .select()
              .from(member)
              .where(
                and(
                  eq(member.organizationId, organization.id),
                  eq(member.userId, invitee.userId),
                ),
              );
            expect(joined).toHaveLength(1);
            expect(joined.at(0)?.role).toBe(targetRole);
            expect(isMemberRole(joined.at(0)?.role ?? "")).toBe(true);
            await invitee.setActiveOrganization(organization.id);
          } else {
            expect(invitations).toEqual([]);
          }
        }
        expect(acceptedAdds).toEqual([...expected]);
        expect(acceptedInvites).toEqual([...expected]);
        expect(acceptedUpdates).toEqual([...expected]);
      });
    }
  });
};

import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { leadingRows } from "@/api/lib/db/leading-rows";
import { updateOrganizationSsoRequirement } from "@/api/lib/db/sso-management";
import {
  approveOrganizationSsoPendingMember,
  countOrganizationActiveSeats,
  listOrganizationPendingSsoMembers,
  provisionSsoMemberOnSignIn,
  rejectOrganizationSsoPendingMember,
} from "@/api/lib/db/sso-provisioning";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const clock = createTestClock({
  start: Date.parse("2026-11-23T14:00:00.000Z"),
});
const unique = (prefix: string) =>
  `${prefix}-${Bun.randomUUIDv7().replaceAll("-", "").slice(-10)}`;

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const insertUser = async (email: string) => {
  const id = unique("user");
  await testDb.insert(user).values({
    id,
    name: "SSO User",
    email,
    emailVerified: true,
  });
  return brandPersistedUserId(id);
};

const insertOrg = async (name: string) => {
  const id = unique("org");
  await testDb.insert(organization).values({
    id,
    name,
    slug: id,
    createdAt: new Date(clock.now()),
  });
  const orgId = brandPersistedOrganizationId(id);
  await testDb.insert(organizationAccessStates).values({
    organizationId: orgId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  return orgId;
};

const pendingMembersOf = async (
  organizationId: Parameters<typeof listOrganizationPendingSsoMembers>[1],
) =>
  leadingRows(await listOrganizationPendingSsoMembers(testDb, organizationId));

describe("sso-provisioning", () => {
  test("enforces seat limits on JIT provisioning and gates approval until a seat opens", async () => {
    const adminId = await insertUser(`${unique("adm")}@bank.example.com`);
    const emp1 = await insertUser(`${unique("e1")}@bank.example.com`);
    const emp2 = await insertUser(`${unique("e2")}@bank.example.com`);
    const orgId = await insertOrg("Bank");

    await testDb.insert(member).values({
      id: unique("mem"),
      organizationId: orgId,
      userId: adminId,
      role: "owner",
      createdAt: new Date(clock.now()),
    });

    // Set jit_active with seatLimit = 2 (admin already occupies 1).
    const policy = await updateOrganizationSsoRequirement(testDb, {
      organizationId: orgId,
      requirement: "optional",
      provisioningMode: "jit_active",
      seatLimit: 2,
      recordAuditEvent: auditRecorderDouble(),
    });
    expect(policy.isOk()).toBe(true);

    // First employee activates automatically (seats: 2/2).
    const first = await provisionSsoMemberOnSignIn(testDb, {
      organizationId: orgId,
      userId: emp1,
      email: "emp1@bank.example.com",
      name: "Employee One",
      ssoProviderId: null,
      now: new Date(clock.now()),
    });
    expect(first.status).toBe("activated");
    expect(await countOrganizationActiveSeats(testDb, orgId)).toBe(2);

    // Second employee lands in pending (seat_limit_reached).
    const second = await provisionSsoMemberOnSignIn(testDb, {
      organizationId: orgId,
      userId: emp2,
      email: "emp2@bank.example.com",
      name: "Employee Two",
      ssoProviderId: null,
      now: new Date(clock.now()),
    });
    expect(second.status).toBe("pending");
    if (second.status !== "pending") {
      return;
    }
    expect(second.reason).toBe("seat_limit_reached");
    expect(await pendingMembersOf(orgId)).toHaveLength(1);

    // Admin approval is blocked while at 2/2 seats.
    const blocked = await approveOrganizationSsoPendingMember(testDb, {
      organizationId: orgId,
      pendingId: second.pendingId,
      reviewedBy: adminId,
      now: new Date(clock.now()),
      recordAuditEvent: auditRecorderDouble(),
    });
    expect(blocked.isErr()).toBe(true);
    if (blocked.isErr()) {
      expect(blocked.error.reason).toBe("seat_limit_reached");
    }

    // Remove emp1 to free a seat -> approval now succeeds.
    await testDb
      .delete(member)
      .where(and(eq(member.organizationId, orgId), eq(member.userId, emp1)));

    const approved = await approveOrganizationSsoPendingMember(testDb, {
      organizationId: orgId,
      pendingId: second.pendingId,
      reviewedBy: adminId,
      now: new Date(clock.now()),
      recordAuditEvent: auditRecorderDouble(),
    });
    expect(approved.isOk()).toBe(true);
    expect(await countOrganizationActiveSeats(testDb, orgId)).toBe(2);
    expect(await pendingMembersOf(orgId)).toHaveLength(0);
  });

  test("admin_approval queues users and reject leaves no membership", async () => {
    const adminId = await insertUser(`${unique("adm2")}@law.example.com`);
    const applicant = await insertUser(`${unique("app")}@law.example.com`);
    const orgId = await insertOrg("Law Firm");

    await updateOrganizationSsoRequirement(testDb, {
      organizationId: orgId,
      requirement: "optional",
      provisioningMode: "admin_approval",
      seatLimit: null,
      recordAuditEvent: auditRecorderDouble(),
    });

    const outcome = await provisionSsoMemberOnSignIn(testDb, {
      organizationId: orgId,
      userId: applicant,
      email: "applicant@law.example.com",
      name: "Applicant",
      ssoProviderId: null,
      now: new Date(clock.now()),
    });
    expect(outcome.status).toBe("pending");
    if (outcome.status !== "pending") {
      return;
    }
    expect(outcome.reason).toBe("admin_approval");

    const rejected = await rejectOrganizationSsoPendingMember(testDb, {
      organizationId: orgId,
      pendingId: outcome.pendingId,
      reviewedBy: adminId,
      now: new Date(clock.now()),
      recordAuditEvent: auditRecorderDouble(),
    });
    expect(rejected.isOk()).toBe(true);
    expect(await countOrganizationActiveSeats(testDb, orgId)).toBe(0);
    expect(await pendingMembersOf(orgId)).toHaveLength(0);
  });

  test.each([
    {
      reason: "admin_approval",
      policy: { provisioningMode: "admin_approval", seatLimit: null },
    },
    {
      reason: "seat_limit_reached",
      policy: { provisioningMode: "jit_active", seatLimit: 1 },
    },
  ] as const)(
    "a former member who signs in again asks to join like a newcomer: $reason",
    async ({ reason, policy }) => {
      const adminId = await insertUser(`${unique("adm3")}@law.example.com`);
      const returning = await insertUser(`${unique("ret")}@law.example.com`);
      const orgId = await insertOrg("Returning Firm");
      await testDb.insert(member).values({
        id: unique("mem"),
        organizationId: orgId,
        userId: adminId,
        role: "owner",
        createdAt: new Date(clock.now()),
      });
      const setPolicy = async (
        next: Pick<
          Parameters<typeof updateOrganizationSsoRequirement>[1],
          "provisioningMode" | "seatLimit"
        >,
      ) =>
        (
          await updateOrganizationSsoRequirement(testDb, {
            organizationId: orgId,
            requirement: "optional",
            ...next,
            recordAuditEvent: auditRecorderDouble(),
          })
        ).unwrap();
      const signIn = async (email: string, name: string, now: Date) =>
        await provisionSsoMemberOnSignIn(testDb, {
          organizationId: orgId,
          userId: returning,
          email,
          name,
          ssoProviderId: null,
          now,
        });
      const review = (pendingId: string) => ({
        organizationId: orgId,
        pendingId,
        reviewedBy: adminId,
        now: new Date(clock.now()),
        recordAuditEvent: auditRecorderDouble(),
      });
      const membership = and(
        eq(member.organizationId, orgId),
        eq(member.userId, returning),
      );

      await setPolicy({ provisioningMode: "admin_approval", seatLimit: null });
      const first = await signIn(
        "before@law.example.com",
        "Name Before",
        new Date("2026-01-01T00:00:00.000Z"),
      );
      if (first.status !== "pending") {
        panic("the first sign-in left no request");
      }
      (
        await approveOrganizationSsoPendingMember(
          testDb,
          review(first.pendingId),
        )
      ).unwrap();
      const later = new Date("2026-02-01T00:00:00.000Z");
      expect(
        await signIn("after@law.example.com", "Name After", later),
      ).toEqual({ status: "already_member" });

      await testDb.delete(member).where(membership);
      await setPolicy(policy);
      const again = await signIn("after@law.example.com", "Name After", later);
      if (again.status !== "pending") {
        panic("the later sign-in left no request");
      }
      const waiting = [
        {
          id: again.pendingId,
          userId: returning,
          email: "after@law.example.com",
          name: "Name After",
          reason,
          status: "pending" as const,
          createdAt: later.toISOString(),
        },
      ];
      expect(await listOrganizationPendingSsoMembers(testDb, orgId)).toEqual(
        waiting,
      );

      // Only a review of the new request counts, even with a seat to spare.
      await setPolicy({ provisioningMode: "admin_approval", seatLimit: null });
      for (const act of [
        approveOrganizationSsoPendingMember,
        rejectOrganizationSsoPendingMember,
      ]) {
        const late = await act(testDb, review(first.pendingId));
        expect(late.isErr() && late.error.reason).toBe("pending_not_found");
      }
      expect(await testDb.$count(member, membership)).toBe(0);
      expect(await listOrganizationPendingSsoMembers(testDb, orgId)).toEqual(
        waiting,
      );

      (
        await approveOrganizationSsoPendingMember(
          testDb,
          review(again.pendingId),
        )
      ).unwrap();
      expect(await testDb.$count(member, membership)).toBe(1);
    },
  );

  test.each(["admin_approval", "jit_active"] as const)(
    "a deleted account is answered like an uninvited person: %s",
    async (provisioningMode) => {
      const present = await insertUser(`${unique("pre")}@law.example.com`);
      const deleted = await insertUser(`${unique("del")}@law.example.com`);
      await testDb
        .update(user)
        .set({ deletedAt: new Date(clock.now()) })
        .where(eq(user.id, deleted));
      const orgId = await insertOrg("Answering Firm");
      const signIn = async (
        userId: typeof present,
        mode: "invite_only" | typeof provisioningMode,
      ) => {
        (
          await updateOrganizationSsoRequirement(testDb, {
            organizationId: orgId,
            requirement: "optional",
            provisioningMode: mode,
            seatLimit: null,
            recordAuditEvent: auditRecorderDouble(),
          })
        ).unwrap();
        return await provisionSsoMemberOnSignIn(testDb, {
          organizationId: orgId,
          userId,
          email: "person@law.example.com",
          name: "Fixture Person",
          ssoProviderId: null,
          now: new Date(clock.now()),
        });
      };

      const uninvited = await signIn(present, "invite_only");
      expect(uninvited).toEqual({ status: "invite_only" });
      expect(await signIn(deleted, provisioningMode)).toEqual(uninvited);
      expect(await listOrganizationPendingSsoMembers(testDb, orgId)).toEqual(
        [],
      );
      expect(await countOrganizationActiveSeats(testDb, orgId)).toBe(0);
    },
  );

  test("a rejected person who signs in again keeps their request and its date", async () => {
    const adminId = await insertUser(`${unique("adm4")}@law.example.com`);
    const applicant = await insertUser(`${unique("rej")}@law.example.com`);
    const orgId = await insertOrg("Rejecting Firm");
    await updateOrganizationSsoRequirement(testDb, {
      organizationId: orgId,
      requirement: "optional",
      provisioningMode: "admin_approval",
      seatLimit: null,
      recordAuditEvent: auditRecorderDouble(),
    });
    const requestedAt = new Date("2026-01-01T00:00:00.000Z");
    const signIn = async (now: Date) =>
      await provisionSsoMemberOnSignIn(testDb, {
        organizationId: orgId,
        userId: applicant,
        email: "applicant@law.example.com",
        name: "Fixture Person",
        ssoProviderId: null,
        now,
      });
    const first = await signIn(requestedAt);
    if (first.status !== "pending") {
      panic("the first sign-in left no request");
    }
    (
      await rejectOrganizationSsoPendingMember(testDb, {
        organizationId: orgId,
        pendingId: first.pendingId,
        reviewedBy: adminId,
        now: new Date(clock.now()),
        recordAuditEvent: auditRecorderDouble(),
      })
    ).unwrap();

    expect(await signIn(new Date("2026-02-01T00:00:00.000Z"))).toEqual(first);
    expect(await listOrganizationPendingSsoMembers(testDb, orgId)).toEqual([
      expect.objectContaining({
        id: first.pendingId,
        createdAt: requestedAt.toISOString(),
      }),
    ]);
    expect(await countOrganizationActiveSeats(testDb, orgId)).toBe(0);
  });
});

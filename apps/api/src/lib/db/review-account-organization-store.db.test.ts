import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { invitation, member, organization, user } from "@/api/db/auth-schema";
import {
  agentSkills,
  auditLogs,
  documentTypes,
  organizationAccessStates,
} from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createReviewAccountOrganizationStore } from "@/api/lib/db/review-account-organization-store";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import {
  bindReviewAccountOrganizationStore,
  provisionReviewAccount,
  setReviewAccountPassword,
} from "@/api/scripts/review-account.logic";
import type { ReviewAccountStore } from "@/api/scripts/review-account.logic";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await getTestDb();
});

afterAll(async () => {
  await releaseTestDb();
});

/** The command's store over the test database: accounts as plain rows. */
const createStore = (): ReviewAccountStore => ({
  ...bindReviewAccountOrganizationStore(
    // The PGlite database stands in for the owner connection db/root.ts binds.
    createReviewAccountOrganizationStore(
      asTestRaw<Parameters<typeof createReviewAccountOrganizationStore>[0]>(
        testDb,
      ),
    ),
  ),
  acceptProfessionalUse: async () => undefined,
  findUserIdByEmail: async (email) =>
    (
      await testDb
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, email))
    ).at(0)?.id ?? null,
  hasTwoFactorEnabled: async (userId) =>
    (
      await testDb
        .select({ enabled: user.twoFactorEnabled })
        .from(user)
        .where(eq(user.id, userId))
    ).at(0)?.enabled === true,
  createUser: async (email) => {
    const id = mintAuthProviderIdValue();
    await testDb.insert(user).values({
      id,
      email,
      name: "Reviewer",
      emailVerified: true,
    });
    return id;
  },
  setPassword: async () => undefined,
  revokeSessions: async () => 0,
  revokeVerifications: async () => 0,
});

describe("review account provisioning store", () => {
  test("creates the account's organization and owner once, with audit events", async () => {
    const organizationId = mintAuthProviderIdValue();
    const config = {
      email: `review-${organizationId.toLowerCase()}@example.test`,
      organizationId,
    };
    const store = createStore();

    const first = await provisionReviewAccount({
      config,
      demoEmail: undefined,
      store,
    });
    expect(first).toEqual(
      Result.ok({
        outcome: "provisioned",
        user: "created",
        organization: "created",
        membership: "created",
        verificationsRevoked: 0,
        invitationsCanceled: 0,
      }),
    );

    const snapshot = async () => {
      const branded = brandPersistedOrganizationId(organizationId);
      return {
        organizations: await testDb
          .select({ id: organization.id, name: organization.name })
          .from(organization)
          .where(eq(organization.id, organizationId)),
        members: await testDb
          .select({ role: member.role, userId: member.userId })
          .from(member)
          .where(eq(member.organizationId, organizationId)),
        accessStates: (
          await testDb
            .select({ id: organizationAccessStates.organizationId })
            .from(organizationAccessStates)
            .where(eq(organizationAccessStates.organizationId, branded))
        ).length,
        documentTypes: (
          await testDb
            .select({ key: documentTypes.key })
            .from(documentTypes)
            .where(eq(documentTypes.organizationId, branded))
        ).length,
        skills: (
          await testDb
            .select({ id: agentSkills.id })
            .from(agentSkills)
            .where(eq(agentSkills.organizationId, branded))
        ).length,
        audit: (
          await testDb
            .select({
              action: auditLogs.action,
              resourceType: auditLogs.resourceType,
              metadata: auditLogs.metadata,
            })
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, branded))
        )
          // The seeded default skills record their own creation events.
          .filter(
            (row) =>
              row.resourceType === AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          )
          .map((row) => `${row.action}:${String(row.metadata?.["cause"])}`)
          .toSorted(),
        auditTotal: (
          await testDb
            .select({ id: auditLogs.id })
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, branded))
        ).length,
      };
    };

    const created = await snapshot();
    const ownerId = await store.findUserIdByEmail(normalizeEmail(config.email));
    expect(created.organizations).toEqual([
      { id: organizationId, name: "Sample law firm" },
    ]);
    expect(created.members).toEqual([{ role: "owner", userId: ownerId ?? "" }]);
    expect(created.accessStates).toBe(1);
    expect(created.documentTypes).toBeGreaterThan(0);
    expect(created.skills).toBeGreaterThan(0);
    expect(created.audit).toEqual([
      "create:review_account_organization_created",
      "update:review_account_owner_added",
    ]);

    const second = await provisionReviewAccount({
      config,
      demoEmail: undefined,
      store,
    });
    expect(second).toEqual(
      Result.ok({
        outcome: "provisioned",
        user: "existing",
        organization: "existing",
        membership: "existing",
        verificationsRevoked: 0,
        invitationsCanceled: 0,
      }),
    );
    expect(await snapshot()).toEqual(created);
  });

  test("promotes an existing sole member to owner, with an audit event", async () => {
    const store = createStore();
    const organizationId = mintAuthProviderIdValue();
    const email = `review-${organizationId.toLowerCase()}@example.test`;
    const userId = await store.createUser(email);
    // An organization whose sole membership is not the owner role, as a
    // manual setup could leave it.
    await testDb.insert(organization).values({
      id: organizationId,
      name: "Existing",
      slug: `existing-${organizationId.toLowerCase()}`,
      createdAt: new Date(),
    });
    await testDb.insert(member).values({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role: "member",
      createdAt: new Date(),
    });
    const result = await provisionReviewAccount({
      config: { email, organizationId },
      demoEmail: undefined,
      store,
    });
    expect(result).toMatchObject({ value: { membership: "promoted" } });
    expect(await store.listMembers(organizationId)).toEqual([
      { userId, role: "owner" },
    ]);
    const branded = brandPersistedOrganizationId(organizationId);
    const causes = (
      await testDb
        .select({ metadata: auditLogs.metadata })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, branded))
    ).map((row) => String(row.metadata?.["cause"]));
    expect(causes).toContain("review_account_owner_promoted");
  });

  test("cancels pending invitations into the organization, with an audit event", async () => {
    const store = createStore();
    const organizationId = mintAuthProviderIdValue();
    const email = `review-${organizationId.toLowerCase()}@example.test`;
    const userId = await store.createUser(email);
    await store.createOrganization({ organizationId, ownerUserId: userId });
    await testDb.insert(invitation).values({
      id: mintAuthProviderIdValue(),
      organizationId,
      email: "guest@example.test",
      role: "member",
      status: "pending",
      inviterId: userId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      createdAt: new Date(),
    });
    const result = await provisionReviewAccount({
      config: { email, organizationId },
      demoEmail: undefined,
      store,
    });
    expect(result).toMatchObject({ value: { invitationsCanceled: 1 } });
    expect(
      (
        await testDb
          .select({ status: invitation.status })
          .from(invitation)
          .where(eq(invitation.organizationId, organizationId))
      ).map((row) => row.status),
    ).toEqual([]);
    const causes = (
      await testDb
        .select({ metadata: auditLogs.metadata })
        .from(auditLogs)
        .where(
          eq(
            auditLogs.organizationId,
            brandPersistedOrganizationId(organizationId),
          ),
        )
    ).map((row) => String(row.metadata?.["cause"]));
    expect(causes).toContain("review_account_invitations_canceled");
  });

  test("records one audit event for a password set, naming no password", async () => {
    const organizationId = mintAuthProviderIdValue();
    const config = {
      email: `review-${organizationId.toLowerCase()}@example.test`,
      organizationId,
    };
    const passwords: string[] = [];
    const store: ReviewAccountStore = {
      ...createStore(),
      setPassword: async ({ password }) => {
        passwords.push(password);
      },
      revokeSessions: async () => 2,
      revokeVerifications: async () => 1,
    };
    expect(
      Result.isOk(
        await provisionReviewAccount({ config, demoEmail: undefined, store }),
      ),
    ).toBe(true);
    const password = "review store fixture password";
    const branded = brandPersistedOrganizationId(organizationId);
    const passwordEvents = async () =>
      await testDb
        .select({
          userId: auditLogs.userId,
          action: auditLogs.action,
          resourceType: auditLogs.resourceType,
          resourceId: auditLogs.resourceId,
          metadata: auditLogs.metadata,
          performerType: auditLogs.performerType,
          performerId: auditLogs.performerId,
          triggerType: auditLogs.triggerType,
          triggerSource: auditLogs.triggerSource,
        })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, branded))
        .then((rows) =>
          rows.filter((row) => row.metadata?.["operation"] === "set-password"),
        );
    expect(await passwordEvents()).toEqual([]);

    expect(
      await setReviewAccountPassword({
        config,
        demoEmail: undefined,
        password,
        store,
      }),
    ).toEqual(
      Result.ok({
        outcome: "password-set",
        sessionsRevoked: 2,
        verificationsRevoked: 1,
      }),
    );
    expect(passwords).toEqual([password]);
    const events = await passwordEvents();
    expect(events).toEqual([
      {
        userId: TENANT_SYSTEM_ACTOR.reviewAccountOperator,
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        metadata: {
          operation: "set-password",
          sessionsRevoked: 2,
          verificationsRevoked: 1,
        },
        performerType: "service",
        performerId: TENANT_SYSTEM_ACTOR.reviewAccountOperator,
        triggerType: "system",
        triggerSource: "review-account-operator",
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(password);

    // A refused entry records nothing.
    expect(
      Result.isError(
        await setReviewAccountPassword({
          config,
          demoEmail: undefined,
          password: `${password}\u007f`,
          store,
        }),
      ),
    ).toBe(true);
    expect(await passwordEvents()).toEqual(events);
    expect(passwords).toEqual([password]);
  });

  test("refuses an enrolled account and one that belongs elsewhere, writing nothing", async () => {
    const store = createStore();
    for (const shape of ["two-factor", "other-organization"] as const) {
      const organizationId = mintAuthProviderIdValue();
      const email = `review-${organizationId.toLowerCase()}@example.test`;
      const userId = await store.createUser(email);
      if (shape === "two-factor") {
        await testDb
          .update(user)
          .set({ twoFactorEnabled: true })
          .where(eq(user.id, userId));
      } else {
        await store.createOrganization({
          organizationId: mintAuthProviderIdValue(),
          ownerUserId: userId,
        });
      }
      const result = await provisionReviewAccount({
        config: { email, organizationId },
        demoEmail: undefined,
        store,
      });
      expect(Result.isError(result) && result.error.code).toBe(
        shape === "two-factor"
          ? "two-factor-enabled"
          : "account-in-other-organization",
      );
      expect(await store.organizationExists(organizationId)).toBe(false);
    }
  });
});

import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, or } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  account,
  invitation,
  member,
  organization,
  session,
  user,
  verification,
} from "@/api/db/auth-schema";
import {
  agentSkills,
  auditLogs,
  documentTypes,
  organizationAccessStates,
} from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { AUTH_DATABASE_ADAPTER_OPTIONS } from "@/api/lib/auth-adapter-options";
import { withPublishedAdapterTransactions } from "@/api/lib/auth/auth-adapter-transaction";
import { createReviewAccountOrganizationStore } from "@/api/lib/db/review-account-organization-store";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import {
  bindReviewAccountOrganizationStore,
  createReviewAccountAuthStore,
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

/** The organization half over the test database. */
const bindOrganizations = () =>
  bindReviewAccountOrganizationStore(
    // The PGlite database stands in for the owner connection db/root.ts binds.
    createReviewAccountOrganizationStore(
      asTestRaw<Parameters<typeof createReviewAccountOrganizationStore>[0]>(
        testDb,
      ),
    ),
  );

/** The command's store over the test database: accounts as plain rows. */
const createStore = (): ReviewAccountStore => ({
  ...bindOrganizations(),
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
  setPassword: async () => ({ sessionsRevoked: 0, verificationsRevoked: 0 }),
  revokeVerifications: async () => 0,
});

/**
 * The command's store with its account half written through a Better Auth
 * instance whose Drizzle adapter runs on the test database, published the
 * way the API's own adapter is, so the audit event joins its transaction.
 */
const createAuthStore = async ({
  failAuditWrite,
}: {
  /** The audit row is written, then the write fails. */
  failAuditWrite: boolean;
}) => {
  const auth = betterAuth({
    baseURL: "http://localhost:3001",
    secret: "review-account-store-test-secret-long-enough",
    database: drizzleAdapter(
      withPublishedAdapterTransactions(asTestRaw<RootDatabase>(testDb)),
      AUTH_DATABASE_ADAPTER_OPTIONS,
    ),
    emailAndPassword: { enabled: true },
  });
  const context = await auth.$context;
  const { recordPasswordSet, ...organizations } = bindOrganizations();
  const plain = createStore();
  const store: ReviewAccountStore = {
    ...organizations,
    ...createReviewAccountAuthStore(context, {
      createUser: plain.createUser,
      recordPasswordSet: async (event) => {
        await recordPasswordSet(event);
        if (failAuditWrite) {
          throw new Error("audit write failed");
        }
      },
    }),
    acceptProfessionalUse: plain.acceptProfessionalUse,
  };
  return { context, store };
};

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

  /** A provisioned review account with open sessions and outstanding codes. */
  const provisionWithCredentials = async (
    store: ReviewAccountStore,
    context: Awaited<ReturnType<typeof createAuthStore>>["context"],
  ) => {
    // A deployment holds at most one password account; an earlier test's
    // review account gives way to this one.
    await testDb.delete(account).where(eq(account.providerId, "credential"));
    const organizationId = mintAuthProviderIdValue();
    const config = {
      email: `review-${organizationId.toLowerCase()}@example.test`,
      organizationId,
    };
    expect(
      Result.isOk(
        await provisionReviewAccount({ config, demoEmail: undefined, store }),
      ),
    ).toBe(true);
    const userId =
      (await store.findUserIdByEmail(normalizeEmail(config.email))) ?? "";
    const issueCredentials = async () => {
      await context.internalAdapter.createSession(userId);
      await context.internalAdapter.createSession(userId);
      // Unexpired whenever the test runs; only their deletion matters.
      const expiresAt = new Date("2100-01-01T00:00:00.000Z");
      await context.internalAdapter.createVerificationValue({
        identifier: `reset-password:${mintAuthProviderIdValue()}`,
        value: userId,
        expiresAt,
      });
      await context.internalAdapter.createVerificationValue({
        identifier: `forget-password-otp-${config.email}`,
        value: "123456:0",
        expiresAt,
      });
    };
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
        .where(
          eq(
            auditLogs.organizationId,
            brandPersistedOrganizationId(organizationId),
          ),
        )
        .then((rows) =>
          rows.filter((row) => row.metadata?.["operation"] === "set-password"),
        );
    const credentialState = async () => ({
      hash: (
        await testDb
          .select({ password: account.password })
          .from(account)
          .where(
            and(
              eq(account.userId, userId),
              eq(account.providerId, "credential"),
            ),
          )
      ).map((row) => row.password),
      sessions: (
        await testDb
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, userId))
      )
        .map((row) => row.id)
        .toSorted(),
      verifications: (
        await testDb
          .select({ id: verification.id })
          .from(verification)
          .where(
            or(
              eq(verification.value, userId),
              eq(
                verification.identifier,
                `forget-password-otp-${config.email}`,
              ),
            ),
          )
      ).length,
    });
    return {
      config,
      organizationId,
      userId,
      issueCredentials,
      passwordEvents,
      credentialState,
    };
  };

  test("sets the password, ends sessions, deletes codes and records one audit event", async () => {
    const { context, store } = await createAuthStore({
      failAuditWrite: false,
    });
    const {
      config,
      organizationId,
      issueCredentials,
      passwordEvents,
      credentialState,
    } = await provisionWithCredentials(store, context);
    await issueCredentials();
    expect(await passwordEvents()).toEqual([]);
    const password = "review store fixture password";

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
        verificationsRevoked: 2,
      }),
    );
    const state = await credentialState();
    expect(state.sessions).toEqual([]);
    expect(state.verifications).toBe(0);
    expect(state.hash).toHaveLength(1);
    const [hash] = state.hash;
    expect(
      hash !== null &&
        hash !== undefined &&
        (await context.password.verify({ hash, password })),
    ).toBe(true);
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
          verificationsRevoked: 2,
        },
        performerType: "service",
        performerId: TENANT_SYSTEM_ACTOR.reviewAccountOperator,
        triggerType: "system",
        triggerSource: "review-account-operator",
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(password);
    expect(JSON.stringify(events)).not.toContain(hash ?? "");

    // A refused entry records nothing and changes nothing.
    expect(
      Result.isError(
        await setReviewAccountPassword({
          config,
          demoEmail: undefined,
          password: `${password}\u200b`,
          store,
        }),
      ),
    ).toBe(true);
    expect(await passwordEvents()).toEqual(events);
    expect(await credentialState()).toEqual(state);
  });

  test("a failed audit write leaves the password, sessions and codes unchanged", async () => {
    const working = await createAuthStore({ failAuditWrite: false });
    const { config, issueCredentials, passwordEvents, credentialState } =
      await provisionWithCredentials(working.store, working.context);
    const password = "review store fixture password";
    expect(
      Result.isOk(
        await setReviewAccountPassword({
          config,
          demoEmail: undefined,
          password,
          store: working.store,
        }),
      ),
    ).toBe(true);
    await issueCredentials();
    const before = await credentialState();
    const events = await passwordEvents();
    expect(before.sessions).toHaveLength(2);
    expect(before.verifications).toBe(2);
    expect(events).toHaveLength(1);

    const failing = await createAuthStore({ failAuditWrite: true });
    const failed = setReviewAccountPassword({
      config,
      demoEmail: undefined,
      password: "another review store fixture password",
      store: failing.store,
    });
    expect(await rejectionOf(failed)).toHaveProperty(
      "message",
      "audit write failed",
    );
    expect(await credentialState()).toEqual(before);
    expect(await passwordEvents()).toEqual(events);
    const [hash] = before.hash;
    expect(
      hash !== null &&
        hash !== undefined &&
        (await working.context.password.verify({ hash, password })),
    ).toBe(true);
  });

  test("a failed audit write on a first password leaves no credential account", async () => {
    const failing = await createAuthStore({ failAuditWrite: true });
    const { config, issueCredentials, passwordEvents, credentialState } =
      await provisionWithCredentials(failing.store, failing.context);
    await issueCredentials();
    const before = await credentialState();
    // No credential account yet, so the password is linked, not updated.
    expect(before.hash).toEqual([]);
    expect(before.sessions).toHaveLength(2);
    expect(before.verifications).toBe(2);

    const failed = setReviewAccountPassword({
      config,
      demoEmail: undefined,
      password: "review store fixture password",
      store: failing.store,
    });
    expect(await rejectionOf(failed)).toHaveProperty(
      "message",
      "audit write failed",
    );
    expect(await credentialState()).toEqual(before);
    expect(await passwordEvents()).toEqual([]);
  });

  test("refuses to record a password set outside the adapter transaction", async () => {
    const { context, store } = await createAuthStore({
      failAuditWrite: false,
    });
    const { organizationId, passwordEvents } = await provisionWithCredentials(
      store,
      context,
    );
    const { recordPasswordSet } = bindOrganizations();
    expect(
      await rejectionOf(
        recordPasswordSet({
          organizationId,
          sessionsRevoked: 0,
          verificationsRevoked: 0,
        }),
      ),
    ).toHaveProperty(
      "message",
      "Expected to run inside a Better Auth adapter transaction",
    );
    expect(await passwordEvents()).toEqual([]);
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

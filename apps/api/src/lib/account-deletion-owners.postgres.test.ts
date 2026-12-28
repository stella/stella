import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { DESKTOP_RUNNER_PROTOCOL } from "@stll/api-contract/desktop-runner";
import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  member,
  organization,
  ssoProvider,
  user,
  verification,
} from "@/api/db/auth-schema";
import { accountDeletionRequests, desktopRunners } from "@/api/db/schema";
import { ACCOUNT_DELETION_ERROR_CODE } from "@/api/lib/account-deletion-steps";
import { getAuth } from "@/api/lib/auth";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { deleteOrganizationSsoProvider } from "@/api/lib/db/sso-management";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { lockLegalHoldOrganization } from "@/api/lib/workspaces/legal-holds/holds";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { signInHuman } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { createDirectory } from "@/api/tests/helpers/scim-directory";
import {
  fixtureOidcConfig,
  IDP_ORIGIN,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: each case signs people in by email code against Postgres.
setDefaultTimeout(120_000);

/** The backend that waits for a lock `holderPid` holds. */
const backendWaitingFor = async (db: GatedTestDb, holderPid: number) =>
  await waitForExternalState({
    description: "a backend waits for the holder",
    intervalMs: 10,
    timeoutMs: 20_000,
    read: async () => {
      const [row] = await db.execute<{ pid: number }>(
        sql`SELECT pid FROM pg_stat_activity WHERE ${holderPid} = ANY(pg_blocking_pids(pid)) LIMIT 1`,
      );
      return row?.pid;
    },
  });

/** An organization with two owners who can both sign in. */
const createOwners = async (db: GatedTestDb) => {
  const { organizationId, owner, domain } = await createDirectory("two-owners");
  const colleague = await signInHuman(`owner-${unique()}@${domain}`);
  await db.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId: colleague.userId,
    role: "owner",
    createdAt: new Date(0),
  });
  // Clearing a paired computer writes an audit entry, which names the
  // organization late in the deletion.
  await db.insert(desktopRunners).values({
    userId: owner.userId,
    organizationId,
    desktopId: Bun.randomUUIDv7(),
    deviceJkt: "jkt",
    keyId: "key",
    sessionId: Bun.randomUUIDv7(),
    instanceId: "api-test",
    connection: "connected",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [],
    connectedAt: new Date(0),
    lastSeenAt: new Date(0),
  });
  return { organizationId, owner, colleague };
};

type Owner = { userId: string; email: string };

/** Everything up to the deletion itself: the person asked for a code. */
const prepareDeletion = async ({ userId, email }: Owner) => {
  const otp = await createConfirmationOtp({ purpose: "delete-account", email });
  const code = Result.isOk(otp) ? otp.value : panic(otp.error.message);
  return async () =>
    await verifyAndDeleteUser(brandPersistedUserId(userId), email, code);
};

/**
 * Hold the code's row: a deletion then pauses once it has every lock it takes
 * before reading the code.
 */
const holdCode = async (codeDb: GatedTestDb, { email }: Owner) => {
  const held = Promise.withResolvers<number>();
  const release = Promise.withResolvers<undefined>();
  const holder = codeDb.transaction(async (tx) => {
    const [row] = await tx
      .select({ pid: sql<number>`pg_backend_pid()` })
      .from(verification)
      .where(eq(verification.identifier, `delete-account:${email}`))
      .for("share");
    held.resolve(row?.pid ?? panic("The code has no row"));
    await release.promise;
  });
  return {
    pid: await held.promise,
    release: async () => {
      release.resolve(undefined);
      await holder;
    },
  };
};

const cleanUp = async (
  db: GatedTestDb,
  organizationId: string,
  owners: readonly Owner[],
) => {
  const userIds = owners.map(({ userId }) => userId);
  await deleteOrganizationsForTest(db, [organizationId]);
  await db
    .delete(accountDeletionRequests)
    .where(inArray(accountDeletionRequests.userId, userIds));
  await db.delete(user).where(inArray(user.id, userIds));
};

const isDeleted = async (db: GatedTestDb, { userId }: Owner) => {
  const [account] = await db
    .select({ deletedAt: user.deletedAt })
    .from(user)
    .where(eq(user.id, userId));
  return (account ?? panic("The account has no row")).deletedAt !== null;
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("an owner's account deletion (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests).toBe(true);
    });
  });
} else {
  describe("an owner's account deletion (postgres)", () => {
    test("two owners deleting their accounts at once leave one owner", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: codeDb } = openClient();
        const { organizationId, owner, colleague } = await createOwners(db);
        const deleteOwner = await prepareDeletion(owner);
        const deleteColleague = await prepareDeletion(colleague);
        const code = await holdCode(codeDb, owner);
        try {
          const first = deleteOwner();
          const firstPid = await backendWaitingFor(db, code.pid);
          const second = deleteColleague();
          await backendWaitingFor(db, firstPid);
          await code.release();

          const [deleted, refused] = await Promise.all([first, second]);
          expect(Result.isOk(deleted)).toBe(true);
          expect(Result.isError(refused) && refused.error).toMatchObject({
            status: 400,
            code: ACCOUNT_DELETION_ERROR_CODE.soleOwner,
          });
          expect(await isDeleted(db, owner)).toBe(true);
          expect(await isDeleted(db, colleague)).toBe(false);
          expect(
            await db
              .select({ userId: member.userId })
              .from(member)
              .where(
                and(
                  eq(member.organizationId, organizationId),
                  eq(member.role, "owner"),
                ),
              ),
          ).toEqual([{ userId: colleague.userId }]);
        } finally {
          await code.release();
          await cleanUp(db, organizationId, [owner, colleague]);
        }
      });
    });

    test("completes when the other owner deletes the organization meanwhile", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: codeDb } = openClient();
        const { organizationId, owner, colleague } = await createOwners(db);
        const deleteOwner = await prepareDeletion(owner);
        const code = await holdCode(codeDb, owner);
        try {
          const accountDeletion = deleteOwner();
          const deletionPid = await backendWaitingFor(db, code.pid);
          const organizationDeletion = getAuth().api.deleteOrganization({
            body: { organizationId },
            headers: colleague.headers(),
            asResponse: true,
          });
          await backendWaitingFor(db, deletionPid);
          await code.release();

          const [deleted, response] = await Promise.all([
            accountDeletion,
            organizationDeletion,
          ]);
          expect(Result.isOk(deleted)).toBe(true);
          expect(response.status).toBe(200);
          expect(await isDeleted(db, owner)).toBe(true);
          expect(
            await db.$count(organization, eq(organization.id, organizationId)),
          ).toBe(0);
        } finally {
          await code.release();
          await cleanUp(db, organizationId, [owner, colleague]);
        }
      });
    });

    test("a provider the owner connected is removed after it, not during it", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: codeDb } = openClient();
        const { db: settingsDb } = openClient();
        const { organizationId, owner, colleague } = await createOwners(db);
        const providerId = `sso_${unique()}`;
        await db.insert(ssoProvider).values({
          id: Bun.randomUUIDv7(),
          providerId,
          organizationId,
          userId: owner.userId,
          issuer: IDP_ORIGIN,
          domain: "example.test",
          oidcConfig: fixtureOidcConfig(),
        });
        const deleteOwner = await prepareDeletion(owner);
        const code = await holdCode(codeDb, owner);
        try {
          const accountDeletion = deleteOwner();
          const deletionPid = await backendWaitingFor(db, code.pid);
          const removal = deleteOrganizationSsoProvider(settingsDb, {
            organizationId,
            providerId,
            recordAuditEvent: auditRecorderDouble(),
          });
          // Waiting here, the removal holds nothing the deletion still needs.
          await backendWaitingFor(db, deletionPid);
          await code.release();

          const [deleted, removed] = await Promise.all([
            accountDeletion,
            removal,
          ]);
          expect(Result.isOk(deleted)).toBe(true);
          expect(Result.isOk(removed)).toBe(true);
          expect(await isDeleted(db, owner)).toBe(true);
          expect(
            await db.$count(
              ssoProvider,
              eq(ssoProvider.organizationId, organizationId),
            ),
          ).toBe(0);
        } finally {
          await code.release();
          await cleanUp(db, organizationId, [owner, colleague]);
        }
      });
    });

    test("asks for a retry while the organization is deleted, and then completes", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: fenceDb } = openClient();
        const { organizationId, owner, colleague } = await createOwners(db);
        const deleteOwner = await prepareDeletion(owner);
        // The organization's deletion pauses at the hold fence, with the
        // organization already locked.
        const fenced = Promise.withResolvers<number>();
        const releaseFence = Promise.withResolvers<undefined>();
        const fence = fenceDb.transaction(async (driverTx) => {
          await lockLegalHoldOrganization({
            tx: testTransaction(driverTx),
            organizationId,
          });
          const [row] = await driverTx
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(user)
            .where(eq(user.id, owner.userId));
          fenced.resolve(row?.pid ?? panic("The owner has no row"));
          await releaseFence.promise;
        });
        try {
          const fencePid = await fenced.promise;
          const organizationDeletion = getAuth().api.deleteOrganization({
            body: { organizationId },
            headers: colleague.headers(),
            asResponse: true,
          });
          await backendWaitingFor(db, fencePid);
          const refused = await deleteOwner();
          expect(Result.isError(refused) ? refused.error : null).toMatchObject({
            status: 409,
            retryable: true,
          });
          expect(await isDeleted(db, owner)).toBe(false);
          releaseFence.resolve(undefined);
          expect((await organizationDeletion).status).toBe(200);

          // The refusal left the code as it was.
          expect(Result.isOk(await deleteOwner())).toBe(true);
          expect(await isDeleted(db, owner)).toBe(true);
        } finally {
          releaseFence.resolve(undefined);
          await Promise.allSettled([fence]);
          await cleanUp(db, organizationId, [owner, colleague]);
        }
      });
    });
  });
}

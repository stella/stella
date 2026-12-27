import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  member,
  organization,
  organizationSsoPendingMember,
  user,
  verification,
} from "@/api/db/auth-schema";
import {
  accountDeletionRequests,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { updateOrganizationSsoRequirement } from "@/api/lib/db/sso-management";
import {
  approveOrganizationSsoPendingMember,
  provisionSsoMemberOnSignIn,
} from "@/api/lib/db/sso-provisioning";
import type {
  SsoProvisioningOutcome,
  SsoProvisioningTx,
} from "@/api/lib/db/sso-provisioning";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: each case runs a whole account deletion against Postgres.
setDefaultTimeout(120_000);

type Settled = { done: boolean };

const track = <T>(run: () => Promise<T>) => {
  const settled: Settled = { done: false };
  const finish = async () => {
    try {
      return await run();
    } finally {
      settled.done = true;
    }
  };
  return { work: finish(), settled };
};

/** Resolves once a backend waits for `holderPid`, or `other` has settled. */
const waitsOrSettles = async (
  db: GatedTestDb,
  holderPid: number,
  other: Settled,
) =>
  await waitForExternalState({
    description: "the second transaction waits for the first or finishes",
    intervalMs: 10,
    timeoutMs: 20_000,
    read: async () => {
      if (other.done) {
        return { pid: null };
      }
      const [row] = await db.execute<{ pid: number }>(
        sql`SELECT pid FROM pg_stat_activity WHERE ${holderPid} = ANY(pg_blocking_pids(pid)) LIMIT 1`,
      );
      return row;
    },
  });

const backendPid = async (tx: Pick<SsoProvisioningTx, "select">) => {
  const [row] = await tx
    .select({ pid: sql<number>`pg_backend_pid()` })
    .from(user)
    .limit(1);
  return row?.pid ?? panic("Postgres names no backend");
};

const seed = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const ownerId = mintAuthProviderId<"user">();
  const suffix = Bun.randomUUIDv7().replaceAll("-", "");
  const email = `person-${suffix}@example.test`;
  await db.insert(organization).values({
    id: organizationId,
    name: "Provisioning",
    slug: `provisioning-${suffix}`,
    createdAt: new Date(0),
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(user).values([
    { id: userId, name: "Person", email, emailVerified: true },
    { id: ownerId, name: "Owner", email: `owner-${suffix}@example.test` },
  ]);
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId: ownerId,
    role: "owner",
    createdAt: new Date(0),
  });
  const setMode = async (provisioningMode: "admin_approval" | "jit_active") =>
    (
      await updateOrganizationSsoRequirement(db, {
        organizationId,
        requirement: "optional",
        provisioningMode,
        seatLimit: null,
        recordAuditEvent: auditRecorderDouble(),
      })
    ).unwrap();
  const signIn = async (
    signInDb: GatedTestDb,
    recordOutcome?: (
      tx: SsoProvisioningTx,
      outcome: SsoProvisioningOutcome,
    ) => Promise<void>,
  ) =>
    await provisionSsoMemberOnSignIn(signInDb, {
      organizationId,
      userId,
      email,
      name: "Person",
      ssoProviderId: null,
      ...(recordOutcome === undefined ? {} : { recordOutcome }),
    });
  return { email, organizationId, ownerId, setMode, signIn, userId };
};

type Seeded = Awaited<ReturnType<typeof seed>>;

/** Approved once, then no longer a member. */
const becomeFormerMember = async (
  db: GatedTestDb,
  { organizationId, ownerId, setMode, signIn, userId }: Seeded,
) => {
  await setMode("admin_approval");
  const first = await signIn(db);
  if (first.status !== "pending") {
    panic("the first sign-in left no request");
  }
  (
    await approveOrganizationSsoPendingMember(db, {
      organizationId,
      pendingId: first.pendingId,
      reviewedBy: ownerId,
      recordAuditEvent: auditRecorderDouble(),
    })
  ).unwrap();
  await db.delete(member).where(eq(member.userId, userId));
};

const CASES = [
  {
    person: "a returning person",
    outcome: "pending",
    prepare: becomeFormerMember,
  },
  {
    person: "a first request",
    outcome: "pending",
    prepare: async (_db: GatedTestDb, { setMode }: Seeded) => {
      await setMode("admin_approval");
    },
  },
  {
    person: "automatic joining",
    outcome: "activated",
    prepare: async (_db: GatedTestDb, { setMode }: Seeded) => {
      await setMode("jit_active");
    },
  },
] as const;

const confirmationCode = async (email: string) =>
  (await createConfirmationOtp({ purpose: "delete-account", email })).unwrap();

/** What the person holds in the organization, as this handle sees it. */
const standingOf = async (
  db: Pick<SsoProvisioningTx, "select">,
  { userId }: Seeded,
) => ({
  requests: await db
    .select({ status: organizationSsoPendingMember.status })
    .from(organizationSsoPendingMember)
    .where(eq(organizationSsoPendingMember.userId, userId)),
  memberships: await db
    .select({ role: member.role })
    .from(member)
    .where(eq(member.userId, userId)),
});

type Standing = Awaited<ReturnType<typeof standingOf>>;

const WRITTEN: Record<"pending" | "activated", Standing> = {
  pending: { requests: [{ status: "pending" }], memberships: [] },
  activated: { requests: [], memberships: [{ role: "member" }] },
};

const expectNothingLeft = async (db: GatedTestDb, seeded: Seeded) => {
  const [account] = await db
    .select({ deletedAt: user.deletedAt })
    .from(user)
    .where(eq(user.id, seeded.userId));
  expect(account?.deletedAt).toBeInstanceOf(Date);
  expect(await standingOf(db, seeded)).toEqual({
    requests: [],
    memberships: [],
  });
};

const cleanUp = async (
  db: GatedTestDb,
  { organizationId, ownerId, userId }: Seeded,
) => {
  await deleteOrganizationsForTest(db, [organizationId]);
  await db
    .delete(accountDeletionRequests)
    .where(eq(accountDeletionRequests.userId, userId));
  await db.delete(user).where(eq(user.id, userId));
  await db.delete(user).where(eq(user.id, ownerId));
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("an SSO sign-in and the account's deletion (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests).toBe(true);
    });
  });
} else {
  describe("an SSO sign-in and the account's deletion (postgres)", () => {
    test.each(CASES)(
      "a deletion that starts during the sign-in leaves nothing: $person",
      async ({ outcome, prepare }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const { db: signInDb } = openClient();
          const seeded = await seed(db);
          await prepare(db, seeded);
          const code = await confirmationCode(seeded.email);

          const written = Promise.withResolvers<{
            pid: number;
            standing: Standing;
          } | null>();
          const commit = Promise.withResolvers<undefined>();
          const runSignIn = async () => {
            try {
              return await seeded.signIn(signInDb, async (tx) => {
                written.resolve({
                  pid: await backendPid(tx),
                  standing: await standingOf(tx, seeded),
                });
                await commit.promise;
              });
            } finally {
              // Only a sign-in that ended before its pause gets here first.
              written.resolve(null);
            }
          };
          const signingIn = runSignIn();
          try {
            const paused = await written.promise;
            if (paused === null) {
              await signingIn;
              panic("the sign-in finished without its outcome hook");
            }
            const { pid: signInPid, standing } = paused;
            expect(standing).toEqual(WRITTEN[outcome]);
            const { work: deletion, settled } = track(
              async () =>
                await verifyAndDeleteUser(seeded.userId, seeded.email, code),
            );
            await waitsOrSettles(db, signInPid, settled);
            commit.resolve(undefined);

            expect((await signingIn).status).toBe(outcome);
            expect(Result.isOk(await deletion)).toBe(true);
            await expectNothingLeft(db, seeded);
          } finally {
            commit.resolve(undefined);
            await Promise.allSettled([signingIn]);
            await cleanUp(db, seeded);
          }
        });
      },
    );

    test.each(CASES)(
      "a sign-in that starts during the deletion writes nothing: $person",
      async ({ prepare }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const { db: signInDb } = openClient();
          const { db: codeDb } = openClient();
          const seeded = await seed(db);
          await prepare(db, seeded);
          const code = await confirmationCode(seeded.email);

          // A lock on the code's row pauses the deletion once it holds every
          // lock it takes before reading the code.
          const codeHeld = Promise.withResolvers<number>();
          const releaseCode = Promise.withResolvers<undefined>();
          const codeHolder = codeDb.transaction(async (tx) => {
            await tx
              .select({ id: verification.id })
              .from(verification)
              .where(
                eq(verification.identifier, `delete-account:${seeded.email}`),
              )
              .for("share");
            codeHeld.resolve(await backendPid(tx));
            await releaseCode.promise;
          });
          codeHolder.catch(codeHeld.reject);
          try {
            const holderPid = await codeHeld.promise;
            const { work: deletion, settled: deletionSettled } = track(
              async () =>
                await verifyAndDeleteUser(seeded.userId, seeded.email, code),
            );
            const { pid: deletionPid } = await waitsOrSettles(
              db,
              holderPid,
              deletionSettled,
            );
            if (deletionPid === null) {
              panic("the deletion did not wait for its code");
            }
            const { work: signingIn, settled } = track(
              async () => await seeded.signIn(signInDb),
            );
            await waitsOrSettles(db, deletionPid, settled);
            releaseCode.resolve(undefined);
            await codeHolder;

            expect(Result.isOk(await deletion)).toBe(true);
            expect(await signingIn).toEqual({ status: "invite_only" });
            await expectNothingLeft(db, seeded);
          } finally {
            releaseCode.resolve(undefined);
            await Promise.allSettled([codeHolder]);
            await cleanUp(db, seeded);
          }
        });
      },
    );
  });
}

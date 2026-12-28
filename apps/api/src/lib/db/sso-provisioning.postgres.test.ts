import { panic, Result } from "better-result";
import {
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  member,
  organization,
  organizationSsoPendingMember,
  ssoProvider,
  user,
  verification,
} from "@/api/db/auth-schema";
import {
  accountDeletionRequests,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import type { AdmissionTx } from "@/api/lib/db/member-admission/admit-member";
import {
  deleteOrganizationSsoProvider,
  updateOrganizationSsoRequirement,
} from "@/api/lib/db/sso-management";
import {
  approveOrganizationSsoPendingMember,
  provisionSsoMemberOnSignIn,
} from "@/api/lib/db/sso-provisioning";
import type { SsoProvisioningOutcome } from "@/api/lib/db/sso-provisioning";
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
import {
  fixtureOidcConfig,
  IDP_ORIGIN,
} from "@/api/tests/helpers/sso-identity-provider";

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

const backendPid = async (tx: Pick<AdmissionTx, "select">) => {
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
  const colleagueId = mintAuthProviderId<"user">();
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
    {
      id: colleagueId,
      name: "Colleague",
      email: `colleague-${suffix}@example.test`,
    },
  ]);
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId: ownerId,
    role: "owner",
    createdAt: new Date(0),
  });
  const setMode = async (
    provisioningMode: "admin_approval" | "jit_active",
    seatLimit: number | null = null,
  ) =>
    (
      await updateOrganizationSsoRequirement(db, {
        organizationId,
        requirement: "optional",
        provisioningMode,
        seatLimit,
        recordAuditEvent: auditRecorderDouble(),
      })
    ).unwrap();
  const signIn = async (
    signInDb: GatedTestDb,
    recordOutcome?: (
      tx: AdmissionTx,
      outcome: SsoProvisioningOutcome,
    ) => Promise<void>,
  ) =>
    await provisionSsoMemberOnSignIn(signInDb, {
      organizationId,
      userId,
      route: { type: "auto_connect" },
      ...(recordOutcome === undefined ? {} : { recordOutcome }),
    });
  return {
    colleagueId,
    email,
    organizationId,
    ownerId,
    setMode,
    signIn,
    userId,
  };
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
  db: Pick<AdmissionTx, "select">,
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
  { colleagueId, organizationId, ownerId, userId }: Seeded,
) => {
  await deleteOrganizationsForTest(db, [organizationId]);
  await db
    .delete(accountDeletionRequests)
    .where(eq(accountDeletionRequests.userId, userId));
  await db.delete(user).where(eq(user.id, userId));
  await db.delete(user).where(eq(user.id, colleagueId));
  await db.delete(user).where(eq(user.id, ownerId));
};

/** Called inside the first transaction, after its writes and before its commit. */
type Pause = (tx: Pick<AdmissionTx, "select">) => Promise<void>;

type ContestOptions<First, Second> = {
  run: (firstDb: GatedTestDb, pause: Pause) => Promise<First>;
  meanwhile: () => Promise<Second>;
};

type Contest = {
  db: GatedTestDb;
  second: GatedTestDb;
  seeded: Seeded;
  /** Holds `run` before its commit until `meanwhile` waits for it. */
  first: <First, Second>(
    options: ContestOptions<First, Second>,
  ) => Promise<{ firstResult: First; secondResult: Second }>;
};

const withContest = async (
  url: string,
  contest: (options: Contest) => Promise<void>,
) => {
  await withGatedTestClients(url, async ({ openClient }) => {
    const { db } = openClient();
    const { db: firstDb } = openClient();
    const { db: second } = openClient();
    const seeded = await seed(db);
    const first: Contest["first"] = async ({ run, meanwhile }) => {
      const reached = Promise.withResolvers<number | null>();
      const commit = Promise.withResolvers<undefined>();
      const { work: running } = track(async () => {
        try {
          return await run(firstDb, async (tx) => {
            reached.resolve(await backendPid(tx));
            await commit.promise;
          });
        } finally {
          // Only a run that ended before its pause gets here first.
          reached.resolve(null);
        }
      });
      try {
        const pid = await reached.promise;
        if (pid === null) {
          await running;
          panic("the first change finished without its pause");
        }
        const { work: contending, settled } = track(meanwhile);
        const { pid: waitingPid } = await waitsOrSettles(db, pid, settled);
        commit.resolve(undefined);
        const [firstResult, secondResult] = await Promise.all([
          running,
          contending,
        ]);
        expect(waitingPid).not.toBeNull();
        return { firstResult, secondResult };
      } finally {
        commit.resolve(undefined);
        await Promise.allSettled([running]);
      }
    };
    try {
      await contest({ db, second, seeded, first });
    } finally {
      await cleanUp(db, seeded);
    }
  });
};

type Provider = { id: string; providerId: string };

const connectProvider = async (
  db: GatedTestDb,
  { organizationId }: Seeded,
): Promise<Provider> => {
  const provider = {
    id: Bun.randomUUIDv7(),
    providerId: `sso_${Bun.randomUUIDv7().replaceAll("-", "")}`,
  };
  await db.insert(ssoProvider).values({
    ...provider,
    organizationId,
    issuer: IDP_ORIGIN,
    domain: "example.test",
    oidcConfig: fixtureOidcConfig(),
  });
  return provider;
};

const providerSignIn = async (
  db: GatedTestDb,
  { organizationId, userId }: Seeded,
  { id }: Provider,
  pause?: Pause,
) =>
  await provisionSsoMemberOnSignIn(db, {
    organizationId,
    userId,
    route: { type: "company_sign_in", ssoProviderId: id },
    ...(pause === undefined ? {} : { recordOutcome: pause }),
  });

const removeProvider = async (
  db: GatedTestDb,
  { organizationId }: Seeded,
  { providerId }: Provider,
  pause?: Pause,
) =>
  await deleteOrganizationSsoProvider(db, {
    organizationId,
    providerId,
    recordAuditEvent: pause ?? auditRecorderDouble(),
  });

const requestFrom = async (
  db: GatedTestDb,
  { organizationId, setMode }: Seeded,
  userId: Seeded["userId"],
) => {
  await setMode("admin_approval");
  const asked = await provisionSsoMemberOnSignIn(db, {
    organizationId,
    userId,
    route: { type: "auto_connect" },
  });
  return asked.status === "pending"
    ? asked.pendingId
    : panic("the sign-in left no request");
};

type DuringDeletionOptions<Value> = {
  db: GatedTestDb;
  codeDb: GatedTestDb;
  seeded: Seeded;
  meanwhile: () => Promise<Value>;
};

/** Starts `meanwhile` while the seeded person's account is being deleted. */
const duringDeletion = async <Value>({
  db,
  codeDb,
  seeded,
  meanwhile,
}: DuringDeletionOptions<Value>) => {
  const code = await confirmationCode(seeded.email);
  // A lock on the code's row pauses the deletion once it holds every lock it
  // takes before reading the code.
  const codeHeld = Promise.withResolvers<number>();
  const releaseCode = Promise.withResolvers<undefined>();
  const codeHolder = codeDb.transaction(async (tx) => {
    await tx
      .select({ id: verification.id })
      .from(verification)
      .where(eq(verification.identifier, `delete-account:${seeded.email}`))
      .for("share");
    codeHeld.resolve(await backendPid(tx));
    await releaseCode.promise;
  });
  codeHolder.catch(codeHeld.reject);
  try {
    const holderPid = await codeHeld.promise;
    const { work: deleting, settled: deletionSettled } = track(
      async () => await verifyAndDeleteUser(seeded.userId, seeded.email, code),
    );
    const { pid: deletionPid } = await waitsOrSettles(
      db,
      holderPid,
      deletionSettled,
    );
    if (deletionPid === null) {
      panic("the deletion did not wait for its code");
    }
    const { work: contending, settled } = track(meanwhile);
    await waitsOrSettles(db, deletionPid, settled);
    releaseCode.resolve(undefined);
    await codeHolder;
    const [deletion, result] = await Promise.all([deleting, contending]);
    return { deletion, result };
  } finally {
    releaseCode.resolve(undefined);
    await Promise.allSettled([codeHolder]);
  }
};

const approve = async (
  db: GatedTestDb,
  { organizationId, ownerId }: Seeded,
  pendingId: string,
  pause?: Pause,
) =>
  await approveOrganizationSsoPendingMember(db, {
    organizationId,
    pendingId,
    reviewedBy: ownerId,
    recordAuditEvent: pause ?? auditRecorderDouble(),
  });

const memberCount = async (db: GatedTestDb, { organizationId }: Seeded) =>
  await db.$count(member, eq(member.organizationId, organizationId));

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
          try {
            const { deletion, result } = await duringDeletion({
              db,
              codeDb,
              seeded,
              meanwhile: async () => await seeded.signIn(signInDb),
            });

            expect(Result.isOk(deletion)).toBe(true);
            expect(result).toEqual({ status: "invite_only" });
            await expectNothingLeft(db, seeded);
          } finally {
            await cleanUp(db, seeded);
          }
        });
      },
    );

    test("a deletion that starts during the person's approval leaves nothing", async () => {
      await withContest(databaseUrl, async ({ db, seeded, first }) => {
        const pendingId = await requestFrom(db, seeded, seeded.userId);
        const code = await confirmationCode(seeded.email);

        const { firstResult, secondResult } = await first({
          run: async (firstDb, pause) =>
            await approve(firstDb, seeded, pendingId, pause),
          meanwhile: async () =>
            await verifyAndDeleteUser(seeded.userId, seeded.email, code),
        });

        expect(firstResult.isOk()).toBe(true);
        expect(Result.isOk(secondResult)).toBe(true);
        await expectNothingLeft(db, seeded);
      });
    });

    test("an approval that starts during the person's deletion admits nobody", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: approvalDb } = openClient();
        const { db: codeDb } = openClient();
        const seeded = await seed(db);
        const pendingId = await requestFrom(db, seeded, seeded.userId);
        try {
          const { deletion, result } = await duringDeletion({
            db,
            codeDb,
            seeded,
            meanwhile: async () => await approve(approvalDb, seeded, pendingId),
          });

          expect(Result.isOk(deletion)).toBe(true);
          expect(result.isErr() && result.error.reason).toBe(
            "pending_not_found",
          );
          await expectNothingLeft(db, seeded);
        } finally {
          await cleanUp(db, seeded);
        }
      });
    });
  });

  describe("a sign-in and another change to the organization (postgres)", () => {
    test("a provider removed during the sign-in keeps the new member", async () => {
      await withContest(databaseUrl, async ({ db, second, seeded, first }) => {
        await seeded.setMode("jit_active");
        const provider = await connectProvider(db, seeded);

        const { firstResult, secondResult } = await first({
          run: async (firstDb, pause) =>
            await providerSignIn(firstDb, seeded, provider, pause),
          meanwhile: async () => await removeProvider(second, seeded, provider),
        });

        expect(firstResult.status).toBe("activated");
        expect(secondResult.isOk()).toBe(true);
        expect(await standingOf(db, seeded)).toEqual(WRITTEN.activated);
      });
    });

    test("a sign-in during the provider's removal writes nothing", async () => {
      await withContest(databaseUrl, async ({ db, second, seeded, first }) => {
        await seeded.setMode("jit_active");
        const provider = await connectProvider(db, seeded);

        const { firstResult, secondResult } = await first({
          run: async (firstDb, pause) =>
            await removeProvider(firstDb, seeded, provider, pause),
          meanwhile: async () => await providerSignIn(second, seeded, provider),
        });

        expect(firstResult.isOk()).toBe(true);
        expect(secondResult).toEqual({ status: "provider_removed" });
        expect(await standingOf(db, seeded)).toEqual({
          requests: [],
          memberships: [],
        });
      });
    });

    test("a request carries the time after its sign-in's wait", async () => {
      await withContest(databaseUrl, async ({ db, second, seeded, first }) => {
        await seeded.setMode("admin_approval");
        const provider = await connectProvider(db, seeded);
        const afterWait = new Date("2100-01-01T00:00:00.000Z");
        try {
          const { secondResult } = await first({
            run: async (firstDb, pause) =>
              await removeProvider(firstDb, seeded, provider, async (tx) => {
                await pause(tx);
                setSystemTime(afterWait);
              }),
            meanwhile: async () => await seeded.signIn(second),
          });
          expect(secondResult.status).toBe("pending");
        } finally {
          setSystemTime();
        }

        const [request] = await db
          .select({ createdAt: organizationSsoPendingMember.createdAt })
          .from(organizationSsoPendingMember)
          .where(eq(organizationSsoPendingMember.userId, seeded.userId));
        expect(request?.createdAt.getTime()).toBeGreaterThanOrEqual(
          afterWait.getTime(),
        );
      });
    });

    test("the last place goes to the sign-in that came first", async () => {
      await withContest(databaseUrl, async ({ db, second, seeded, first }) => {
        const waiting = await requestFrom(db, seeded, seeded.colleagueId);
        await seeded.setMode("jit_active", 2);

        const { firstResult, secondResult } = await first({
          run: async (firstDb, pause) => await seeded.signIn(firstDb, pause),
          meanwhile: async () => await approve(second, seeded, waiting),
        });

        expect(firstResult.status).toBe("activated");
        expect(secondResult.isErr() && secondResult.error.reason).toBe(
          "seat_limit_reached",
        );
        expect(await memberCount(db, seeded)).toBe(2);
      });
    });

    test("the last place goes to the approval that came first", async () => {
      await withContest(databaseUrl, async ({ db, second, seeded, first }) => {
        const waiting = await requestFrom(db, seeded, seeded.colleagueId);
        await seeded.setMode("jit_active", 2);

        const { firstResult, secondResult } = await first({
          run: async (firstDb, pause) =>
            await approve(firstDb, seeded, waiting, pause),
          meanwhile: async () => await seeded.signIn(second),
        });

        expect(firstResult.isOk()).toBe(true);
        expect(secondResult.status).toBe("pending");
        expect(await memberCount(db, seeded)).toBe(2);
      });
    });
  });
}

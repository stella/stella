import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  member,
  scimSubject,
  scimUser,
  session,
  user,
  verification,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  accountDeletionRequests,
  legalHolds,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { assertUserIsNotSoleOrgOwner } from "@/api/lib/account-deletion-steps";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { createSafeId } from "@/api/lib/branded-types";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import { readDevOtp } from "@/api/lib/dev-otp-store";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  lockAccountHoldFences,
  lockLegalHoldOrganization,
} from "@/api/lib/workspaces/legal-holds/holds";
import { placeLegalHold } from "@/api/lib/workspaces/legal-holds/lifecycle";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { signInHuman } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import type { Directory } from "@/api/tests/helpers/scim-directory";
import {
  createDirectory,
  SCIM_PATCH_SCHEMA,
  scimRequest,
  userResource,
} from "@/api/tests/helpers/scim-directory";
import { unique } from "@/api/tests/helpers/sso-identity-provider";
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

/** A member who signed up first, whom the directory then linked. */
const linkedMember = async ({ domain, organizationId }: Directory) => {
  const person = await signInHuman(`linked-${unique()}@${domain}`);
  await rootDb.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId: person.userId,
    role: "member",
    createdAt: new Date(0),
  });
  return person.email;
};

/** Signs in with the code last sent to `email`. */
const signInByCode = async (auth: ReturnType<typeof getAuth>, email: string) =>
  await sendAuthRequest(
    auth,
    new Request(getAuthEndpointUrl("sign-in/email-otp"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email,
        otp: readDevOtp(email) ?? panic("The code was not kept"),
      }),
    }),
  );

/** An address the directory itself creates the account for. */
const managedMember = async ({ domain }: Directory) =>
  `managed-${unique()}@${domain}`;

type ProvisionedPerson = {
  directory: Directory;
  scimId: string;
  userId: string;
};

const correctAddress = async (
  _db: GatedTestDb,
  { directory, scimId }: ProvisionedPerson,
) => {
  const written = await scimRequest(
    directory.token,
    "PUT",
    `Users/${scimId}`,
    userResource(await managedMember(directory)),
  );
  expect(written.status).toBe(200);
};

const confirmAddress = async (
  db: GatedTestDb,
  { userId }: ProvisionedPerson,
) => {
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
};

const WRITES = [
  {
    write: "deactivates a linked member",
    emailOf: linkedMember,
    operation: { op: "replace", path: "active", value: false },
  },
  {
    write: "renames a member it manages",
    emailOf: managedMember,
    operation: { op: "replace", path: "displayName", value: "Renamed Person" },
  },
] as const;

if (!databaseUrl || !runPostgresTests) {
  describe.skip("account deletion and a directory's write (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests).toBe(true);
    });
  });
} else {
  describe("account deletion and a directory's write (postgres)", () => {
    test.each([...WRITES])(
      "the deletion completes when a directory $write meanwhile",
      async ({ emailOf, operation }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const { db: codeDb } = openClient();
          const directory = await createDirectory("scim-deletion");
          const email = await emailOf(directory);
          const provisioned = await scimRequest(
            directory.token,
            "POST",
            "Users",
            userResource(email),
          );
          expect(provisioned.status).toBe(201);
          const { id: scimId } = v.parse(
            v.object({ id: v.string() }),
            await provisioned.json(),
          );
          const [source] = await db
            .select({ userId: scimUser.userId })
            .from(scimUser)
            .where(eq(scimUser.id, scimId));
          const userId = brandPersistedUserId(
            source?.userId ?? panic("The directory stored no user"),
          );
          const otp = await createConfirmationOtp({
            purpose: "delete-account",
            email,
          });
          const code = Result.isOk(otp) ? otp.value : panic(otp.error.message);

          // A lock on the code's row pauses the deletion once it holds every
          // lock it takes before reading the code.
          const codeHeld = Promise.withResolvers<number>();
          const releaseCode = Promise.withResolvers<undefined>();
          const codeHolder = codeDb.transaction(async (tx) => {
            const [row] = await tx
              .select({ pid: sql<number>`pg_backend_pid()` })
              .from(verification)
              .where(eq(verification.identifier, `delete-account:${email}`))
              .for("share");
            codeHeld.resolve(row?.pid ?? panic("The code has no row"));
            await releaseCode.promise;
          });
          try {
            const holderPid = await codeHeld.promise;
            const deletion = verifyAndDeleteUser(userId, email, code);
            const deletionPid = await backendWaitingFor(db, holderPid);
            const directoryWrite = scimRequest(
              directory.token,
              "PATCH",
              `Users/${scimId}`,
              { schemas: [SCIM_PATCH_SCHEMA], Operations: [operation] },
            );
            await backendWaitingFor(db, deletionPid);
            releaseCode.resolve(undefined);
            await codeHolder;

            const [deleted, written] = await Promise.all([
              deletion,
              directoryWrite,
            ]);
            expect(Result.isOk(deleted)).toBe(true);
            // The directory finds its user gone, as after any deletion.
            expect(written.status).toBe(404);
            const [account] = await db
              .select({ deletedAt: user.deletedAt })
              .from(user)
              .where(eq(user.id, userId));
            expect(account?.deletedAt).not.toBeNull();
            expect(await db.$count(member, eq(member.userId, userId))).toBe(0);
            expect(
              await db.$count(scimSubject, eq(scimSubject.userId, userId)),
            ).toBe(0);
          } finally {
            releaseCode.resolve(undefined);
            await Promise.allSettled([codeHolder]);
            await deleteOrganizationsForTest(db, [directory.organizationId]);
            await db
              .delete(accountDeletionRequests)
              .where(eq(accountDeletionRequests.userId, userId));
            await db.delete(user).where(eq(user.id, userId));
            await db.delete(user).where(eq(user.id, directory.owner.userId));
          }
        });
      },
    );
  });

  describe("an owner's account deletion and a directory's write (postgres)", () => {
    test.each([
      { write: "removes another member", status: 204, members: 2 },
      { write: "adds a person", status: 201, members: 4 },
    ])(
      "both complete when the directory $write meanwhile",
      async (expected) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const { db: deletionDb } = openClient();
          const directory = await createDirectory("scim-owner");
          const { organizationId } = directory;
          const ownerId = brandPersistedUserId(directory.owner.userId);
          const colleague = await signInHuman(
            `owner-${unique()}@${directory.domain}`,
          );
          await db.insert(member).values({
            id: Bun.randomUUIDv7(),
            organizationId,
            userId: colleague.userId,
            role: "owner",
            createdAt: new Date(0),
          });
          const email = await managedMember(directory);
          const provisioned = await scimRequest(
            directory.token,
            "POST",
            "Users",
            userResource(email),
          );
          expect(provisioned.status).toBe(201);
          const { id: scimId } = v.parse(
            v.object({ id: v.string() }),
            await provisioned.json(),
          );
          const newcomer = await managedMember(directory);
          const fenced = Promise.withResolvers<number>();
          const proceed = Promise.withResolvers<undefined>();
          // The deletion's own steps, paused between two of them.
          const deletion = deletionDb.transaction(async (driverTx) => {
            const tx = testTransaction(driverTx);
            await lockAccountHoldFences({
              tx,
              organizationIds: [organizationId],
              userId: ownerId,
            });
            const [row] = await tx
              .select({ pid: sql<number>`pg_backend_pid()` })
              .from(user)
              .where(eq(user.id, ownerId));
            fenced.resolve(row?.pid ?? panic("The owner has no row"));
            await proceed.promise;
            await assertUserIsNotSoleOrgOwner(tx, ownerId);
          });
          try {
            const deletionPid = await fenced.promise;
            const write =
              expected.status === 204
                ? scimRequest(directory.token, "DELETE", `Users/${scimId}`)
                : scimRequest(
                    directory.token,
                    "POST",
                    "Users",
                    userResource(newcomer),
                  );
            if (expected.status === 204) {
              await backendWaitingFor(db, deletionPid);
            } else {
              // Adding a person does not wait for the fence.
              await write;
            }
            proceed.resolve(undefined);

            const [, written] = await Promise.all([deletion, write]);
            expect(written.status).toBe(expected.status);
            expect(
              await db.$count(
                member,
                eq(member.organizationId, organizationId),
              ),
            ).toBe(expected.members);
          } finally {
            proceed.resolve(undefined);
            await Promise.allSettled([deletion]);
            await deleteOrganizationsForTest(db, [organizationId]);
            await db.delete(user).where(inArray(user.email, [email, newcomer]));
            await db.delete(user).where(eq(user.id, colleague.userId));
            await db.delete(user).where(eq(user.id, ownerId));
          }
        });
      },
    );
  });

  describe("an address change and a directory's removal (postgres)", () => {
    test("a PUT that deactivates keeps the address stored when it runs, not when it arrived", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: changeDb } = openClient();
        const directory = await createDirectory("scim-changed");
        const former = await managedMember(directory);
        const current = await managedMember(directory);
        const provisioned = await scimRequest(
          directory.token,
          "POST",
          "Users",
          userResource(former),
        );
        expect(provisioned.status).toBe(201);
        const { id: scimId } = v.parse(
          v.object({ id: v.string() }),
          await provisioned.json(),
        );
        const [source] = await db
          .select({ userId: scimUser.userId })
          .from(scimUser)
          .where(eq(scimUser.id, scimId));
        const userId = source?.userId ?? panic("The directory stored no user");
        const changed = Promise.withResolvers<number>();
        const commit = Promise.withResolvers<undefined>();
        // The person's rows as an address change leaves them, confirmed since;
        // a colleague has taken over the former address.
        const change = changeDb.transaction(async (tx) => {
          const [row] = await tx
            .update(scimSubject)
            .set({ revision: sql`${scimSubject.revision} + 1` })
            .where(eq(scimSubject.userId, userId))
            .returning({ pid: sql<number>`pg_backend_pid()` });
          await tx
            .update(user)
            .set({ email: current, emailVerified: true })
            .where(eq(user.id, userId));
          await tx
            .update(scimUser)
            .set({
              primaryEmail: current,
              serializedEmails: sql`replace(${scimUser.serializedEmails}, ${former}, ${current})`,
            })
            .where(eq(scimUser.id, scimId));
          await tx.insert(user).values({
            id: Bun.randomUUIDv7(),
            name: "Colleague",
            email: former,
          });
          changed.resolve(row?.pid ?? panic("The person has no subject"));
          await commit.promise;
        });
        try {
          const changePid = await changed.promise;
          const removal = scimRequest(
            directory.token,
            "PUT",
            `Users/${scimId}`,
            userResource(former, { active: false }),
          );
          await backendWaitingFor(db, changePid);
          commit.resolve(undefined);

          const [, removed] = await Promise.all([change, removal]);
          expect(removed.status).toBe(200);
          expect(await db.$count(member, eq(member.userId, userId))).toBe(0);
          expect(
            await db
              .select({
                email: user.email,
                emailVerified: user.emailVerified,
                primaryEmail: scimUser.primaryEmail,
                active: scimUser.active,
              })
              .from(user)
              .innerJoin(scimUser, eq(scimUser.userId, user.id))
              .where(eq(user.id, userId)),
          ).toEqual([
            {
              email: current,
              emailVerified: true,
              primaryEmail: current,
              active: false,
            },
          ]);
        } finally {
          commit.resolve(undefined);
          await Promise.allSettled([change]);
          await deleteOrganizationsForTest(db, [directory.organizationId]);
          await db.delete(user).where(eq(user.id, userId));
          await db.delete(user).where(inArray(user.email, [former, current]));
          await db.delete(user).where(eq(user.id, directory.owner.userId));
        }
      });
    });
  });

  describe("a held person and a request that may not write them (postgres)", () => {
    test("a PUT that deactivates never waits without the person's own directory token", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: holderDb } = openClient();
        const directory = await createDirectory("scim-held");
        const other = await createDirectory("scim-other");
        const email = await managedMember(directory);
        const provisioned = await scimRequest(
          directory.token,
          "POST",
          "Users",
          userResource(email),
        );
        expect(provisioned.status).toBe(201);
        const { id: scimId } = v.parse(
          v.object({ id: v.string() }),
          await provisioned.json(),
        );
        const held = Promise.withResolvers<number>();
        const release = Promise.withResolvers<undefined>();
        const holder = holderDb.transaction(async (tx) => {
          const [row] = await tx
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(scimSubject)
            .innerJoin(scimUser, eq(scimUser.userId, scimSubject.userId))
            .where(eq(scimUser.id, scimId))
            .for("update");
          held.resolve(row?.pid ?? panic("The person has no subject"));
          await release.promise;
        });
        try {
          const holderPid = await held.promise;
          for (const { token, status } of [
            { token: "", status: 401 },
            { token: `invalid-${unique()}`, status: 401 },
            { token: other.token, status: 404 },
          ]) {
            for (const id of [scimId, Bun.randomUUIDv7()]) {
              let answered: Response | undefined;
              const request = scimRequest(
                token,
                "PUT",
                `Users/${id}`,
                userResource(email, { active: false }),
              ).then((response) => {
                answered = response;
                return response;
              });
              const outcome = await waitForExternalState({
                description: "the request is answered or waits",
                intervalMs: 10,
                timeoutMs: 20_000,
                read: async () => {
                  if (answered !== undefined) {
                    return { status: answered.status };
                  }
                  const [row] = await db.execute<{ pid: number }>(
                    sql`SELECT pid FROM pg_stat_activity WHERE ${holderPid} = ANY(pg_blocking_pids(pid)) LIMIT 1`,
                  );
                  return row === undefined ? undefined : { waits: true };
                },
              });
              expect(outcome).toEqual({ status });
              await request;
            }
          }
        } finally {
          release.resolve(undefined);
          await Promise.allSettled([holder]);
          await deleteOrganizationsForTest(db, [
            directory.organizationId,
            other.organizationId,
          ]);
          await db.delete(user).where(eq(user.email, email));
          await db
            .delete(user)
            .where(
              inArray(user.id, [directory.owner.userId, other.owner.userId]),
            );
        }
      });
    });
  });

  describe("what decides an address and a directory's write (postgres)", () => {
    const provisionMember = async (db: GatedTestDb, directory: Directory) => {
      const email = await managedMember(directory);
      const provisioned = await scimRequest(
        directory.token,
        "POST",
        "Users",
        userResource(email),
      );
      expect(provisioned.status).toBe(201);
      const { id: scimId } = v.parse(
        v.object({ id: v.string() }),
        await provisioned.json(),
      );
      const [source] = await db
        .select({ userId: scimUser.userId })
        .from(scimUser)
        .where(eq(scimUser.id, scimId));
      return {
        email,
        scimId,
        userId: source?.userId ?? panic("The directory stored no user"),
      };
    };

    test.each([
      {
        decision: "the person confirms it",
        decide: async (db: Pick<GatedTestDb, "update">, userId: string) =>
          await db
            .update(user)
            .set({ emailVerified: true })
            .where(eq(user.id, userId))
            .returning({ pid: sql<number>`pg_backend_pid()` }),
      },
      {
        decision: "the person becomes an owner",
        decide: async (db: Pick<GatedTestDb, "update">, userId: string) =>
          await db
            .update(member)
            .set({ role: "owner" })
            .where(eq(member.userId, userId))
            .returning({ pid: sql<number>`pg_backend_pid()` }),
      },
    ])("the address stays when $decision first", async ({ decide }) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: decisionDb } = openClient();
        const directory = await createDirectory("scim-decided");
        const { email, scimId, userId } = await provisionMember(db, directory);
        const decided = Promise.withResolvers<number>();
        const commit = Promise.withResolvers<undefined>();
        const decision = decisionDb.transaction(async (tx) => {
          const [row] = await decide(tx, userId);
          decided.resolve(row?.pid ?? panic("The person has no row"));
          await commit.promise;
        });
        try {
          const decisionPid = await decided.promise;
          const write = scimRequest(
            directory.token,
            "PUT",
            `Users/${scimId}`,
            userResource(await managedMember(directory)),
          );
          await backendWaitingFor(db, decisionPid);
          commit.resolve(undefined);

          const [, refused] = await Promise.all([decision, write]);
          expect(refused.status).toBe(400);
          expect(
            await db
              .select({ email: user.email })
              .from(user)
              .where(eq(user.id, userId)),
          ).toEqual([{ email }]);
        } finally {
          commit.resolve(undefined);
          await Promise.allSettled([decision]);
          await deleteOrganizationsForTest(db, [directory.organizationId]);
          await db.delete(user).where(eq(user.id, userId));
          await db.delete(user).where(eq(user.id, directory.owner.userId));
        }
      });
    });

    test("a sign-in code confirms only the address it went to", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: resourceDb } = openClient();
        const directory = await createDirectory("scim-code");
        const { email, scimId, userId } = await provisionMember(db, directory);
        const corrected = await managedMember(directory);
        const auth = getAuth();
        await auth.api.sendVerificationOTP({
          body: { email, type: "sign-in" },
        });
        const otp = readDevOtp(email) ?? panic("The code was not kept");
        const held = Promise.withResolvers<number>();
        const release = Promise.withResolvers<undefined>();
        const holder = resourceDb.transaction(async (tx) => {
          const [row] = await tx
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(scimUser)
            .where(eq(scimUser.id, scimId))
            .for("update");
          held.resolve(row?.pid ?? panic("The person has no resource"));
          await release.promise;
        });
        try {
          const holderPid = await held.promise;
          const correction = scimRequest(
            directory.token,
            "PUT",
            `Users/${scimId}`,
            userResource(corrected),
          );
          const correctionPid = await backendWaitingFor(db, holderPid);
          const confirmation = sendAuthRequest(
            auth,
            new Request(getAuthEndpointUrl("sign-in/email-otp"), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ email, otp }),
            }),
          );
          await backendWaitingFor(db, correctionPid);
          release.resolve(undefined);

          const [written, refused] = await Promise.all([
            correction,
            confirmation,
            holder,
          ]);
          expect(written.status).toBe(200);
          expect(
            await db
              .select({
                email: user.email,
                emailVerified: user.emailVerified,
              })
              .from(user)
              .where(eq(user.id, userId)),
          ).toEqual([{ email: corrected, emailVerified: false }]);
          expect(refused.status).toBe(400);
          expect(
            await db
              .select({ id: session.id })
              .from(session)
              .where(eq(session.userId, userId)),
          ).toEqual([]);
        } finally {
          release.resolve(undefined);
          await Promise.allSettled([holder]);
          await deleteOrganizationsForTest(db, [directory.organizationId]);
          await db.delete(user).where(eq(user.id, userId));
          await db.delete(user).where(eq(user.id, directory.owner.userId));
        }
      });
    });

    test.each([
      {
        change: "the directory corrects the address",
        run: correctAddress,
        status: 400,
        sessions: 0,
      },
      {
        change: "the directory corrects the address and it is confirmed",
        run: async (db: GatedTestDb, person: ProvisionedPerson) => {
          await correctAddress(db, person);
          await confirmAddress(db, person);
        },
        status: 400,
        sessions: 0,
      },
      {
        change: "nothing confirms the address",
        run: async () => undefined,
        status: 400,
        sessions: 0,
      },
      {
        change: "another sign-in confirms the address",
        run: confirmAddress,
        status: 200,
        sessions: 1,
      },
    ])(
      "a code sign-in answers $status when $change meanwhile",
      async ({ run, sessions, status }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const { db: reservationDb } = openClient();
          const directory = await createDirectory("scim-session");
          const { email, scimId, userId } = await provisionMember(
            db,
            directory,
          );
          const auth = getAuth();
          const { internalAdapter } = await auth.$context;
          // The row a confirming sign-in reserves while it runs. Better Auth
          // derives its id, so it is made there once and then held here.
          const identifier = `revoke-unproven-account-access:${userId}`;
          await internalAdapter.reserveVerificationValue({
            identifier,
            value: userId,
            // Expired, so the sign-in that waits for it clears it by itself.
            expiresAt: new Date(0),
          });
          const [reservation] = await db
            .delete(verification)
            .where(eq(verification.identifier, identifier))
            .returning();
          const reserved = Promise.withResolvers<number>();
          const commit = Promise.withResolvers<undefined>();
          const holder = reservationDb.transaction(async (tx) => {
            const [row] = await tx
              .insert(verification)
              .values(reservation ?? panic("The reservation has no row"))
              .returning({ pid: sql<number>`pg_backend_pid()` });
            reserved.resolve(row?.pid ?? panic("The reservation was not held"));
            await commit.promise;
          });
          try {
            const holderPid = await reserved.promise;
            await auth.api.sendVerificationOTP({
              body: { email, type: "sign-in" },
            });
            const signIn = signInByCode(auth, email);
            await backendWaitingFor(db, holderPid);
            await run(db, { directory, scimId, userId });
            commit.resolve(undefined);
            await holder;

            expect((await signIn).status).toBe(status);
            expect(await db.$count(session, eq(session.userId, userId))).toBe(
              sessions,
            );
          } finally {
            commit.resolve(undefined);
            await Promise.allSettled([holder]);
            await deleteOrganizationsForTest(db, [directory.organizationId]);
            await db
              .delete(verification)
              .where(eq(verification.identifier, identifier));
            await db.delete(user).where(eq(user.id, userId));
            await db.delete(user).where(eq(user.id, directory.owner.userId));
          }
        });
      },
    );

    test("two overlapping code sign-ins both get a session", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: accountDb } = openClient();
        const directory = await createDirectory("scim-overlap");
        const { email, userId } = await provisionMember(db, directory);
        const auth = getAuth();
        const held = Promise.withResolvers<number>();
        const release = Promise.withResolvers<undefined>();
        const holder = accountDb.transaction(async (tx) => {
          const [row] = await tx
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(user)
            .where(eq(user.id, userId))
            .for("no key update");
          held.resolve(row?.pid ?? panic("The person has no account"));
          await release.promise;
        });
        try {
          const holderPid = await held.promise;
          await auth.api.sendVerificationOTP({
            body: { email, type: "sign-in" },
          });
          const first = signInByCode(auth, email);
          await backendWaitingFor(db, holderPid);
          // One code is open at a time, so the second is sent once the first
          // sign-in has used its own.
          await auth.api.sendVerificationOTP({
            body: { email, type: "sign-in" },
          });
          const second = signInByCode(auth, email);
          release.resolve(undefined);

          const answers = await Promise.all([first, second]);
          expect(answers.map(({ status }) => status)).toEqual([200, 200]);
          expect(await db.$count(session, eq(session.userId, userId))).toBe(2);
        } finally {
          release.resolve(undefined);
          await Promise.allSettled([holder]);
          await deleteOrganizationsForTest(db, [directory.organizationId]);
          await db.delete(user).where(eq(user.id, userId));
          await db.delete(user).where(eq(user.id, directory.owner.userId));
        }
      });
    });

    test("a promotion waits for an address correction that came first", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: resourceDb } = openClient();
        const { db: promotionDb } = openClient();
        const directory = await createDirectory("scim-promoted");
        const { scimId, userId } = await provisionMember(db, directory);
        const corrected = await managedMember(directory);
        // The correction writes the resource last, after it decided.
        const held = Promise.withResolvers<number>();
        const release = Promise.withResolvers<undefined>();
        const holder = resourceDb.transaction(async (tx) => {
          const [row] = await tx
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(scimUser)
            .where(eq(scimUser.id, scimId))
            .for("update");
          held.resolve(row?.pid ?? panic("The person has no resource"));
          await release.promise;
        });
        try {
          const holderPid = await held.promise;
          const correction = scimRequest(
            directory.token,
            "PUT",
            `Users/${scimId}`,
            userResource(corrected),
          );
          const correctionPid = await backendWaitingFor(db, holderPid);
          const promotion = promotionDb
            .update(member)
            .set({ role: "owner" })
            .where(eq(member.userId, userId))
            .execute();
          await backendWaitingFor(db, correctionPid);
          release.resolve(undefined);

          const [written] = await Promise.all([correction, promotion, holder]);
          expect(written.status).toBe(200);
          expect(
            await db
              .select({ email: user.email, role: member.role })
              .from(user)
              .innerJoin(member, eq(member.userId, user.id))
              .where(eq(user.id, userId)),
          ).toEqual([{ email: corrected, role: "owner" }]);
        } finally {
          release.resolve(undefined);
          await Promise.allSettled([holder]);
          await deleteOrganizationsForTest(db, [directory.organizationId]);
          await db.delete(user).where(eq(user.id, userId));
          await db.delete(user).where(eq(user.id, directory.owner.userId));
        }
      });
    });
  });

  describe("a legal hold and a directory's write (postgres)", () => {
    test("both complete when the directory removes a member during a placement", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: holdDb } = openClient();
        const directory = await createDirectory("scim-hold");
        const { organizationId } = directory;
        const ownerId = brandPersistedUserId(directory.owner.userId);
        const email = await managedMember(directory);
        const provisioned = await scimRequest(
          directory.token,
          "POST",
          "Users",
          userResource(email),
        );
        expect(provisioned.status).toBe(201);
        const { id: scimId } = v.parse(
          v.object({ id: v.string() }),
          await provisioned.json(),
        );
        const workspaceId = createSafeId<"workspace">();
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Held matter",
          reference: workspaceId,
        });
        const inHoldTransaction = createScopedDb(
          markRlsDatabase(holdDb),
          [workspaceId],
          organizationId,
          ownerId,
        );
        const fenced = Promise.withResolvers<number>();
        const place = Promise.withResolvers<undefined>();
        const placement = inHoldTransaction(async (tx) => {
          await lockLegalHoldOrganization({ tx, organizationId });
          const [row] = await tx
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId));
          fenced.resolve(row?.pid ?? panic("The matter has no row"));
          await place.promise;
          return await placeLegalHold({
            tx,
            organizationId,
            actorId: ownerId,
            scope: { type: "matter", workspaceId },
            reason: "Preserve the matter",
            recordAuditEvent: auditRecorderDouble(),
          });
        });
        try {
          const fencePid = await fenced.promise;
          const removal = scimRequest(
            directory.token,
            "DELETE",
            `Users/${scimId}`,
          );
          // The removal holds what it takes before the fence by now.
          await backendWaitingFor(db, fencePid);
          place.resolve(undefined);

          const [placed, removed] = await Promise.all([placement, removal]);
          expect(placed.isOk()).toBe(true);
          expect(removed.status).toBe(204);
          expect(
            await db.$count(
              legalHolds,
              eq(legalHolds.organizationId, organizationId),
            ),
          ).toBe(1);
          expect(
            await db.$count(member, eq(member.organizationId, organizationId)),
          ).toBe(1);
        } finally {
          place.resolve(undefined);
          await Promise.allSettled([placement]);
          await db
            .delete(legalHolds)
            .where(eq(legalHolds.organizationId, organizationId));
          await deleteOrganizationsForTest(db, [organizationId]);
          await db.delete(user).where(eq(user.email, email));
          await db.delete(user).where(eq(user.id, ownerId));
        }
      });
    });
  });
}

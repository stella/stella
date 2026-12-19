import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  member,
  scimSubject,
  scimUser,
  user,
  verification,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { accountDeletionRequests } from "@/api/db/schema";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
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

/** An address the directory itself creates the account for. */
const managedMember = async ({ domain }: Directory) =>
  `managed-${unique()}@${domain}`;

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
}

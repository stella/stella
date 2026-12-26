import { panic } from "better-result";
import type { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, getTableName, inArray, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  apikey,
  member,
  organization,
  session,
  user,
} from "@/api/db/auth-schema";
import { auditLogs } from "@/api/db/schema";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { revokeAllUserDurableCredentials } from "@/api/lib/auth-artifacts";
import type { SafeId } from "@/api/lib/branded-types";
import { issueDesktopAccountCredential } from "@/api/lib/business-registries/desktop/issuance";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createPersonalApiKey,
  issueMachineApiKey,
  listPersonalApiKeys,
  revokeMachineApiKey,
  rotateMachineApiKey,
} from "@/api/lib/machine-api-keys/personal-lifecycle";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const liveSessionRow = (userId: string) => ({
  id: `session-${userId}`,
  token: `token-${userId}`,
  userId,
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  updatedAt: new Date(),
});

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgres) {
  describe.skip("personal key concurrency (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
} else {
  describe("personal key concurrency (postgres)", () => {
    test("parallel mints cannot exceed five active keys for the same member", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db: firstDb } = openClient();
        const { db: secondDb } = openClient();
        const { db: controlDb } = openClient();
        const { db: observerDb } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const userId = mintAuthProviderId<"user">();
        const recordAuditEvent = createBackgroundAuditRecorder({
          organizationId,
          userId,
          workspaceId: null,
          execution: {
            performer: { type: "user", id: userId },
            trigger: {
              type: "system",
              source: "personal_key_concurrency_test",
            },
          },
        });
        await firstDb.insert(user).values({
          id: userId,
          name: "Fixture member",
          email: `${userId}@example.test`,
          emailVerified: true,
        });
        await firstDb.insert(organization).values({
          id: organizationId,
          name: "Key concurrency fixture",
          slug: organizationId,
          createdAt: new Date(),
        });
        await firstDb.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "member",
          createdAt: new Date(),
        });
        const liveSession = liveSessionRow(userId);
        await firstDb.insert(session).values(liveSession);
        const sessionId = liveSession.id;
        try {
          const create = async (database: typeof firstDb) =>
            await createPersonalApiKey({
              name: "Parallel key",
              organizationId,
              userId,
              sessionId,
              recordAuditEvent,
              database,
            });
          const seeded = [];
          for (let index = 0; index < 4; index += 1) {
            const result = await create(firstDb);
            if (result.isErr()) {
              panic(result.error.message);
            }
            seeded.push(result.value);
          }
          const [firstWorker] = await firstDb
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(organization)
            .where(eq(organization.id, organizationId));
          const [secondWorker] = await secondDb
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(organization)
            .where(eq(organization.id, organizationId));
          if (!firstWorker || !secondWorker) {
            panic("Both mint sessions must exist");
          }
          expect(firstWorker.pid).not.toBe(secondWorker.pid);
          const pending: ReturnType<typeof create>[] = [];
          // Observe the relation lock, independent of the lock owner's SQL
          // spelling, before the control transaction releases its row lock.
          try {
            await controlDb.transaction(async (tx) => {
              const [locked] = await tx
                .select({ id: organization.id })
                .from(organization)
                .where(eq(organization.id, organizationId))
                .for("update");
              if (!locked) {
                panic("Fixture organization must exist");
              }
              pending.push(create(firstDb), create(secondDb));
              await waitForExternalState({
                description:
                  "both competing mints wait at the organization reservation SELECT",
                read: async () =>
                  (
                    await observerDb
                      .select({
                        waiting: sql<number>`(SELECT count(*)::integer FROM pg_stat_activity AS activity
                      WHERE activity.pid IN (${firstWorker.pid}, ${secondWorker.pid})
                        AND activity.wait_event_type = 'Lock'
                        AND EXISTS (
                          SELECT 1 FROM pg_locks AS held
                          WHERE held.pid = activity.pid
                            AND held.relation = ${getTableName(organization)}::regclass
                            AND held.mode = 'RowShareLock'
                        ))`,
                      })
                      .from(organization)
                      .where(eq(organization.id, organizationId))
                  ).at(0)?.waiting === 2,
              });
            });
          } finally {
            // The control transaction has released the lock even on failure.
            // Drain writers before fixture cleanup can delete their rows.
            await Promise.all(pending);
          }
          const results = await Promise.all(pending);
          expect(results.filter((result) => result.isOk())).toHaveLength(1);
          expect(results.filter((result) => result.isErr())).toHaveLength(1);
          for (const result of results) {
            if (result.isErr()) {
              expect(result.error.status).toBe(409);
            }
          }
          const page = await listPersonalApiKeys(
            { organizationId, userId, access: "own", limit: 20 },
            firstDb,
          );
          expect(page.items.filter((key) => key.enabled)).toHaveLength(5);
          const ids = [
            ...seeded.map((key) => key.id),
            ...results.flatMap((result) =>
              result.isOk() ? [result.value.id] : [],
            ),
          ];
          if (ids.length !== 5) {
            panic("All successful mints must have persisted ids");
          }
          expect(
            await firstDb.select().from(apikey).where(inArray(apikey.id, ids)),
          ).toHaveLength(5);
        } finally {
          await firstDb.delete(apikey).where(eq(apikey.referenceId, userId));
          await deleteOrganizationsForTest(firstDb, [organizationId]);
          await firstDb.delete(user).where(eq(user.id, userId));
        }
      });
    }, 15_000); // timeout: three pooled clients connect and seed before the lock barrier

    type RacingMint = {
      organizationId: SafeId<"organization">;
      userId: SafeId<"user">;
      sessionId: string;
      database: NonNullable<
        Parameters<typeof createPersonalApiKey>[0]["database"]
      >;
    };
    const racingAuditRecorder = ({ organizationId, userId }: RacingMint) =>
      createBackgroundAuditRecorder({
        organizationId,
        userId,
        workspaceId: null,
        execution: {
          performer: { type: "user", id: userId },
          trigger: {
            type: "system",
            source: "personal_key_concurrency_test",
          },
        },
      });
    // Every session-authorized issuer takes the same fence.
    const ISSUERS = {
      "personal key": async (options: RacingMint) =>
        await createPersonalApiKey({
          ...options,
          name: "Racing key",
          recordAuditEvent: racingAuditRecorder(options),
        }),
      "machine key": async (options: RacingMint) =>
        await issueMachineApiKey({
          ...options,
          name: "Racing key",
          scopes: ["stella:read"],
          permissions: { workspace: ["read"] },
          expiresInDays: undefined,
          audience: undefined,
          recordAuditEvent: racingAuditRecorder(options),
          auditEvent: (key) => ({
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.MACHINE_API_KEY,
            resourceId: key.id,
            metadata: { name: key.name, scopes: key.scopes },
          }),
        }),
      // A desktop connection issues under the browser session that requested it.
      "desktop account": async (options: RacingMint) =>
        await issueDesktopAccountCredential({
          identity: {
            userId: options.userId,
            organizationId: options.organizationId,
            deviceJkt: "A".repeat(43),
            sessionId: options.sessionId,
          },
          recordAuditEvent: racingAuditRecorder(options),
          database: options.database,
        }),
    } satisfies Record<
      string,
      (options: RacingMint) => Promise<Result<unknown, HandlerError>>
    >;

    test.each(Object.entries(ISSUERS))(
      "a %s mint racing an access reset either is revoked by it or finds its session ended",
      async (_name, issue) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db: mintDb } = openClient();
          const { db: resetDb } = openClient();
          const { sql: observer } = openClient();
          const organizationId = mintAuthProviderId<"organization">();
          const userId = mintAuthProviderId<"user">();
          await mintDb.insert(user).values({
            id: userId,
            name: "Fixture member",
            email: `${userId}@example.test`,
            emailVerified: true,
          });
          await mintDb.insert(organization).values({
            id: organizationId,
            name: "Key reset fixture",
            slug: organizationId,
            createdAt: new Date(),
          });
          await mintDb.insert(member).values({
            id: mintAuthProviderIdValue(),
            organizationId,
            userId,
            role: "member",
            createdAt: new Date(),
          });
          const liveSession = liveSessionRow(userId);
          await mintDb.insert(session).values(liveSession);
          const sessionId = liveSession.id;
          const [mintWorker] = await mintDb
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(organization)
            .where(eq(organization.id, organizationId));
          if (!mintWorker) {
            panic("The mint session must exist");
          }
          try {
            let pending: ReturnType<typeof issue> | undefined;
            // The reset holds the credential fence while the mint arrives; the
            // mint must wait for it and then see the session the reset ended.
            await resetDb.transaction(async (tx) => {
              const [resetWorker] = await tx
                .select({ pid: sql<number>`pg_backend_pid()` })
                .from(organization)
                .where(eq(organization.id, organizationId));
              if (!resetWorker) {
                panic("The reset session must exist");
              }
              await revokeAllUserDurableCredentials(tx, userId);
              pending = issue({
                organizationId,
                userId,
                sessionId,
                database: mintDb,
              });
              await waitForBlockedPid(observer, {
                waitingPid: mintWorker.pid,
                holdingPid: resetWorker.pid,
              });
            });
            if (pending === undefined) {
              panic("The racing mint must have started");
            }
            const minted = await pending;
            expect(minted.isErr()).toBe(true);
            if (minted.isErr()) {
              expect(minted.error.status).toBe(401);
            }
            expect(
              await mintDb
                .select({ id: apikey.id })
                .from(apikey)
                .where(eq(apikey.referenceId, userId)),
            ).toEqual([]);
          } finally {
            await mintDb.delete(apikey).where(eq(apikey.referenceId, userId));
            await deleteOrganizationsForTest(mintDb, [organizationId]);
            await mintDb.delete(user).where(eq(user.id, userId));
          }
        });
      },
      15_000,
    );

    // The first change waits inside its own audit write, so it holds its locks
    // while the second arrives.
    test.each([
      {
        first: "rotate",
        second: "rotate",
        secondStatus: 409,
        endedAs: "rotated",
        enabledKeys: 1,
      },
      {
        first: "rotate",
        second: "revoke",
        secondStatus: "ok",
        endedAs: "rotated",
        enabledKeys: 1,
      },
      {
        first: "revoke",
        second: "rotate",
        secondStatus: 409,
        endedAs: "revoked",
        enabledKeys: 0,
      },
    ] as const)(
      "a machine key is ended once: $first, then $second while it is still open",
      async ({ first, second, secondStatus, endedAs, enabledKeys }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db: firstDb } = openClient();
          const { db: secondDb } = openClient();
          const { sql: observer } = openClient();
          const organizationId = mintAuthProviderId<"organization">();
          // Two administrators: one account's own fence would order its changes
          // even if nothing ordered the organization's.
          const firstId = mintAuthProviderId<"user">();
          const secondId = mintAuthProviderId<"user">();
          const userIds = [firstId, secondId];
          await firstDb.insert(user).values(
            userIds.map((id) => ({
              id,
              name: "Fixture member",
              email: `${id}@example.test`,
              emailVerified: true,
            })),
          );
          await firstDb.insert(organization).values({
            id: organizationId,
            name: "Key race fixture",
            slug: organizationId,
            createdAt: sql`now()`,
          });
          await recordNewOrganizationAccessState(firstDb, {
            organizationId,
            now: new Date("2026-03-02T09:00:00Z"),
          });
          await firstDb.insert(member).values(
            userIds.map((userId) => ({
              id: mintAuthProviderIdValue(),
              organizationId,
              userId,
              role: "admin",
              createdAt: sql`now()`,
            })),
          );
          await firstDb.insert(session).values(userIds.map(liveSessionRow));
          const administrator = (
            userId: SafeId<"user">,
            database: typeof firstDb,
          ) => {
            const principal = {
              organizationId,
              userId,
              sessionId: liveSessionRow(userId).id,
              database,
            };
            return {
              ...principal,
              recordAuditEvent: racingAuditRecorder(principal),
            };
          };
          const firstAdmin = administrator(firstId, firstDb);
          const secondAdmin = administrator(secondId, secondDb);
          const pidOf = async (database: typeof firstDb) =>
            (
              await database
                .select({ pid: sql<number>`pg_backend_pid()` })
                .from(organization)
                .where(eq(organization.id, organizationId))
            ).at(0)?.pid ?? panic("The fixture organization must exist");
          try {
            const issued = await ISSUERS["machine key"](firstAdmin);
            if (issued.isErr()) {
              panic(issued.error.message);
            }
            const keyId = issued.value.id;
            const change = {
              rotate: rotateMachineApiKey,
              revoke: revokeMachineApiKey,
            };
            const pids = {
              waitingPid: await pidOf(secondDb),
              holdingPid: await pidOf(firstDb),
            };
            const holding = Promise.withResolvers<undefined>();
            const release = Promise.withResolvers<undefined>();
            const firstChange = change[first]({
              ...firstAdmin,
              keyId,
              recordAuditEvent: async (tx, event) => {
                holding.resolve(undefined);
                await release.promise;
                await firstAdmin.recordAuditEvent(tx, event);
              },
            });
            // A first change that ends before its audit write fails here.
            await Promise.race([
              holding.promise,
              firstChange.then(() =>
                panic("The first change must reach its audit write"),
              ),
            ]);
            const secondChange = change[second]({ ...secondAdmin, keyId });
            try {
              await waitForBlockedPid(observer, pids);
            } finally {
              release.resolve(undefined);
              await Promise.all([firstChange, secondChange]);
            }

            expect((await firstChange).isOk()).toBe(true);
            const secondResult = await secondChange;
            expect(
              secondResult.isErr() ? secondResult.error.status : "ok",
            ).toBe(secondStatus);
            const keys = await firstDb
              .select({ id: apikey.id, enabled: apikey.enabled })
              .from(apikey)
              .where(inArray(apikey.referenceId, userIds));
            expect(keys.filter(({ enabled }) => enabled)).toHaveLength(
              enabledKeys,
            );
            expect(keys.find(({ id }) => id === keyId)?.enabled).toBe(false);
            // The original and, after a rotation, its one replacement.
            expect(keys).toHaveLength(enabledKeys + 1);
            const records = await firstDb
              .select({
                action: auditLogs.action,
                keyId: auditLogs.resourceId,
                metadata: auditLogs.metadata,
              })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.organizationId, organizationId),
                  eq(
                    auditLogs.resourceType,
                    AUDIT_RESOURCE_TYPE.MACHINE_API_KEY,
                  ),
                ),
              );
            // One creation for each key, and one end for the original.
            expect(records).toHaveLength(keys.length + 1);
            expect(
              records.map((record) => ({
                action: record.action,
                keyId: record.keyId,
                reason: record.metadata?.["reason"] ?? null,
              })),
            ).toEqual(
              expect.arrayContaining([
                ...keys.map(({ id }) => ({
                  action: AUDIT_ACTION.CREATE,
                  keyId: id,
                  reason: null,
                })),
                { action: AUDIT_ACTION.DELETE, keyId, reason: endedAs },
              ]),
            );
          } finally {
            await firstDb
              .delete(apikey)
              .where(inArray(apikey.referenceId, userIds));
            await deleteOrganizationsForTest(firstDb, [organizationId]);
            await firstDb.delete(user).where(inArray(user.id, userIds));
          }
        });
      },
    );

    test("a desktop credential whose audit receipt fails leaves no key", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const userId = mintAuthProviderId<"user">();
        await db.insert(user).values({
          id: userId,
          name: "Fixture member",
          email: `${userId}@example.test`,
          emailVerified: true,
        });
        await db.insert(organization).values({
          id: organizationId,
          name: "Audit failure fixture",
          slug: organizationId,
          createdAt: new Date(),
        });
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "member",
          createdAt: new Date(),
        });
        const liveSession = liveSessionRow(userId);
        await db.insert(session).values(liveSession);
        try {
          const issued = await issueDesktopAccountCredential({
            identity: {
              userId,
              organizationId,
              deviceJkt: "A".repeat(43),
              sessionId: liveSession.id,
            },
            // The receipt write fails after the key row is inserted.
            recordAuditEvent: async () => {
              throw new DatabaseError({ message: "Audit write failed" });
            },
            database: db,
          });
          expect(issued.isErr()).toBe(true);
          expect(
            await db
              .select({ id: apikey.id })
              .from(apikey)
              .where(eq(apikey.referenceId, userId)),
          ).toEqual([]);
        } finally {
          await db.delete(apikey).where(eq(apikey.referenceId, userId));
          await deleteOrganizationsForTest(db, [organizationId]);
          await db.delete(user).where(eq(user.id, userId));
        }
      });
    });

    test("two desktop connections of one account get different keys", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const userId = mintAuthProviderId<"user">();
        await db.insert(user).values({
          id: userId,
          name: "Fixture member",
          email: `${userId}@example.test`,
          emailVerified: true,
        });
        await db.insert(organization).values({
          id: organizationId,
          name: "Desktop connection fixture",
          slug: organizationId,
          createdAt: sql`now()`,
        });
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "member",
          createdAt: sql`now()`,
        });
        const liveSession = liveSessionRow(userId);
        await db.insert(session).values(liveSession);
        const connect = async () => {
          const issued = await ISSUERS["desktop account"]({
            organizationId,
            userId,
            sessionId: liveSession.id,
            database: db,
          });
          return issued.isOk() ? issued.value.key : panic(issued.error.message);
        };
        try {
          expect(await connect()).not.toBe(await connect());
        } finally {
          await db.delete(apikey).where(eq(apikey.referenceId, userId));
          await deleteOrganizationsForTest(db, [organizationId]);
          await db.delete(user).where(eq(user.id, userId));
        }
      });
    });
  });
}

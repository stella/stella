import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { organization, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import { clauses, clauseVersions } from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

import { updateClauseHandler } from "./update";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("clause update serialization (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  for (const firstSnapshot of [false, true]) {
    for (const firstWins of [false, true]) {
      test(`${firstWins ? "first" : "second"} started request wins (${firstSnapshot ? "snapshot" : "working copy"}); competing precondition conflicts without writes`, async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const first = openClient();
          const second = openClient();
          const observer = openClient().db;
          const organizationId = mintAuthProviderId<"organization">();
          const userId = mintAuthProviderId<"user">();
          const clauseId = createSafeId<"clause">();
          const opened = new Date("2026-01-01T00:00:00Z");
          const initialBody = [{ text: "Initial body" }];
          const firstBody = [{ text: "First body" }];
          const secondBody = [{ text: "Second body" }];
          const winnerBody = firstWins ? firstBody : secondBody;
          const winnerSnapshot = firstWins ? firstSnapshot : !firstSnapshot;
          const secondHeld = Promise.withResolvers<undefined>();
          const held = Promise.withResolvers<undefined>();
          const release = Promise.withResolvers<undefined>();
          const probed = Promise.withResolvers<boolean>();
          let firstAudits = 0;
          let secondAudits = 0;
          let operations: Promise<unknown>[] = [];
          try {
            await observer.insert(organization).values({
              id: organizationId,
              name: "Clause fixture",
              slug: organizationId,
              createdAt: new Date(),
            });
            await observer.insert(user).values({
              id: userId,
              name: "Clause fixture",
              email: `${userId}@example.test`,
            });
            await observer.insert(clauses).values({
              id: clauseId,
              organizationId,
              title: "Concurrent clause",
              updatedAt: opened,
              body: initialBody,
              createdBy: userId,
            });
            const firstBase = toSafeDbMock(
              driverScopedDb(
                createScopedDb(
                  markRlsDatabase(first.db),
                  [],
                  organizationId,
                  userId,
                ),
              ),
            );
            const secondBase = toSafeDbMock(
              driverScopedDb(
                createScopedDb(
                  markRlsDatabase(second.db),
                  [],
                  organizationId,
                  userId,
                ),
              ),
            );
            const probeLock = async (tx: Transaction) => {
              await tx.execute(
                sql`SELECT set_config('stella_test.clause_id', ${clauseId}, true)`,
              );
              await tx.execute(
                sql`SELECT set_config('stella_test.blocked', 'false', true)`,
              );
              await tx.execute(sql`DO $probe$
              BEGIN
                PERFORM 1 FROM clauses WHERE id = current_setting('stella_test.clause_id')::uuid FOR UPDATE NOWAIT;
              EXCEPTION WHEN lock_not_available THEN
                PERFORM set_config('stella_test.blocked', 'true', true);
              END
            $probe$`);
              const rows = await tx.execute(
                sql`SELECT current_setting('stella_test.blocked') = 'true' AS blocked`,
                "objects",
              );
              probed.resolve(rows.at(0)?.["blocked"] === true);
            };
            let firstCalls = 0;
            let secondCalls = 0;
            const firstDb: SafeDb = async (run, retry) => {
              firstCalls += 1;
              const isWrite = firstCalls === 1;
              if (isWrite && !firstWins) {
                held.resolve(undefined);
                await secondHeld.promise;
              }
              return await firstBase(async (tx) => {
                if (isWrite && !firstWins) {
                  await probeLock(tx);
                }
                const value = await run(tx);
                if (isWrite && firstWins) {
                  held.resolve(undefined);
                  await release.promise;
                }
                return value;
              }, retry);
            };
            const secondDb: SafeDb = async (run, retry) => {
              secondCalls += 1;
              const isWrite = secondCalls === 1;
              return await secondBase(async (tx) => {
                if (isWrite && firstWins) {
                  await probeLock(tx);
                }
                const value = await run(tx);
                if (isWrite && !firstWins) {
                  secondHeld.resolve(undefined);
                  await release.promise;
                }
                return value;
              }, retry);
            };
            const firstOperation = Result.gen(() =>
              updateClauseHandler({
                editorId: userId,
                safeDb: firstDb,
                organizationId,
                clauseId,
                body: {
                  body: firstBody,
                  expectedUpdatedAt: opened.toISOString(),
                  expectedBody: initialBody,
                  snapshotVersion: firstSnapshot,
                },
                recordAuditEvent: async () => {
                  firstAudits += 1;
                },
              }),
            );
            operations = [firstOperation];
            await Promise.race([
              held.promise,
              firstOperation.then((result) => {
                throw new Error(
                  `First operation finished before its barrier: ${JSON.stringify(result)}`,
                );
              }),
            ]);
            const secondOperation = Result.gen(() =>
              updateClauseHandler({
                editorId: userId,
                safeDb: secondDb,
                organizationId,
                clauseId,
                body: {
                  body: secondBody,
                  expectedUpdatedAt: opened.toISOString(),
                  expectedBody: initialBody,
                  snapshotVersion: !firstSnapshot,
                },
                recordAuditEvent: async () => {
                  secondAudits += 1;
                },
              }),
            );
            operations.push(secondOperation);
            expect(
              await Promise.race([
                probed.promise,
                secondOperation.then(() => false),
              ]),
            ).toBe(true);
            release.resolve(undefined);
            const [firstResult, secondResult] = await Promise.all([
              firstOperation,
              secondOperation,
            ]);
            const winner = firstWins ? firstResult : secondResult;
            const loser = firstWins ? secondResult : firstResult;
            expect(Result.isOk(winner)).toBe(true);
            expect(Result.isError(loser)).toBe(true);
            if (Result.isError(loser)) {
              expect(loser.error).toMatchObject({ status: 409 });
            }
            const head = await observer.query.clauses.findFirst({
              where: { id: { eq: clauseId } },
            });
            expect(head?.body).toEqual(winnerBody);
            expect(head?.currentVersion).toBe(winnerSnapshot ? 2 : 1);
            const history = await observer
              .select()
              .from(clauseVersions)
              .where(eq(clauseVersions.clauseId, clauseId));
            expect(history).toHaveLength(winnerSnapshot ? 1 : 0);
            if (winnerSnapshot) {
              expect(history.at(0)?.body).toEqual(winnerBody);
            }
            expect(firstAudits).toBe(firstWins ? 1 : 0);
            expect(secondAudits).toBe(firstWins ? 0 : 1);
          } finally {
            release.resolve(undefined);
            secondHeld.resolve(undefined);
            const settled = await Promise.allSettled(operations);
            await observer.delete(clauses).where(eq(clauses.id, clauseId));
            await deleteOrganizationsForTest(observer, [organizationId]);
            await observer.delete(user).where(eq(user.id, userId));
            expect(
              settled.filter((result) => result.status === "rejected"),
            ).toEqual([]);
          }
        });
      }, 15_000);
    }
  }
}

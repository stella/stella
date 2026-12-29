import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  rateEntries,
  rateTables,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import first from "@/api/handlers/rates/first/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { withBillingWorkflow } from "@/api/tests/helpers/billing-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { deleteMatterBillingRecords } from "@/api/tests/helpers/matter-billing-cleanup";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

const terms = {
  name: "Standard",
  currency: "EUR",
  hourlyRate: 13_500,
  effectiveFrom: "2026-01-05",
};

testPostgresWriteWorkflow(
  first,
  "the first matter rate and both audits commit together and replay once",
  async (verify, databaseUrl) => {
    await withBillingWorkflow(
      databaseUrl,
      "rates",
      async ({ context, userId, scopedRead, readEvents, workspaceId }) => {
        const input = (
          person: typeof userId,
          role: "owner" | "intern" = "owner",
        ) =>
          createTestHandlerContext<Parameters<typeof first.handler>[0]>({
            ...context("PUT", role, "/first"),
            body: { ...terms, userId: person },
          });
        const audit = (events: Awaited<ReturnType<typeof readEvents>>) => ({
          eventCount: events.length,
          events: new Set(events),
        });
        const read = async () =>
          await scopedRead(async (tx) => ({
            tables: await tx
              .select({
                id: rateTables.id,
                currency: rateTables.currency,
                isDefault: rateTables.isDefault,
              })
              .from(rateTables)
              .where(eq(rateTables.workspaceId, workspaceId)),
            lines: await tx
              .select({
                id: rateEntries.id,
                rateTableId: rateEntries.rateTableId,
                userId: rateEntries.userId,
                hourlyRate: rateEntries.hourlyRate,
                effectiveFrom: rateEntries.effectiveFrom,
                effectiveTo: rateEntries.effectiveTo,
                activityCodeId: rateEntries.activityCodeId,
              })
              .from(rateEntries)
              .where(eq(rateEntries.workspaceId, workspaceId)),
            ...audit(await readEvents(tx)),
          }));
        const before: Awaited<ReturnType<typeof read>> = {
          tables: [],
          lines: [],
          ...audit([]),
        };
        expect(await first.handler(input(userId, "intern"))).toMatchObject({
          code: 403,
          response: { code: "forbidden" },
        });
        expect(await read()).toEqual(before);
        await verify({
          read,
          before,
          refused: input(mintAuthProviderId<"user">()),
          refusal: {
            code: 400,
            response: {
              code: "rate_entry_user_not_member",
              message: "User is not a member of this organization",
            },
          },
          retry: () => input(userId),
          replay: "stored-response",
          seededIds: [],
          createdPair: {
            keys: ["rateTableId", "rateEntryId"],
            state: (table, line) => ({
              tables: [
                { id: table, currency: terms.currency, isDefault: true },
              ],
              lines: [
                {
                  id: line,
                  rateTableId: table,
                  userId,
                  hourlyRate: cents(terms.hourlyRate),
                  effectiveFrom: terms.effectiveFrom,
                  effectiveTo: null,
                  activityCodeId: null,
                },
              ],
              eventCount: 2,
              events: new Set(
                [table, line].map((resourceId) => ({
                  action: AUDIT_ACTION.CREATE,
                  resourceId,
                  userId,
                })),
              ),
            }),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
if (!databaseUrl || !runPostgres) {
  describe.skip("first rate concurrency and scope (Postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  test("two managers creating the first matter rate together leave one table and one line", async () => {
    await withBillingWorkflow(
      databaseUrl,
      "rates",
      async (
        { context, userId, scopedRead, readEvents, workspaceId },
        contextFor,
      ) => {
        const second = contextFor("rates", "own");
        const submit = async (actor: "owner" | "admin") => {
          const request = (actor === "owner" ? context : second)(
            "PUT",
            actor,
            "/first",
          );
          request.request.headers.set("Idempotency-Key", Bun.randomUUIDv7());
          return await first.handler(
            createTestHandlerContext<Parameters<typeof first.handler>[0]>({
              ...request,
              body: { ...terms, userId },
            }),
          );
        };
        const results = await Promise.all([submit("owner"), submit("admin")]);
        expect(
          results.filter((result) => "rateTableId" in result),
        ).toHaveLength(1);
        expect(results).toContainEqual(
          expect.objectContaining({
            code: 409,
            response: expect.objectContaining({
              code: "conflict",
            }),
          }),
        );
        await scopedRead(async (tx) => {
          expect(
            await tx.$count(
              rateTables,
              eq(rateTables.workspaceId, workspaceId),
            ),
          ).toBe(1);
          expect(
            await tx.$count(
              rateEntries,
              eq(rateEntries.workspaceId, workspaceId),
            ),
          ).toBe(1);
          expect(await readEvents(tx)).toHaveLength(2);
        });
      },
    );
  });
  test("a matter from another firm cannot receive a first rate", async () => {
    await withBillingWorkflow(
      databaseUrl,
      "rates",
      async ({ context, userId }) => {
        await withBillingWorkflow(
          databaseUrl,
          "rates",
          async ({ workspaceId, scopedRead, readEvents }) => {
            const input = context("PUT", "owner", "/first");
            input.request.headers.set("Idempotency-Key", Bun.randomUUIDv7());
            const answer = await first.handler(
              createTestHandlerContext<Parameters<typeof first.handler>[0]>({
                ...input,
                workspaceId,
                body: { ...terms, userId },
              }),
            );
            expect(answer).toMatchObject({
              code: 404,
              response: { code: "not_found" },
            });
            await scopedRead(async (tx) => {
              expect(
                await tx.$count(
                  rateTables,
                  eq(rateTables.workspaceId, workspaceId),
                ),
              ).toBe(0);
              expect(await readEvents(tx)).toHaveLength(0);
            });
          },
        );
      },
    );
  });

  test("a table in another matter of the same firm stays independent", async () => {
    await withBillingWorkflow(
      databaseUrl,
      "rates",
      async ({ db, context, organizationId, userId, workspaceId }) => {
        const sibling = createSafeId<"workspace">();
        const neighbor = {
          id: createSafeId<"rateTable">(),
          organizationId,
          scope: "matter",
          workspaceId: sibling,
          name: "Other",
          currency: "GBP",
          isDefault: true,
        } as const;
        await db.insert(workspaces).values({
          id: sibling,
          organizationId,
          name: "Other",
          reference: sibling,
        });
        await db
          .insert(workspaceMembers)
          .values({ workspaceId: sibling, userId });
        try {
          await db.insert(rateTables).values(neighbor);
          const database = markRlsDatabase(db);
          const scope = [workspaceId, sibling];
          const scopedDb = createScopedDb(
            database,
            scope,
            organizationId,
            userId,
          );
          expect(
            await scopedDb(
              async (tx) =>
                await tx
                  .select({ id: rateTables.id })
                  .from(rateTables)
                  .where(eq(rateTables.workspaceId, sibling)),
            ),
          ).toEqual([{ id: neighbor.id }]);
          const input = context("PUT", "owner", "/first");
          input.request.headers.set("Idempotency-Key", Bun.randomUUIDv7());
          const answer = await first.handler(
            createTestHandlerContext<Parameters<typeof first.handler>[0]>({
              ...input,
              safeDb: createSafeDb(database, scope, organizationId, userId),
              scopedDb,
              body: { ...terms, userId },
            }),
          );
          expect(answer).toHaveProperty("rateTableId");
          const rows = await db
            .select()
            .from(rateTables)
            .where(eq(rateTables.workspaceId, sibling));
          expect(rows).toMatchObject([neighbor]);
          expect(
            await db.$count(rateEntries, eq(rateEntries.workspaceId, sibling)),
          ).toBe(0);
        } finally {
          await deleteMatterBillingRecords(db, { workspaceIds: [sibling] });
        }
      },
    );
  });
}

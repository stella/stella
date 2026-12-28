import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql, TransactionRollbackError } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

import { organization, user } from "@/api/db/auth-schema";
import { usageEvents, workspaces } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { LIMITS } from "@/api/lib/limits";
import {
  monthlyActivityQuery,
  readMonthlyActivity,
} from "@/api/lib/usage/monthly-activity";
import {
  monthlyModelQuery,
  readMonthlyModels,
} from "@/api/lib/usage/monthly-models";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgres) {
  describe.skip("monthly activity (postgres)", () => {
    test("requires a migrated test database", () => expect(true).toBe(true));
  });
} else {
  test("counts actions in the reader's month and combines small purposes", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      expect(
        await rejectionOf(
          db.transaction(async (tx) => {
            const organizationId = mintAuthProviderId<"organization">();
            const other = mintAuthProviderId<"organization">();
            const userId = mintAuthProviderId<"user">();
            const peers = Array.from({ length: 4 }, () =>
              mintAuthProviderId<"user">(),
            );
            const workspaceId = createSafeId<"workspace">();
            const base = createSafeId<"workspace">();
            const periodStart = new Date("2026-03-01T00:00:00Z");
            const periodEnd = new Date("2026-04-01T00:00:00Z");
            await tx.insert(organization).values(
              [organizationId, other].map((id) => ({
                id,
                name: "Vltava",
                slug: id,
                createdAt: periodStart,
              })),
            );
            await tx.insert(user).values(
              [userId, ...peers].map((id) => ({
                id,
                name: "Jiří Šimek",
                email: `${id}@fixture.test`,
              })),
            );
            await tx.insert(workspaces).values({
              id: workspaceId,
              organizationId,
              name: "Lease",
              reference: "L1",
              visibility: "all_members",
            });
            await tx.insert(workspaces).values({
              id: base,
              organizationId,
              name: "Appeal",
              reference: "A1",
              visibility: "all_members",
            });
            const event = {
              workspaceId: base,
              organizationId,
              userId,
              periodStart,
              periodEnd,
              createdAt: periodStart,
              actionType: "chat",
              modelRole: "chat",
              unitsConsumed: 1,
              serviceTier: "standard",
            } as const;
            const phase = {
              ...event,
              actionKind: "chat",
              logicalPhaseId: "draft",
            };
            await tx
              .insert(usageEvents)
              .values([
                phase,
                phase,
                event,
                event,
                { ...event, workspaceId },
                { ...event, organizationId: other, workspaceId: null },
                { ...event, createdAt: periodEnd },
              ]);
            const scope = {
              organizationId,
              month: Temporal.PlainYearMonth.from("2026-03"),
              zone: "UTC",
              today: Temporal.PlainDate.from("2026-04-01"),
              activeWorkspaceIds: [base],
            };
            const firm = {
              ...scope,
              audience: { type: "organization", protectIndividuals: true },
            } as const;
            const open = {
              ...scope,
              audience: { type: "organization", protectIndividuals: false },
            } as const;
            // One or several inaccessible matters contribute only a single sum.
            const firmTotal = {
              type: "activity",
              audience: "organization",
              scope: "shared_matters",
              moreMatters: false,
              contributors: 1,
              uses: 4,
            } as const;
            expect(await readMonthlyActivity(tx, open)).toEqual({
              ...firmTotal,
              purposes: [{ purpose: "chat", uses: 4 }],
              otherUses: 1,
              matters: [{ name: "Appeal", uses: 3 }],
            });
            expect(
              await readMonthlyActivity(tx, {
                ...open,
                activeWorkspaceIds: [],
              }),
            ).toEqual({
              ...firmTotal,
              purposes: [{ purpose: "chat", uses: 4 }],
              otherUses: 4,
              matters: [],
            });
            const own = {
              ...scope,
              audience: { type: "self", userId },
            } as const;
            expect(await readMonthlyActivity(tx, firm)).toEqual({
              type: "withheld",
            });
            await tx
              .insert(usageEvents)
              .values(peers.map((id) => ({ ...phase, userId: id })));
            const summary = {
              type: "activity",
              moreMatters: false,
            } as const;
            const personal = {
              ...summary,
              scope: "visible_matters" as const,
              audience: "self" as const,
              uses: 3,
              purposes: [{ purpose: "chat" as const, uses: 3 }],
              matters: [{ name: "Appeal" }],
            };
            const aggregate = {
              ...summary,
              scope: "shared_matters",
              audience: "organization",
              contributors: 5,
            } as const;
            const visible = {
              ...firm,
              activeWorkspaceIds: [base, workspaceId],
            };
            expect(await readMonthlyActivity(tx, own)).toEqual(personal);
            const firstDay = Temporal.PlainDate.from("2026-03-01");
            expect(
              await readMonthlyActivity(tx, { ...own, today: firstDay }),
            ).toEqual(personal);
            expect(
              await readMonthlyActivity(tx, { ...open, today: firstDay }),
            ).toEqual({ type: "withheld" });
            expect(await readMonthlyActivity(tx, firm)).toEqual({
              type: "withheld",
            });

            expect(await readMonthlyActivity(tx, visible)).toEqual({
              type: "withheld",
            });
            expect(
              await readMonthlyActivity(tx, {
                ...own,
                activeWorkspaceIds: visible.activeWorkspaceIds,
              }),
            ).toEqual({
              ...personal,
              uses: 4,
              purposes: [{ purpose: "chat", uses: 4 }],
              matters: [{ name: "Appeal" }, { name: "Lease" }],
            });
            await tx
              .insert(usageEvents)
              .values({ ...event, actionType: "case_law" });
            expect(await readMonthlyActivity(tx, firm)).toEqual({
              type: "withheld",
            });

            await tx.insert(usageEvents).values(
              peers.map((id) => ({
                ...event,
                userId: id,
                workspaceId,
              })),
            );
            const closed = {
              ...aggregate,
              uses: 13,
              purposes: [],
              matters: [
                { name: "Appeal", uses: 8 },
                { name: "Lease", uses: 5 },
              ],
            };
            expect(await readMonthlyActivity(tx, visible)).toEqual(closed);
            expect(
              await readMonthlyActivity(tx, {
                ...visible,
                today: Temporal.PlainDate.from("2026-03-15"),
              }),
            ).toEqual({ type: "withheld" });
            expect(
              await readMonthlyActivity(tx, {
                ...visible,
                today: Temporal.PlainDate.from("2026-03-01"),
              }),
            ).toEqual({ type: "withheld" });
            await tx.insert(usageEvents).values([
              { ...event, createdAt: new Date("2026-02-28T23:15:00Z") },
              {
                ...event,
                actionType: "doc_review",
                createdAt: new Date("2026-03-31T22:15:00Z"),
              },
            ]);
            expect(
              await readMonthlyActivity(tx, { ...own, zone: "Europe/Prague" }),
            ).toEqual({
              ...personal,
              uses: 5,
              purposes: [
                { purpose: "case_law", uses: 1 },
                { purpose: "chat", uses: 4 },
              ],
            });
            const beforeDelete = await readMonthlyActivity(tx, firm);
            const beforeModels = await readMonthlyModels(tx, firm);
            for (const month of ["2026-02", "2026-03"]) {
              for (const activeWorkspaceIds of [[base], [base, workspaceId]]) {
                const selection = {
                  ...firm,
                  month: Temporal.PlainYearMonth.from(month),
                  activeWorkspaceIds,
                };
                const shifted = { ...selection, zone: "Europe/Prague" };
                expect(await readMonthlyActivity(tx, shifted)).toEqual(
                  await readMonthlyActivity(tx, selection),
                );
                expect(await readMonthlyModels(tx, shifted)).toEqual(
                  await readMonthlyModels(tx, selection),
                );
              }
            }
            await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
            expect(beforeDelete).toMatchObject({
              type: "activity",
              otherUses: 5,
            });
            expect(await readMonthlyActivity(tx, firm)).toEqual(beforeDelete);
            expect(await readMonthlyModels(tx, firm)).toEqual(beforeModels);
            expect(await readMonthlyActivity(tx, visible)).toEqual(
              beforeDelete,
            );
            expect(await readMonthlyActivity(tx, open)).toMatchObject({
              uses: 14,
              otherUses: 5,
            });
            await tx
              .insert(usageEvents)
              .values({ ...phase, actionKind: "review" });
            expect(await readMonthlyActivity(tx, own)).toMatchObject({
              uses: 6,
            });
            const extra = Array.from(
              { length: LIMITS.matterActivityPageSizeMax },
              (_, i) => ({
                id: createSafeId<"workspace">(),
                name: `File ${i}`,
                reference: `F${i}`,
                organizationId,
                visibility: "all_members" as const,
              }),
            );
            await tx.insert(workspaces).values(extra);
            await tx
              .insert(usageEvents)
              .values(extra.map(({ id }) => ({ ...event, workspaceId: id })));
            const removed = [0, 1].map((index) => ({
              id: createSafeId<"workspace">(),
              organizationId,
              name: "Example",
              reference: `REM${index}`,
              visibility: "all_members" as const,
            }));
            await tx.insert(workspaces).values(removed);
            for (const [index, matter] of removed.entries()) {
              const people = [userId, ...peers].slice(index * 2, index * 2 + 3);
              await tx.insert(usageEvents).values(
                people.map((id) => ({
                  ...event,
                  workspaceId: matter.id,
                  userId: id,
                  createdAt: new Date("2026-01-10T12:00:00Z"),
                  modelProvider: "openai" as const,
                  modelId: "sample",
                  inputTokens: 10,
                  outputTokens: 20,
                })),
              );
            }
            const january = {
              ...firm,
              month: Temporal.PlainYearMonth.from("2026-01"),
              activeWorkspaceIds: removed.map((row) => row.id),
            };
            for (const matter of removed) {
              expect(await readMonthlyActivity(tx, january)).toEqual({
                type: "withheld",
              });
              expect(await readMonthlyModels(tx, january)).toEqual({
                type: "withheld",
              });
              await tx.delete(workspaces).where(eq(workspaces.id, matter.id));
            }
            expect(await readMonthlyActivity(tx, january)).toEqual({
              type: "withheld",
            });
            expect(await readMonthlyModels(tx, january)).toEqual({
              type: "withheld",
            });
            expect(
              await readMonthlyActivity(tx, {
                ...january,
                audience: open.audience,
              }),
            ).toMatchObject({ uses: 6, otherUses: 6, contributors: 5 });
            const many = await readMonthlyActivity(tx, {
              ...own,
              activeWorkspaceIds: [base, ...extra.map(({ id }) => id)],
            });
            expect(many).toMatchObject({ type: "activity", moreMatters: true });
            if (many.type === "activity") {
              expect(many.matters).toHaveLength(
                LIMITS.matterActivityPageSizeMax,
              );
            }
            expect(await readMonthlyModels(tx, own)).toEqual({
              type: "before_recording",
            });
            const measured = {
              ...event,
              modelProvider: "openai",
              modelId: "gpt-5.4-mini",
              inputTokens: 110,
              outputTokens: 40,
              cacheReadTokens: 45,
              cacheWriteTokens: 5,
              reasoningTokens: 30,
              rawUsageMicroUnits: 12_500,
            } as const;
            await tx.insert(usageEvents).values([
              measured,
              { ...measured, isByok: true },
              { ...measured, workspaceId: null, modelId: "excluded" },
              {
                ...measured,
                modelProvider: "openai_compatible",
                modelId: "private-name",
                isByok: true,
                outputTokens: null,
              },
            ]);
            const model = {
              provider: "openai",
              model: "gpt-5.4-mini",
              tokens: { type: "reported", total: "150" },
            } as const;
            expect(await readMonthlyModels(tx, own)).toEqual({
              type: "recorded",
              partial: true,
              rows: [
                { ...model, cost: { type: "included" } },
                { ...model, cost: { type: "estimated", usd: "0.12500" } },
                {
                  provider: "openai_compatible",
                  model: null,
                  tokens: { type: "not_reported" },
                  cost: { type: "no_price" },
                },
              ],
            });
            expect(await readMonthlyModels(tx, firm)).toEqual({
              type: "withheld",
            });
            const may = {
              ...firm,
              month: Temporal.PlainYearMonth.from("2026-05"),
              today: Temporal.PlainDate.from("2026-06-01"),
            };
            const mayCalls = [userId, ...peers].map((id) => ({
              ...measured,
              userId: id,
              createdAt: new Date("2026-05-04T00:00:00Z"),
            }));
            expect(await readMonthlyModels(tx, may)).toEqual({
              type: "withheld",
            });
            const restricted = createSafeId<"workspace">();
            await tx.insert(workspaces).values({
              id: restricted,
              organizationId,
              name: "Archive",
              reference: "R1",
              visibility: "admins_and_assigned",
            });
            const shared = extra.map(({ id }) => id);
            const first = shared.at(0);
            if (!first) {
              panic("Missing shared matter fixture");
            }
            await tx.insert(usageEvents).values([
              ...mayCalls,
              ...mayCalls.map((call) => ({ ...call, isByok: true })),
              ...mayCalls.map((call) => ({
                ...call,
                workspaceId: restricted,
                modelId: "other",
              })),
              {
                ...measured,
                workspaceId: first,
                createdAt: new Date("2026-05-04T00:00:00Z"),
              },
            ]);
            const unrestricted = { ...may, audience: open.audience };
            expect(await readMonthlyModels(tx, unrestricted)).toMatchObject({
              type: "recorded",
              rows: [
                {
                  ...model,
                  tokens: { type: "reported", total: "900" },
                  cost: { type: "included" },
                },
                {
                  ...model,
                  tokens: { type: "reported", total: "750" },
                  cost: { type: "estimated", usd: "0.62500" },
                },
                {
                  model: "other",
                  tokens: { type: "reported", total: "750" },
                  cost: { type: "included" },
                },
              ],
            });
            expect(await readMonthlyActivity(tx, unrestricted)).toMatchObject({
              type: "activity",
              uses: 16,
              otherUses: 6,
              matters: [{ name: "Appeal", uses: 10 }],
            });
            // Each pair of month and matter selections must give the same
            // safe projection, even for an administrator with extra grants.
            for (const today of ["2026-05-15", "2026-05-30", "2026-06-01"]) {
              for (const additional of [[], [first]]) {
                const reader = {
                  ...may,
                  today: Temporal.PlainDate.from(today),
                  activeWorkspaceIds: [base, ...additional],
                };
                const extraAccess = {
                  ...reader,
                  activeWorkspaceIds: [
                    ...reader.activeWorkspaceIds,
                    restricted,
                  ],
                };
                const models = await readMonthlyModels(tx, reader);
                const activity = await readMonthlyActivity(tx, reader);
                expect(await readMonthlyModels(tx, extraAccess)).toEqual(
                  models,
                );
                expect(await readMonthlyActivity(tx, extraAccess)).toEqual(
                  activity,
                );
                // The single contributor on the extra matter is part of every
                // total, including when its name is not accessible.
                expect(models).toEqual({ type: "withheld" });
                expect(activity).toEqual({ type: "withheld" });
              }
            }
            await tx.insert(usageEvents).values([
              ...mayCalls.map((call) => ({
                ...call,
                actionType: "case_law" as const,
              })),
              ...mayCalls.map((call) => ({ ...call, workspaceId: first })),
              {
                ...measured,
                workspaceId: first,
                actionType: "case_law",
                createdAt: new Date("2026-05-04T00:00:00Z"),
              },
            ]);
            for (const activeWorkspaceIds of [
              [base],
              [base, first],
              [base, restricted],
              [base, first, restricted],
            ]) {
              const reader = { ...may, activeWorkspaceIds };
              expect(await readMonthlyActivity(tx, reader)).toMatchObject({
                type: "activity",
                uses: 27,
                purposes: [],
              });
              expect(await readMonthlyModels(tx, reader)).toMatchObject({
                type: "recorded",
                rows: [
                  { ...model, tokens: { type: "reported", total: "2550" } },
                  { ...model, tokens: { type: "reported", total: "750" } },
                  {
                    model: "other",
                    tokens: { type: "reported", total: "750" },
                  },
                ],
              });
            }
            const across = mayCalls.map((call) => ({
              ...call,
              actionKind: "chat" as const,
              logicalPhaseId: "across",
            }));
            await tx
              .insert(usageEvents)
              .values([
                ...across,
                ...across.map((call) => ({ ...call, workspaceId: first })),
              ]);
            expect(
              await readMonthlyActivity(tx, {
                ...may,
                activeWorkspaceIds: [base, first],
              }),
            ).toEqual({ type: "withheld" });
            await tx.insert(usageEvents).values(
              Array.from({ length: 101 }, (_, i) => ({
                ...measured,
                modelId: `model-${i}`,
              })),
            );
            expect(await readMonthlyModels(tx, firm)).toEqual({
              type: "withheld",
            });
            const plan = await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS)
              ${monthlyActivityQuery(tx, firm).getSQL()}`);
            const lines = JSON.stringify(executedRows(plan));
            expect(lines).toContain("usage_events");
            expect(lines).toContain("Execution Time");
            const modelPlan = await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS)
              ${monthlyModelQuery(tx, firm).getSQL()}`);
            expect(JSON.stringify(executedRows(modelPlan))).toContain(
              "Execution Time",
            );
            tx.rollback();
          }),
        ),
      ).toBeInstanceOf(TransactionRollbackError);
    });
  });
}

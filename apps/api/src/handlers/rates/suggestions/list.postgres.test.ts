import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { RATE_CARD_READ_PERMISSION } from "@stll/permissions";

import {
  rateEntries,
  rateTables,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";
import { deleteMatterBillingRecords } from "@/api/tests/helpers/matter-billing-cleanup";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import {
  rateSuggestionScalingScenario,
  readSuggestions as read,
} from "@/api/tests/read-scaling/rate-suggestions";

const date = "2026-02-01";
const table = async (
  { db, organizationId }: BillingWorkflow,
  workspaceId: SafeId<"workspace">,
  currency = "EUR",
) => {
  const rateTableId = createSafeId<"rateTable">();
  await db.insert(rateTables).values({
    id: rateTableId,
    organizationId,
    scope: "matter",
    workspaceId,
    name: "Rates",
    currency,
    isDefault: true,
  });
  return async (
    userId: SafeId<"user">,
    amount: number,
    effectiveFrom = "2026-01-01",
    effectiveTo: string | null = null,
  ) => {
    await db.insert(rateEntries).values({
      id: createSafeId<"rateEntry">(),
      rateTableId,
      workspaceId,
      userId,
      hourlyRate: cents(amount),
      effectiveFrom,
      effectiveTo,
    });
  };
};

const history = async (
  f: BillingWorkflow,
  run: (
    add: (
      amount: number,
      options?: {
        colleague?: number;
        hidden?: boolean;
        archived?: boolean;
        currency?: string;
        from?: string;
        to?: string;
        worked?: string;
        repeat?: number;
      },
    ) => Promise<void>,
  ) => Promise<void>,
) => {
  const { db, organizationId, memberId, userId } = f;
  const workspaceIds: SafeId<"workspace">[] = [];
  try {
    await run(async (amount, options = {}) => {
      const workspaceId = createSafeId<"workspace">();
      workspaceIds.push(workspaceId);
      await db.insert(workspaces).values({
        id: workspaceId,
        organizationId,
        name: "Other",
        reference: workspaceId,
        status: options.archived
          ? WORKSPACE_STATUS.archived
          : WORKSPACE_STATUS.active,
      });
      await db.insert(workspaceMembers).values(
        (options.hidden ? [memberId] : [memberId, userId]).map((id) => ({
          workspaceId,
          userId: id,
        })),
      );
      await db
        .update(workspaces)
        .set({ visibility: MATTER_VISIBILITY.assignedOnly })
        .where(eq(workspaces.id, workspaceId));
      const rate = await table(f, workspaceId, options.currency);
      await rate(memberId, amount, options.from, options.to);
      if (options.colleague !== undefined) {
        await rate(userId, options.colleague);
      }
      await db.insert(timeEntries).values(
        Array.from({ length: options.repeat ?? 1 }, () => ({
          id: createSafeId<"timeEntry">(),
          organizationId,
          workspaceId,
          userId: memberId,
          dateWorked: options.worked ?? date,
          timezoneId: "UTC",
          durationMinutes: 60,
          billedMinutes: 60,
          narrative: "Draft",
          rateAtEntry: cents(amount),
          currency: options.currency ?? "EUR",
          billable: true,
        })),
      );
    });
  } finally {
    if (workspaceIds.length) {
      await deleteMatterBillingRecords(db, { workspaceIds });
    }
  }
};

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
if (!databaseUrl || !runPostgres) {
  describe.skip("rate suggestions (Postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  test("ten and two hundred entries use the same reads and only the latest fifty matters vote", async () => {
    await withBillingWorkflow(databaseUrl, "rates", async (f) => {
      const { db, organizationId, memberId, userId } = f;
      const matters = Array.from({ length: 51 }, () =>
        createSafeId<"workspace">(),
      );
      const tables = matters.map((workspaceId) => ({
        id: createSafeId<"rateTable">(),
        organizationId,
        workspaceId,
        scope: "matter" as const,
        name: "Standard",
        currency: "EUR",
        isDefault: true,
      }));
      const work = Array.from({ length: 200 }, (_, i) => ({
        id: createSafeId<"timeEntry">(),
        organizationId,
        workspaceId: matters[i % 51],
        userId: memberId,
        dateWorked: i % 51 === 50 ? "2025-11-01" : date,
        timezoneId: "UTC",
        durationMinutes: 10,
        billedMinutes: 10,
        narrative: "Draft",
        rateAtEntry: cents(10_000),
        currency: "EUR",
        billable: true,
      }));
      try {
        await db.insert(workspaces).values(
          matters.map((id) => ({
            id,
            organizationId,
            reference: id,
            name: "Other",
          })),
        );
        await db
          .insert(workspaceMembers)
          .values(matters.map((workspaceId) => ({ workspaceId, userId })));
        await db.insert(rateTables).values(tables);
        // 25 each in the recent set. The older matter would give the lower amount a majority.
        await db.insert(rateEntries).values(
          tables.map(({ id, workspaceId }, i) => ({
            id: createSafeId<"rateEntry">(),
            workspaceId,
            rateTableId: id,
            userId: memberId,
            hourlyRate: cents(i % 2 === 0 ? 10_000 : 20_000),
            effectiveFrom: i % 2 === 0 ? "2025-08-01" : "2025-09-01",
          })),
        );
        await db.insert(timeEntries).values(work.slice(0, 10));
        const small = await rateSuggestionScalingScenario.measure(f);
        await db.insert(timeEntries).values(work.slice(10));
        const large = await rateSuggestionScalingScenario.measure(f);
        expect(
          readScalingViolations({
            small,
            large,
            budget: { maxStatements: 3, maxTransactionRoundTrips: 2 },
          }),
        ).toEqual([]);
        expect(large.statements).toBe(small.statements);
        expect(large.transactionRoundTrips).toBe(small.transactionRoundTrips);
        expect(await read(f)).toEqual({
          items: [
            {
              name: "Timekeeper",
              currency: "EUR",
              hourlyRate: 20_000,
              usual: true,
            },
          ],
        });
      } finally {
        await deleteMatterBillingRecords(db, { workspaceIds: matters });
      }
    });
  });
  test("only this matter supplies colleagues and the response exposes no source matter", async () => {
    await withBillingWorkflow(databaseUrl, "rates", async (f) => {
      await history(f, async (add) => {
        await add(25_000, { colleague: 45_000 });
        const usual = {
          name: "Timekeeper",
          currency: "EUR",
          hourlyRate: 25_000,
          usual: true,
        };
        expect(await read(f)).toEqual({ items: [usual] });
        const rate = await table(f, f.workspaceId);
        await rate(f.userId, 30_000);
        expect(await read(f)).toEqual({
          items: [usual, { ...usual, hourlyRate: 30_000, usual: false }],
        });
      });
    });
  });
  test("a limited rate reader gets the matter card but no signal from another person's time", async () => {
    await withBillingWorkflow(databaseUrl, "rates", async (f) => {
      await history(f, async (add) => {
        await add(25_000);
        const rate = await table(f, f.workspaceId);
        await rate(f.userId, 30_000);
        const colleague = {
          name: "Timekeeper",
          currency: "EUR",
          hourlyRate: 30_000,
          usual: false,
        };
        const card = RATE_CARD_READ_PERMISSION;
        expect(await read(f, "owner", f.memberId, card)).toEqual({
          items: [colleague],
        });
        expect(
          await read(f, "owner", f.memberId, { ...card, timeEntry: ["read"] }),
        ).toEqual({ items: [colleague] });
        expect(
          await read(f, "owner", f.memberId, {
            ...card,
            timeEntry: ["approve"],
          }),
        ).toEqual({ items: [colleague] });
        expect(
          await read(f, "owner", f.memberId, {
            ...card,
            timeEntry: ["read", "approve"],
          }),
        ).toEqual({
          items: [{ ...colleague, usual: true, hourlyRate: 25_000 }, colleague],
        });
      });
    });
  });
  test("the earliest supported day has no prior history", async () => {
    await withBillingWorkflow(databaseUrl, "rates", async (f) => {
      expect(
        await read(f, "owner", f.memberId, undefined, "0001-01-01"),
      ).toEqual({ items: [] });
    });
  });
  test("a reader without rate access cannot obtain suggestions", async () => {
    await withBillingWorkflow(databaseUrl, "rates", async (f) => {
      const rate = await table(f, f.workspaceId);
      await rate(f.userId, 30_000);
      expect(await read(f, "member")).toMatchObject({
        code: 403,
        response: { code: "forbidden" },
      });
    });
  });
  test("unassigned and archived matters never contribute, nor do expired, future or different-currency rates", async () => {
    await withBillingWorkflow(databaseUrl, "rates", async (f) => {
      await table(f, f.workspaceId);
      await history(f, async (add) => {
        await add(100, { hidden: true });
        await add(200, { archived: true });
        await add(300, { to: "2026-01-31" });
        await add(400, { from: "2026-02-02" });
        await add(500, { currency: "GBP" });
        await add(600, { worked: "2025-01-31" });
        expect(await read(f)).toEqual({ items: [] });
      });
    });
  });
  test("another organization's person cannot draw even the destination's suggestions", async () => {
    await withBillingWorkflow(databaseUrl, "rates", async (f) => {
      const rate = await table(f, f.workspaceId);
      await rate(f.userId, 30_000);
      await withBillingWorkflow(databaseUrl, "rates", async (other) => {
        expect(await read(f, "owner", other.userId)).toEqual({ items: [] });
      });
    });
  });
  test("one vote per matter, newest on a tie, usual first and distinct colleagues only", async () => {
    await withBillingWorkflow(databaseUrl, "rates", async (f) => {
      await history(f, async (add) => {
        await add(10_000, { repeat: 55 });
        await add(25_000, { from: date });
        const usual = {
          name: "Timekeeper",
          currency: "EUR",
          hourlyRate: 25_000,
          usual: true,
        };
        expect(await read(f)).toEqual({ items: [usual] });
        const rate = await table(f, f.workspaceId);
        await rate(f.userId, 25_000);
        await rate(f.context("GET", "admin", "").user.id, 30_000);
        await rate(f.context("GET", "intern", "").user.id, 30_000);
        expect(await read(f)).toEqual({
          items: [usual, { ...usual, hourlyRate: 30_000, usual: false }],
        });
        await add(10_000);
        expect(await read(f)).toEqual({
          items: [
            { ...usual, hourlyRate: 10_000 },
            { ...usual, usual: false },
            { ...usual, hourlyRate: 30_000, usual: false },
          ],
        });
      });
    });
  });
}

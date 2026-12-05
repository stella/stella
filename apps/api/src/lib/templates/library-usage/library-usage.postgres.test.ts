import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { parseTimeZoneId } from "@stll/time";

import { organization, user } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  auditLogs,
  BUILT_IN_STYLE_USAGE_ITEM_ID,
  libraryUsageEvents,
  libraryUsageItems,
  organizationSettings,
  templates,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { deleteLibraryUsage } from "@/api/lib/account-deletion-steps";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import {
  libraryUseOperationKey,
  recordLibraryUses,
} from "@/api/lib/templates/library-usage/record";
import type { LibraryUse } from "@/api/lib/templates/library-usage/record";
import {
  purgeExpiredLibraryUses,
  recountDueLibraryUsage,
  recountLibraryUsageItems,
} from "@/api/lib/templates/library-usage/recount";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const db = rootDb;
const orgA = mintAuthProviderId<"organization">();
const orgB = mintAuthProviderId<"organization">();
const alice = mintAuthProviderId<"user">();
const bob = mintAuthProviderId<"user">();
const carol = mintAuthProviderId<"user">();

const templateId = (suffix: number) =>
  toSafeId<"template">(
    `01990000-00d3-7000-8000-${suffix.toString(16).padStart(12, "0")}`,
  );
const NDA = templateId(1);
const LEASE = templateId(2);
const OTHER_ORG_TEMPLATE = templateId(3);

/** A Thursday morning; the window of an organization on UTC ends that day. */
const NOW = new Date("2026-10-29T06:00:00Z");
const at = (iso: string) => new Date(iso);

const as = (member: SafeId<"user">, org: SafeId<"organization">) => ({
  // The member's own request scope, under row security.
  run: async <T>(fn: (tx: Transaction) => Promise<T>) =>
    await createScopedDb(markRlsDatabase(db), [], org, member)(fn),
});

const record = async (
  member: SafeId<"user">,
  org: SafeId<"organization">,
  uses: readonly LibraryUse[],
) =>
  await as(member, org).run(
    async (tx) =>
      await recordLibraryUses({
        tx,
        organizationId: org,
        userId: member,
        uses,
      }),
  );

const templateUse = (id: SafeId<"template">, entity: string): LibraryUse => ({
  item: { kind: "template", id },
  operationKey: libraryUseOperationKey("entity", entity),
});

const usesOf = async (org: SafeId<"organization">, itemId: string) =>
  await db
    .select({
      userId: libraryUsageEvents.userId,
      operationKey: libraryUsageEvents.operationKey,
    })
    .from(libraryUsageEvents)
    .where(
      and(
        eq(libraryUsageEvents.organizationId, org),
        eq(libraryUsageEvents.itemId, itemId),
      ),
    );

const countsOf = async (org: SafeId<"organization">, itemId: string) =>
  (
    await db
      .select({
        uses: libraryUsageItems.uses90d,
        people: libraryUsageItems.people90d,
        weekly: libraryUsageItems.weeklyUses,
        windowEndOn: libraryUsageItems.windowEndOn,
        refreshDueAt: libraryUsageItems.refreshDueAt,
      })
      .from(libraryUsageItems)
      .where(
        and(
          eq(libraryUsageItems.organizationId, org),
          eq(libraryUsageItems.itemId, itemId),
        ),
      )
  ).at(0);

/** Places a recorded use at `occurredAt`, as if it had happened then. */
const backdate = async (operationKey: string, occurredAt: Date) =>
  await db
    .update(libraryUsageEvents)
    .set({ occurredAt })
    .where(eq(libraryUsageEvents.operationKey, operationKey));

const recount = async (
  org: SafeId<"organization">,
  itemId: string,
  now: Date,
) =>
  await db.transaction(
    async (tx) =>
      await recountLibraryUsageItems(asTestRaw<Transaction>(tx), {
        keys: [{ organizationId: org, itemKind: "template", itemId }],
        now,
      }),
  );

/** Thirteen weekly counts, oldest first, from the index of each nonzero. */
const weeks = (counts: Record<number, number>) =>
  Array.from({ length: 13 }, (_, index) => counts[index] ?? 0);

const schedulerDb = () => asTestRaw<SchedulerDb>(db);
const RUN_ID = createSafeId<"schedulerJobRun">();

/** Every message in a refusal's cause chain: the driver's error is the cause
 *  of the query builder's. */
const refusalOf = async (run: Promise<unknown>): Promise<string> =>
  await run.then(
    () => "no refusal",
    (error: unknown) => {
      const messages: string[] = [];
      let current: unknown = error;
      while (current instanceof Error) {
        messages.push(current.message);
        current = current.cause;
      }
      return messages.join(" | ");
    },
  );

describe.skipIf(!enabled)("library usage", () => {
  beforeAll(async () => {
    await db.insert(organization).values(
      [orgA, orgB].map((id) => ({
        id,
        name: "Library usage fixture",
        slug: id,
        createdAt: NOW,
      })),
    );
    await db.insert(user).values(
      [alice, bob, carol].map((id) => ({
        id,
        name: "Fixture member",
        email: `${id}@example.test`,
        emailVerified: true,
      })),
    );
  });

  beforeEach(async () => {
    await db
      .delete(organizationSettings)
      .where(inArray(organizationSettings.organizationId, [orgA, orgB]));
    await db
      .delete(libraryUsageItems)
      .where(inArray(libraryUsageItems.organizationId, [orgA, orgB]));
    await db
      .delete(templates)
      .where(inArray(templates.organizationId, [orgA, orgB]));
    await db.insert(templates).values(
      [
        { id: NDA, organizationId: orgA, createdBy: alice },
        { id: LEASE, organizationId: orgA, createdBy: alice },
        { id: OTHER_ORG_TEMPLATE, organizationId: orgB, createdBy: carol },
      ].map((row, index) => ({
        ...row,
        name: `Fixture template ${String(index)}`,
        fileName: `fixture-${String(index)}.docx`,
        s3Key: `${row.organizationId}/fixture/${String(index)}`,
        sizeBytes: 16,
      })),
    );
  });

  describe("recording uses", () => {
    test("a replayed operation counts once and separate operations count separately", async () => {
      await record(alice, orgA, [templateUse(NDA, "doc-1")]);
      await record(alice, orgA, [templateUse(NDA, "doc-1")]);
      await record(alice, orgA, [templateUse(NDA, "doc-2")]);

      expect(
        (await usesOf(orgA, NDA))
          .map(({ operationKey }) => operationKey)
          .toSorted(),
      ).toEqual(["entity:doc-1", "entity:doc-2"]);
      // The first use creates the item's row and marks it for a recount.
      expect((await countsOf(orgA, NDA))?.refreshDueAt).not.toBeNull();
    });

    test("the built-in style is one item per organization without a row of its own", async () => {
      await record(alice, orgA, [
        {
          item: { kind: "built_in_style" },
          operationKey: libraryUseOperationKey("entity", "blank-1"),
        },
      ]);
      await record(carol, orgB, [
        {
          item: { kind: "built_in_style" },
          operationKey: libraryUseOperationKey("entity", "blank-1"),
        },
      ]);

      expect(await usesOf(orgA, BUILT_IN_STYLE_USAGE_ITEM_ID)).toHaveLength(1);
      expect(await usesOf(orgB, BUILT_IN_STYLE_USAGE_ITEM_ID)).toHaveLength(1);
    });

    test("a member cannot count another organization's item", async () => {
      await record(alice, orgA, [templateUse(OTHER_ORG_TEMPLATE, "doc-1")]);

      expect(await usesOf(orgA, OTHER_ORG_TEMPLATE)).toEqual([]);
      expect(await usesOf(orgB, OTHER_ORG_TEMPLATE)).toEqual([]);
      expect(await countsOf(orgB, OTHER_ORG_TEMPLATE)).toBeUndefined();
    });

    test("the request role reads counts of its own organization only and can neither read uses nor write counts", async () => {
      await record(alice, orgA, [templateUse(NDA, "doc-1")]);
      await record(carol, orgB, [templateUse(OTHER_ORG_TEMPLATE, "doc-1")]);

      const visible = await as(alice, orgA).run(
        async (tx) =>
          await tx
            .select({ itemId: libraryUsageItems.itemId })
            .from(libraryUsageItems),
      );
      expect(visible).toEqual([{ itemId: NDA }]);

      expect(
        await refusalOf(
          as(alice, orgA).run(
            async (tx) => await tx.select().from(libraryUsageEvents),
          ),
        ),
      ).toContain("permission denied for table library_usage_events");
      expect(
        await refusalOf(
          as(alice, orgA).run(
            async (tx) =>
              await tx
                .update(libraryUsageItems)
                .set({ uses90d: 1000, people90d: 1 })
                .where(eq(libraryUsageItems.itemId, NDA)),
          ),
        ),
      ).toContain("permission denied for table library_usage_items");
      // A use is always the acting member's own.
      expect(
        await refusalOf(
          as(alice, orgA).run(
            async (tx) =>
              await tx.insert(libraryUsageEvents).values({
                organizationId: orgA,
                itemKind: "template",
                itemId: NDA,
                operationKey: "entity:forged",
                userId: bob,
              }),
          ),
        ),
      ).toContain("row-level security policy");
    });
  });

  describe("recounting", () => {
    test("counts ninety days ending today in thirteen weeks, oldest first", async () => {
      const placed = [
        ["doc-today", "2026-10-29T05:00:00Z"],
        ["doc-6-days", "2026-10-23T23:00:00Z"],
        ["doc-7-days", "2026-10-22T00:00:00Z"],
        ["doc-89-days", "2026-08-01T00:00:00Z"],
        ["doc-90-days", "2026-07-31T23:59:59Z"],
      ] as const;
      await record(
        alice,
        orgA,
        placed.map(([entity]) => templateUse(NDA, entity)),
      );
      for (const [entity, occurredAt] of placed) {
        // db-await-in-loop: five fixture rows, each placed at its own time.
        await backdate(`entity:${entity}`, at(occurredAt));
      }

      await recount(orgA, NDA, NOW);
      expect(await countsOf(orgA, NDA)).toEqual({
        uses: 4,
        people: 1,
        weekly: weeks({ 0: 1, 11: 1, 12: 2 }),
        windowEndOn: "2026-10-29",
        // The counts are stale once the window moves to the next day.
        refreshDueAt: at("2026-10-30T00:00:00Z"),
      });

      // A day later the 89-day use has left the window and every use is a
      // day older.
      await recount(orgA, NDA, at("2026-10-30T06:00:00Z"));
      expect(await countsOf(orgA, NDA)).toMatchObject({
        uses: 3,
        weekly: weeks({ 11: 2, 12: 1 }),
        windowEndOn: "2026-10-30",
      });
    });

    test("an organization's window and weeks follow the day in its own zone", async () => {
      await db.insert(organizationSettings).values({
        organizationId: orgB,
        timeZone: parseTimeZoneId("Europe/Prague"),
      });
      const placed = [
        // 00:30 on 23 October in Prague: six days ago there, seven in UTC.
        ["c-6-days", "2026-10-22T23:30:00Z"],
        // 00:30 on 1 August in Prague: the window's first day there, a day
        // before the window in UTC.
        ["c-89-days", "2026-07-31T22:30:00Z"],
      ] as const;
      await record(
        carol,
        orgB,
        placed.map(([entity]) => templateUse(OTHER_ORG_TEMPLATE, entity)),
      );
      for (const [entity, occurredAt] of placed) {
        // db-await-in-loop: two fixture rows, each placed at its own time.
        await backdate(`entity:${entity}`, at(occurredAt));
      }

      await recount(orgB, OTHER_ORG_TEMPLATE, NOW);
      expect(await countsOf(orgB, OTHER_ORG_TEMPLATE)).toEqual({
        uses: 2,
        people: 1,
        weekly: weeks({ 0: 1, 12: 1 }),
        windowEndOn: "2026-10-29",
        // Midnight in Prague, an hour before the UTC one.
        refreshDueAt: at("2026-10-29T23:00:00Z"),
      });
      // The purge keeps every use some organization's window still counts.
      expect(
        await purgeExpiredLibraryUses(schedulerDb(), {
          now: NOW,
          runId: RUN_ID,
        }),
      ).toBe(0);
    });

    test("a recount judged at a stale time keeps a later use due and counts it on the next run", async () => {
      // The NDA's only earlier use has aged out of the window ending on
      // 29 October; a new use lands on 30 October, after that window.
      await record(alice, orgA, [
        templateUse(NDA, "aged-out"),
        templateUse(NDA, "after-window"),
      ]);
      await backdate("entity:aged-out", at("2026-07-15T12:00:00Z"));
      await backdate("entity:after-window", at("2026-10-30T09:00:00Z"));

      // A run judged at 29 October finds nothing inside its window, yet the
      // item stays due: the later use is not counted yet.
      await recount(orgA, NDA, NOW);
      expect(await countsOf(orgA, NDA)).toMatchObject({
        uses: 0,
        windowEndOn: "2026-10-29",
        refreshDueAt: at("2026-10-30T00:00:00Z"),
      });

      // The next run takes it and counts the later use.
      expect(
        await recountDueLibraryUsage(schedulerDb(), {
          now: at("2026-10-30T10:00:00Z"),
          runId: RUN_ID,
        }),
      ).toBe(1);
      expect(await countsOf(orgA, NDA)).toMatchObject({
        uses: 1,
        people: 1,
        windowEndOn: "2026-10-30",
      });
    });

    test("a recount is a fixed point", async () => {
      await record(alice, orgA, [templateUse(NDA, "doc-1")]);
      await backdate("entity:doc-1", at("2026-10-28T12:00:00Z"));

      await recount(orgA, NDA, NOW);
      const first = await countsOf(orgA, NDA);
      await recount(orgA, NDA, NOW);
      expect(await countsOf(orgA, NDA)).toEqual(first);
    });

    test("people count distinct members as they come and go", async () => {
      await record(alice, orgA, [templateUse(NDA, "a-1")]);
      await record(alice, orgA, [templateUse(NDA, "a-2")]);
      await backdate("entity:a-1", at("2026-10-27T12:00:00Z"));
      await backdate("entity:a-2", at("2026-10-28T12:00:00Z"));
      await recount(orgA, NDA, NOW);
      expect(await countsOf(orgA, NDA)).toMatchObject({ uses: 2, people: 1 });

      await record(bob, orgA, [templateUse(NDA, "b-1")]);
      await backdate("entity:b-1", at("2026-08-10T12:00:00Z"));
      await recount(orgA, NDA, NOW);
      expect(await countsOf(orgA, NDA)).toMatchObject({ uses: 3, people: 2 });

      // Bob's only use ages out first (the window now starts on 11 August);
      // both of Alice's are still inside it.
      await recount(orgA, NDA, at("2026-11-08T06:00:00Z"));
      expect(await countsOf(orgA, NDA)).toMatchObject({ uses: 2, people: 1 });

      // Nothing left in the window: zero counts and nothing due.
      await recount(orgA, NDA, at("2027-02-01T06:00:00Z"));
      expect(await countsOf(orgA, NDA)).toMatchObject({
        uses: 0,
        people: 0,
        weekly: weeks({}),
        refreshDueAt: null,
      });
    });

    test("the scheduled recount takes due items only and the purge expired uses only", async () => {
      await record(alice, orgA, [
        templateUse(NDA, "recent"),
        templateUse(NDA, "expired"),
        templateUse(LEASE, "current"),
      ]);
      await backdate("entity:recent", at("2026-10-28T12:00:00Z"));
      await backdate("entity:expired", at("2026-06-01T12:00:00Z"));
      await backdate("entity:current", at("2026-10-28T12:00:00Z"));
      // The lease's counts are current until tomorrow; the NDA's are due.
      await recount(orgA, LEASE, NOW);
      await db
        .update(libraryUsageItems)
        .set({ refreshDueAt: at("2026-10-29T00:00:00Z") })
        .where(eq(libraryUsageItems.itemId, NDA));
      const leaseBefore = await countsOf(orgA, LEASE);

      expect(
        await recountDueLibraryUsage(schedulerDb(), {
          now: NOW,
          runId: RUN_ID,
        }),
      ).toBe(1);
      expect(await countsOf(orgA, NDA)).toMatchObject({ uses: 1, people: 1 });
      expect(await countsOf(orgA, LEASE)).toEqual(leaseBefore);
      // Nothing else is due until the window moves.
      expect(
        await recountDueLibraryUsage(schedulerDb(), {
          now: NOW,
          runId: RUN_ID,
        }),
      ).toBe(0);

      expect(
        await purgeExpiredLibraryUses(schedulerDb(), {
          now: NOW,
          runId: RUN_ID,
        }),
      ).toBe(1);
      expect(
        (await usesOf(orgA, NDA)).map(({ operationKey }) => operationKey),
      ).toEqual(["entity:recent"]);
      expect(
        await purgeExpiredLibraryUses(schedulerDb(), {
          now: NOW,
          runId: RUN_ID,
        }),
      ).toBe(0);
      // The purge removed only what the counts had already left out.
      expect(await countsOf(orgA, NDA)).toMatchObject({ uses: 1 });
    });

    test("recounting one organization's item leaves another organization's alone", async () => {
      await record(alice, orgA, [templateUse(NDA, "doc-1")]);
      await record(carol, orgB, [templateUse(OTHER_ORG_TEMPLATE, "doc-1")]);
      await backdate("entity:doc-1", at("2026-10-28T12:00:00Z"));

      await recount(orgA, NDA, NOW);
      expect(await countsOf(orgA, NDA)).toMatchObject({ uses: 1 });
      expect(await countsOf(orgB, OTHER_ORG_TEMPLATE)).toMatchObject({
        uses: 0,
        windowEndOn: null,
      });
    });
  });

  describe("removal", () => {
    test("deleting an item deletes its counts and uses", async () => {
      await record(alice, orgA, [templateUse(NDA, "doc-1")]);
      await record(alice, orgA, [templateUse(LEASE, "doc-2")]);

      await db.delete(templates).where(eq(templates.id, NDA));

      expect(await countsOf(orgA, NDA)).toBeUndefined();
      expect(await usesOf(orgA, NDA)).toEqual([]);
      expect(await usesOf(orgA, LEASE)).toHaveLength(1);
    });

    test("account erasure removes the person's uses everywhere and their share of the counts", async () => {
      await record(alice, orgA, [templateUse(NDA, "a-1")]);
      await record(bob, orgA, [templateUse(NDA, "b-1")]);
      await record(bob, orgA, [templateUse(NDA, "b-2")]);
      await record(carol, orgB, [templateUse(OTHER_ORG_TEMPLATE, "c-1")]);
      // Bob's use from a time he belonged to the other organization too.
      await db.insert(libraryUsageEvents).values({
        organizationId: orgB,
        itemKind: "template",
        itemId: OTHER_ORG_TEMPLATE,
        operationKey: "entity:b-elsewhere",
        userId: bob,
      });
      await db.execute(sql`
      UPDATE ${libraryUsageEvents}
      SET occurred_at = ${"2026-10-28T12:00:00Z"}::timestamptz
      WHERE organization_id IN (${orgA}, ${orgB})`);
      await recount(orgA, NDA, NOW);
      expect(await countsOf(orgA, NDA)).toMatchObject({ uses: 3, people: 2 });
      await db
        .update(libraryUsageItems)
        .set({ refreshDueAt: null })
        .where(eq(libraryUsageItems.itemId, NDA));

      await db.transaction(
        async (tx) => await deleteLibraryUsage(asTestRaw<Transaction>(tx), bob),
      );

      expect((await usesOf(orgA, NDA)).map(({ userId }) => userId)).toEqual([
        alice,
      ]);
      expect(
        (await usesOf(orgB, OTHER_ORG_TEMPLATE)).map(({ userId }) => userId),
      ).toEqual([carol]);
      // One audit event per organization: a count and the account, no item or
      // operation identifiers.
      const erasureAudits = await db
        .select({
          organizationId: auditLogs.organizationId,
          resourceId: auditLogs.resourceId,
          metadata: auditLogs.metadata,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.LIBRARY_USAGE),
            inArray(auditLogs.organizationId, [orgA, orgB]),
          ),
        );
      expect(erasureAudits).toHaveLength(2);
      expect(erasureAudits).toContainEqual({
        organizationId: orgA,
        resourceId: bob,
        metadata: { operation: "account-deletion", useCount: 2 },
      });
      expect(erasureAudits).toContainEqual({
        organizationId: orgB,
        resourceId: bob,
        metadata: { operation: "account-deletion", useCount: 1 },
      });
      // The erasure marks the items due; the next recount drops Bob.
      expect((await countsOf(orgA, NDA))?.refreshDueAt).not.toBeNull();
      await recount(orgA, NDA, NOW);
      expect(await countsOf(orgA, NDA)).toMatchObject({ uses: 1, people: 1 });
    });
  });
});

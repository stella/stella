import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { parseTimeZoneId } from "@stll/time";

import {
  member as organizationMembers,
  organization,
  user,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  agentSkills,
  auditLogs,
  BUILT_IN_STYLE_USAGE_ITEM_ID,
  libraryUsageEvents,
  libraryUsageItems,
  organizationSettings,
  styleSets,
  templates,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { savePracticeJurisdictions } from "@/api/handlers/organization-settings/practice-jurisdictions";
import { deleteLibraryUsage } from "@/api/lib/account-deletion-steps";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import {
  libraryUseOperationKey,
  recordLibraryUses,
  recordLibraryUsesAfterCommit,
} from "@/api/lib/templates/library-usage/record";
import type { LibraryUse } from "@/api/lib/templates/library-usage/record";
import {
  LIBRARY_USAGE_RECOUNT_BATCH_SIZE,
  purgeExpiredLibraryUses,
  recountDueLibraryUsage,
  recountLibraryUsageItems,
} from "@/api/lib/templates/library-usage/recount";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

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
/** Alice's private skill, which no one else in her organization can read. */
const PRIVATE_SKILL = toSafeId<"agentSkill">(
  "01990000-00d3-7000-8001-000000000001",
);
const LEASE = templateId(2);
const OTHER_ORG_TEMPLATE = templateId(3);
/** Carol's skill and style set, in the other organization. */
const OTHER_ORG_SKILL = toSafeId<"agentSkill">(
  "01990000-00d3-7000-8001-000000000002",
);
const styleSetId = (suffix: number) =>
  toSafeId<"styleSet">(
    `01990000-00d3-7000-8002-${suffix.toString(16).padStart(12, "0")}`,
  );
const HOUSE_STYLE = styleSetId(1);
const OTHER_ORG_STYLE = styleSetId(2);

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

const skillUse = (id: SafeId<"agentSkill">, message: string): LibraryUse => ({
  item: { kind: "skill", id },
  operationKey: libraryUseOperationKey("chat-message", message),
});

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

const allTimeUsesOf = async (org: SafeId<"organization">, itemId: string) =>
  (
    await db
      .select({ uses: libraryUsageItems.allTimeUses })
      .from(libraryUsageItems)
      .where(
        and(
          eq(libraryUsageItems.organizationId, org),
          eq(libraryUsageItems.itemId, itemId),
        ),
      )
  ).at(0)?.uses;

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
      await recountLibraryUsageItems(testTransaction(tx), {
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
  await run
    .then(() => "no refusal")
    .catch((error: unknown) => {
      const messages: string[] = [];
      let current: unknown = error;
      while (current instanceof Error) {
        messages.push(current.message);
        current = current.cause;
      }
      return messages.join(" | ");
    });

const joinOrganization = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
) => {
  await db.insert(organizationMembers).values({
    id: `member-${userId}`,
    organizationId,
    userId,
    role: "member",
    createdAt: NOW,
  });
};

/** A private skill of `owner` in `org`, written past row security. */
const insertPrivateSkill = async (
  id: SafeId<"agentSkill">,
  org: SafeId<"organization">,
  owner: SafeId<"user">,
) => {
  await joinOrganization(org, owner);
  await db.insert(agentSkills).values({
    id,
    organizationId: org,
    userId: owner,
    scope: "private",
    origin: "authored",
    slug: `skill-${id.slice(-4)}`,
    name: "Fixture skill",
    description: "A fixture skill.",
    metadata: {},
    contentHash: "0".repeat(64),
    body: "Review.",
    enabled: true,
  });
};

/** A raw usage row of the request role, in the columns it may insert. */
const insertUsageRow = async (
  member: SafeId<"user">,
  org: SafeId<"organization">,
  item:
    | { kind: "skill"; id: SafeId<"agentSkill"> }
    | { kind: "style_set"; id: SafeId<"styleSet"> },
) =>
  await as(member, org).run(
    async (tx) =>
      await tx.execute(
        item.kind === "skill"
          ? sql`
            INSERT INTO ${libraryUsageItems} (organization_id, item_kind, item_id, skill_id)
            VALUES (${org}, 'skill', ${item.id}, ${item.id})`
          : sql`
            INSERT INTO ${libraryUsageItems} (organization_id, item_kind, item_id, style_set_id)
            VALUES (${org}, 'style_set', ${item.id}, ${item.id})`,
      ),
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
    await recordNewOrganizationAccessState(db, {
      organizationId: orgA,
      now: NOW,
    });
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
      .delete(organizationMembers)
      .where(inArray(organizationMembers.organizationId, [orgA, orgB]));
    await db
      .delete(agentSkills)
      .where(inArray(agentSkills.organizationId, [orgA, orgB]));
    await db
      .delete(organizationSettings)
      .where(inArray(organizationSettings.organizationId, [orgA, orgB]));
    await db
      .delete(libraryUsageItems)
      .where(inArray(libraryUsageItems.organizationId, [orgA, orgB]));
    await db
      .delete(templates)
      .where(inArray(templates.organizationId, [orgA, orgB]));
    await db
      .delete(styleSets)
      .where(inArray(styleSets.organizationId, [orgA, orgB]));
    await db.insert(styleSets).values(
      [
        { id: HOUSE_STYLE, organizationId: orgA, createdBy: alice },
        { id: OTHER_ORG_STYLE, organizationId: orgB, createdBy: carol },
      ].map((row, index) => ({
        ...row,
        name: `Fixture style ${String(index)}`,
        fileName: `style-${String(index)}.docx`,
        s3Key: `${row.organizationId}/style-sets/${String(index)}`,
        sizeBytes: 16,
      })),
    );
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
      // Nor by writing the row directly, in the columns the request role may
      // insert: the template's key carries its organization.
      expect(
        await refusalOf(
          as(alice, orgA).run(
            async (tx) =>
              await tx.execute(sql`
                INSERT INTO ${libraryUsageItems} (organization_id, item_kind, item_id, template_id)
                VALUES (${orgA}, 'template', ${OTHER_ORG_TEMPLATE}, ${OTHER_ORG_TEMPLATE})`),
          ),
        ),
      ).toContain("library_usage_items_template_fk");
    });

    test("a count cannot name another organization's skill or style set", async () => {
      await insertPrivateSkill(OTHER_ORG_SKILL, orgB, carol);

      // Both items exist, so only keys carrying the organization refuse them.
      expect(
        await refusalOf(
          insertUsageRow(alice, orgA, { kind: "skill", id: OTHER_ORG_SKILL }),
        ),
      ).toContain("library_usage_items_skill_fk");
      expect(
        await refusalOf(
          insertUsageRow(alice, orgA, {
            kind: "style_set",
            id: OTHER_ORG_STYLE,
          }),
        ),
      ).toContain("library_usage_items_style_set_fk");
      // The same rows in the items' own organization are admitted.
      await insertUsageRow(carol, orgB, { kind: "skill", id: OTHER_ORG_SKILL });
      await insertUsageRow(carol, orgB, {
        kind: "style_set",
        id: OTHER_ORG_STYLE,
      });
      expect(await countsOf(orgB, OTHER_ORG_SKILL)).toBeDefined();
      expect(await countsOf(orgB, OTHER_ORG_STYLE)).toBeDefined();
      expect(await countsOf(orgA, OTHER_ORG_SKILL)).toBeUndefined();
      expect(await countsOf(orgA, OTHER_ORG_STYLE)).toBeUndefined();
    });

    test("a use counts only against an item the person can still read", async () => {
      await insertPrivateSkill(PRIVATE_SKILL, orgA, alice);
      await joinOrganization(orgA, bob);
      await record(alice, orgA, [skillUse(PRIVATE_SKILL, "alice-1")]);
      // Her use is counted, so nothing is due for the item any more.
      await db
        .update(libraryUsageItems)
        .set({ refreshDueAt: null })
        .where(eq(libraryUsageItems.itemId, PRIVATE_SKILL));

      // Bob names the skill but cannot read it: his use is not counted, even
      // though the item's row exists from hers.
      await record(bob, orgA, [skillUse(PRIVATE_SKILL, "bob-1")]);

      expect(await usesOf(orgA, PRIVATE_SKILL)).toEqual([
        { userId: alice, operationKey: "chat-message:alice-1" },
      ]);
      expect((await countsOf(orgA, PRIVATE_SKILL))?.refreshDueAt).toBeNull();
    });

    test("a use recorded after its operation commits needs the person's membership", async () => {
      await joinOrganization(orgA, alice);
      const recordAfterCommit = async (
        person: SafeId<"user">,
        entity: string,
      ) =>
        await recordLibraryUsesAfterCommit({
          safeDb: toSafeDbMock(
            createScopedDb(markRlsDatabase(db), [], orgA, person),
          ),
          organizationId: orgA,
          userId: person,
          uses: [templateUse(NDA, entity)],
        });

      await recordAfterCommit(alice, "review-1");
      // Bob holds no membership (an erased account, a removed member).
      await recordAfterCommit(bob, "review-2");

      expect(await usesOf(orgA, NDA)).toEqual([
        { userId: alice, operationKey: "entity:review-1" },
      ]);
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

    test("a settings write that moves the zone marks every count due", async () => {
      // 00:30 on 1 August in Prague: a day before the window in UTC, its
      // first day in Prague.
      await record(carol, orgB, [templateUse(OTHER_ORG_TEMPLATE, "c-edge")]);
      await backdate("entity:c-edge", at("2026-07-31T22:30:00Z"));
      // Judged in UTC the use is outside the window and nothing is due.
      await recount(orgB, OTHER_ORG_TEMPLATE, NOW);
      expect(await countsOf(orgB, OTHER_ORG_TEMPLATE)).toMatchObject({
        uses: 0,
        refreshDueAt: null,
      });

      // A Czech primary jurisdiction puts the organization on Prague time.
      await as(carol, orgB).run(
        async (tx) =>
          await savePracticeJurisdictions({
            organizationId: orgB,
            requested: [{ countryCode: "CZ", isPrimary: true }],
            recordAuditEvent: async () => undefined,
            tx,
          }),
      );
      expect(
        (await countsOf(orgB, OTHER_ORG_TEMPLATE))?.refreshDueAt,
      ).not.toBeNull();

      // The recount it is due for judges the window in Prague and counts
      // the use.
      await recount(orgB, OTHER_ORG_TEMPLATE, at("2026-10-29T12:00:00Z"));
      expect(await countsOf(orgB, OTHER_ORG_TEMPLATE)).toMatchObject({
        uses: 1,
        windowEndOn: "2026-10-29",
      });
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
      expect(await countsOf(orgA, NDA)).toEqual(
        expect.objectContaining({
          uses: 0,
          windowEndOn: "2026-10-29",
          refreshDueAt: at("2026-10-30T00:00:00Z"),
        }),
      );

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
      // Expiry takes a use out of the table, never out of the all-time count.
      expect(await allTimeUsesOf(orgA, NDA)).toBe(2);
      expect(await allTimeUsesOf(orgA, LEASE)).toBe(1);
    });

    test("the recount adds each recorded use to the all-time count once, whatever its age", async () => {
      await record(alice, orgA, [templateUse(NDA, "first")]);
      // A replayed operation records nothing.
      await record(alice, orgA, [templateUse(NDA, "first")]);
      await record(bob, orgA, [templateUse(NDA, "old")]);
      await backdate("entity:first", at("2026-10-28T12:00:00Z"));
      await backdate("entity:old", at("2026-06-01T12:00:00Z"));
      expect(await allTimeUsesOf(orgA, NDA)).toBe(0);
      await recount(orgA, NDA, NOW);
      expect(await countsOf(orgA, NDA)).toMatchObject({ uses: 1 });
      expect(await allTimeUsesOf(orgA, NDA)).toBe(2);
      // A later recount adds nothing it counted before.
      await recount(orgA, NDA, NOW);
      expect(await allTimeUsesOf(orgA, NDA)).toBe(2);
      await record(bob, orgA, [templateUse(NDA, "second")]);
      await recount(orgA, NDA, NOW);
      expect(await allTimeUsesOf(orgA, NDA)).toBe(3);
    });

    test("the scheduled recount takes the oldest due items first", async () => {
      const queued = Array.from(
        { length: LIBRARY_USAGE_RECOUNT_BATCH_SIZE + 1 },
        (_, index) => templateId(100 + index),
      );
      await db.insert(templates).values(
        queued.map((id, index) => ({
          id,
          organizationId: orgA,
          createdBy: alice,
          name: `Queued template ${String(index)}`,
          fileName: `queued-${String(index)}.docx`,
          s3Key: `${orgA}/queued/${String(index)}`,
          sizeBytes: 16,
        })),
      );
      // A full batch of recently due items, then the one due longest.
      const oldest = templateId(100 + LIBRARY_USAGE_RECOUNT_BATCH_SIZE);
      await db.insert(libraryUsageItems).values(
        queued.map((id) => ({
          organizationId: orgA,
          itemKind: "template" as const,
          itemId: id,
          templateId: id,
          refreshDueAt:
            id === oldest
              ? at("2026-10-20T00:00:00Z")
              : at("2026-10-29T05:00:00Z"),
        })),
      );

      expect(
        await recountDueLibraryUsage(schedulerDb(), {
          now: NOW,
          runId: RUN_ID,
        }),
      ).toBe(LIBRARY_USAGE_RECOUNT_BATCH_SIZE);
      expect(await countsOf(orgA, oldest)).toMatchObject({
        windowEndOn: "2026-10-29",
      });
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

    test("deleting a skill or a style set deletes its counts and uses, and the built-in style's stay", async () => {
      await insertPrivateSkill(PRIVATE_SKILL, orgA, alice);
      await record(alice, orgA, [
        skillUse(PRIVATE_SKILL, "alice-1"),
        {
          item: { kind: "style_set", id: HOUSE_STYLE },
          operationKey: libraryUseOperationKey("entity", "styled-1"),
        },
        {
          item: { kind: "built_in_style" },
          operationKey: libraryUseOperationKey("entity", "blank-1"),
        },
      ]);
      expect(await usesOf(orgA, PRIVATE_SKILL)).toHaveLength(1);
      expect(await usesOf(orgA, HOUSE_STYLE)).toHaveLength(1);

      await db.delete(agentSkills).where(eq(agentSkills.id, PRIVATE_SKILL));
      expect(await countsOf(orgA, PRIVATE_SKILL)).toBeUndefined();
      expect(await usesOf(orgA, PRIVATE_SKILL)).toEqual([]);
      expect(await usesOf(orgA, HOUSE_STYLE)).toHaveLength(1);

      await db.delete(styleSets).where(eq(styleSets.id, HOUSE_STYLE));
      expect(await countsOf(orgA, HOUSE_STYLE)).toBeUndefined();
      expect(await usesOf(orgA, HOUSE_STYLE)).toEqual([]);
      expect(await usesOf(orgA, BUILT_IN_STYLE_USAGE_ITEM_ID)).toHaveLength(1);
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
        async (tx) => await deleteLibraryUsage(testTransaction(tx), bob),
      );

      expect((await usesOf(orgA, NDA)).map(({ userId }) => userId)).toEqual([
        alice,
      ]);
      expect(
        (await usesOf(orgB, OTHER_ORG_TEMPLATE)).map(({ userId }) => userId),
      ).toEqual([carol]);
      // The all-time count keeps how often the item was used, which names
      // no one: the erased person's uses stay counted.
      expect(await allTimeUsesOf(orgA, NDA)).toBe(3);
      // Bob's use in the other organization was never recounted: the
      // erasure counts it before erasing it.
      expect(await allTimeUsesOf(orgB, OTHER_ORG_TEMPLATE)).toBe(1);
      await recount(orgB, OTHER_ORG_TEMPLATE, NOW);
      expect(await allTimeUsesOf(orgB, OTHER_ORG_TEMPLATE)).toBe(2);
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

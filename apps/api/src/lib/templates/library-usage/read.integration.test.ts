import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { inArray } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  BUILT_IN_STYLE_USAGE_ITEM_ID,
  libraryUsageItems,
  templates,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import listStyleSets from "@/api/handlers/style-sets/list";
import { listTemplatesHandler } from "@/api/handlers/templates/list";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { readLibraryUsage } from "@/api/lib/templates/library-usage/read";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { withQueryLogger } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the shared RLS fixture builds the complete migration schema on first use.
setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;
const seededTemplateIds: SafeId<"template">[] = [];

const ZERO_WEEKS = Array.from({ length: 13 }, () => 0);
/** Thirteen weeks, oldest first, with uses in the last two. */
const RECENT_WEEKS = [...ZERO_WEEKS.slice(0, 11), 3, 4];
/** Uses of a counted item before the window. */
const EARLIER_USES = 30;
const LAST_USED_AT = new Date("2026-12-06T09:30:00.000Z");
const NEVER_USED = { uses: 0, lastUsedAt: null };
const allTime = (uses: number) => ({
  uses: uses + EARLIER_USES,
  lastUsedAt: LAST_USED_AT,
});

/** A member's own request scope, under row security. */
const memberDb = (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
  workspaceId: SafeId<"workspace">,
  database: TestDatabase = testDb,
): SafeDb =>
  toSafeDbMock(
    driverScopedDb(
      createScopedDb(database, [workspaceId], organizationId, userId),
    ),
  );

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterEach(async () => {
  await testDb
    .delete(libraryUsageItems)
    .where(inArray(libraryUsageItems.organizationId, [ids.orgA, ids.orgB]));
  if (seededTemplateIds.length > 0) {
    await testDb
      .delete(templates)
      .where(inArray(templates.id, seededTemplateIds.splice(0)));
  }
});

afterAll(async () => {
  await releaseRlsFixture();
});

const seedTemplates = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
  count: number,
): Promise<SafeId<"template">[]> => {
  const created = Array.from({ length: count }, () =>
    toSafeId<"template">(Bun.randomUUIDv7()),
  );
  seededTemplateIds.push(...created);
  await testDb.insert(templates).values(
    created.map((id, index) => ({
      id,
      organizationId,
      name: `Services agreement ${String(index)}`,
      fileName: "services-agreement.docx",
      s3Key: buildTemplateS3Key(organizationId, id),
      sizeBytes: 1024,
      createdBy: userId,
    })),
  );
  return created;
};

type CountedUse = {
  uses: number;
  people: number;
  weekly: number[];
};

const countTemplateUse = async (
  organizationId: SafeId<"organization">,
  templateId: SafeId<"template">,
  { uses, people, weekly }: CountedUse,
) =>
  await testDb.insert(libraryUsageItems).values({
    organizationId,
    itemKind: "template",
    itemId: templateId,
    templateId,
    uses90d: uses,
    people90d: people,
    weeklyUses: weekly,
    windowEndOn: "2026-12-07",
    allTimeUses: uses + EARLIER_USES,
    lastUsedAt: LAST_USED_AT,
  });

const countBuiltInStyleUse = async (
  organizationId: SafeId<"organization">,
  { uses, people, weekly }: CountedUse,
) =>
  await testDb.insert(libraryUsageItems).values({
    organizationId,
    itemKind: "style_set",
    itemId: BUILT_IN_STYLE_USAGE_ITEM_ID,
    uses90d: uses,
    people90d: people,
    weeklyUses: weekly,
    windowEndOn: "2026-12-07",
    allTimeUses: uses + EARLIER_USES,
    lastUsedAt: LAST_USED_AT,
  });

const listTemplatesOf = async (
  safeDb: SafeDb,
  organizationId: SafeId<"organization">,
) => {
  const page = await Result.gen(() =>
    listTemplatesHandler({
      safeDb,
      organizationId,
      query: { limit: LIMITS.templatesPageSizeMax },
    }),
  );
  if (Result.isError(page)) {
    return panic("The template list failed", page.error);
  }
  return page.value.items;
};

const listStyleSetsOf = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
  workspaceId: SafeId<"workspace">,
) => {
  const response = await listStyleSets.handler(
    asTestRaw<Parameters<typeof listStyleSets.handler>[0]>({
      safeDb: memberDb(organizationId, userId, workspaceId),
      user: { id: userId },
      session: { activeOrganizationId: organizationId },
      memberRole: sessionMemberRole("owner"),
      query: {},
      request: new Request("https://example.test/v1/style-sets"),
      route: "/v1/style-sets" satisfies ApiRoutePath,
    }),
  );
  if (response instanceof HttpStatusResponse) {
    return panic("The style set list failed");
  }
  return response;
};

describe("library usage on the list endpoints", () => {
  test("a template carries its counts, or zeros when no use was counted", async () => {
    const [used, unused] = await seedTemplates(ids.orgA, ids.userA1, 2);
    if (used === undefined || unused === undefined) {
      throw new Error("Two templates were seeded");
    }
    await countTemplateUse(ids.orgA, used, {
      uses: 7,
      people: 2,
      weekly: RECENT_WEEKS,
    });

    const items = await listTemplatesOf(
      memberDb(ids.orgA, ids.userA1, ids.wsA1),
      ids.orgA,
    );
    const usageById = new Map(items.map((item) => [item.id, item.usage]));

    expect(usageById.get(used)).toEqual({
      uses: 7,
      people: 2,
      weekly: RECENT_WEEKS,
      allTime: allTime(7),
    });
    expect(usageById.get(unused)).toEqual({
      uses: 0,
      people: 0,
      weekly: ZERO_WEEKS,
      allTime: NEVER_USED,
    });
  });

  test("each organization reads its own built-in style counts, never another's", async () => {
    // Both organizations count the built-in style under the same item id.
    await countBuiltInStyleUse(ids.orgA, {
      uses: 5,
      people: 3,
      weekly: RECENT_WEEKS,
    });
    await countBuiltInStyleUse(ids.orgB, {
      uses: 40,
      people: 9,
      weekly: [...ZERO_WEEKS.slice(0, 12), 40],
    });

    const forA = await listStyleSetsOf(ids.orgA, ids.userA1, ids.wsA1);
    expect(forA.builtInStyleUsage).toEqual({
      uses: 5,
      people: 3,
      weekly: RECENT_WEEKS,
      allTime: allTime(5),
    });
    await testDb
      .delete(libraryUsageItems)
      .where(inArray(libraryUsageItems.organizationId, [ids.orgA]));
    // With its own row gone, A still sees zeros rather than B's row.
    const forAWithout = await listStyleSetsOf(ids.orgA, ids.userA1, ids.wsA1);
    expect(forAWithout.builtInStyleUsage).toEqual({
      uses: 0,
      people: 0,
      weekly: ZERO_WEEKS,
      allTime: NEVER_USED,
    });
  });

  test("row security keeps another organization's counts out even when asked by id", async () => {
    const [otherTemplate] = await seedTemplates(ids.orgB, ids.userB1, 1);
    if (otherTemplate === undefined) {
      throw new Error("One template was seeded");
    }
    await countTemplateUse(ids.orgB, otherTemplate, {
      uses: 12,
      people: 4,
      weekly: RECENT_WEEKS,
    });

    // A member of A names B's organization and template outright: the read
    // runs in A's scope, so row security answers with nothing.
    const usageOf = (
      await memberDb(
        ids.orgA,
        ids.userA1,
        ids.wsA1,
      )(
        async (tx) =>
          await readLibraryUsage(tx, {
            organizationId: ids.orgB,
            kind: "template",
            itemIds: [otherTemplate],
          }),
      )
    ).unwrap();
    expect(usageOf(otherTemplate)).toEqual({
      uses: 0,
      people: 0,
      weekly: ZERO_WEEKS,
      allTime: NEVER_USED,
    });
    // B itself reads the counts, so the row is there to be kept out.
    const forB = await listTemplatesOf(
      memberDb(ids.orgB, ids.userB1, ids.wsB1),
      ids.orgB,
    );
    expect(forB.find((item) => item.id === otherTemplate)?.usage.uses).toBe(12);
  });

  test("a page reads its usage in the same statements for 3 templates as for 40", async () => {
    const counted = withQueryLogger(testDb, queryCountLogger);
    const measure = async () =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const items = await listTemplatesOf(
          memberDb(ids.orgA, ids.userA1, ids.wsA1, counted),
          ids.orgA,
        );
        const seeded = items.filter((item) =>
          seededTemplateIds.includes(item.id),
        );
        return {
          statements: counter.count,
          transactions: counter.transactions,
          counted: seeded.filter((item) => item.usage.uses > 0).length,
          rows: seeded.length,
        };
      });

    for (const id of await seedTemplates(ids.orgA, ids.userA1, 3)) {
      await countTemplateUse(ids.orgA, id, {
        uses: 1,
        people: 1,
        weekly: [...ZERO_WEEKS.slice(0, 12), 1],
      });
    }
    const few = await measure();
    const more = await seedTemplates(ids.orgA, ids.userA1, 37);
    await testDb.insert(libraryUsageItems).values(
      more.map((templateId) => ({
        organizationId: ids.orgA,
        itemKind: "template" as const,
        itemId: templateId,
        templateId,
        uses90d: 1,
        people90d: 1,
        weeklyUses: [...ZERO_WEEKS.slice(0, 12), 1],
        windowEndOn: "2026-12-07",
      })),
    );
    const many = await measure();

    expect(few).toMatchObject({ counted: 3, rows: 3 });
    expect(many).toMatchObject({ counted: 40, rows: 40 });
    expect(few.statements).toBeGreaterThan(0);
    expect(many.statements).toBe(few.statements);
    expect(many.transactions).toBe(few.transactions);
  });
});

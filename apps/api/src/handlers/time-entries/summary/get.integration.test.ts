import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";

import { user as authUser } from "@/api/db/auth-schema";
import { featureEnrolments, timeEntries } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import readTimeEntrySummary from "./get";

// timeout: Boot the shared PGlite engine and RLS fixture before the reads.
setDefaultTimeout(120_000);
type SummaryCtx = Parameters<typeof readTimeEntrySummary.handler>[0];

let db: TestDatabase;
let ids: TestIds;
const entryIds: SafeId<"timeEntry">[] = [];

const seedEntry = async (
  overrides: Partial<Omit<typeof timeEntries.$inferInsert, "id">>,
) => {
  const id = createSafeId<"timeEntry">();
  await db.insert(timeEntries).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userAdmin,
    activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
    dateWorked: "2019-03-10",
    timezoneId: "UTC",
    durationMinutes: 60,
    billedMinutes: 60,
    rateAtEntry: cents(10_000),
    currency: "USD",
    narrative: "Drafted the lease review",
    status: "draft",
    ...overrides,
  });
  entryIds.push(id);
};

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;
  await db
    .update(authUser)
    .set({ emailVerified: true })
    .where(eq(authUser.id, ids.userAdmin));
  await db
    .insert(featureEnrolments)
    .values({
      organizationId: ids.orgA,
      userId: ids.userAdmin,
      featureId: "time-billing",
    })
    .onConflictDoNothing();
});
afterAll(async () => {
  try {
    if (entryIds.length > 0) {
      await db.delete(timeEntries).where(inArray(timeEntries.id, entryIds));
    }
  } finally {
    await releaseRlsFixture();
  }
});

const read = async (dateFrom: string, dateTo: string) =>
  await readTimeEntrySummary.handler(
    asTestRaw<SummaryCtx>({
      request: new Request("https://example.test/time-entries"),
      route: "/v1/time-entries/:workspaceId/summary" satisfies ApiRoutePath,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
      memberRole: sessionMemberRole("owner"),
      workspaceId: ids.wsA1,
      query: { dateFrom, dateTo },
      safeDb: createSafeDb(db, [ids.wsA1, ids.wsA2], ids.orgA, ids.userAdmin),
      scopedDb: createScopedDb(
        db,
        [ids.wsA1, ids.wsA2],
        ids.orgA,
        ids.userAdmin,
      ),
    }),
  );

test("the personal summary names the member's own latest day in the matter", async () => {
  expect(await read("2019-04-01", "2019-04-30")).toMatchObject({
    scope: "personal",
    entryCount: 0,
    latestDateWorked: null,
  });

  await seedEntry({ dateWorked: "2019-03-10" });
  await seedEntry({ dateWorked: "2019-03-12", durationMinutes: 30 });
  // Neither another matter's time nor a colleague's is the member's here.
  await seedEntry({ dateWorked: "2019-05-20", workspaceId: ids.wsA2 });
  await seedEntry({ dateWorked: "2019-05-21", userId: ids.userA1 });

  expect(await read("2019-04-01", "2019-04-30")).toMatchObject({
    entryCount: 0,
    totalMinutes: 0,
    latestDateWorked: "2019-03-12",
  });
  expect(await read("2019-03-01", "2019-03-11")).toMatchObject({
    entryCount: 1,
    totalMinutes: 60,
    latestDateWorked: "2019-03-12",
  });
});

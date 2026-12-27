import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import { billingCodes, rateEntries, rateTables } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  resolveWorkspaceRatesInTransaction,
  workspaceRateLookupKey,
} from "@/api/lib/billing/rates";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * A matter's rate comes from its own default table, then its client's
 * default card, then the firm's; another organization's cards never price
 * it. wsA1's client is contactA and wsA2's is contactA2 in the fixture.
 */

const DATE = "2026-03-02";
const FIRM_FALLBACK = 10_000;
const CLIENT_PERSON = 20_000;
const CLIENT_FIRM_ACTIVITY = 25_000;
const MATTER_FALLBACK = 30_000;
const OTHER_FIRM_FALLBACK = 99_000;
const FIRM_ACTIVITY_CODE = "F-CALL";

let db: TestDatabase;
let ids: TestIds;

const scopedSafeDb = (): SafeDb =>
  asTestRaw<SafeDb>(
    createSafeDb(db, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );

const insertTable = async (
  values: Omit<typeof rateTables.$inferInsert, "id" | "name" | "isDefault">,
) => {
  const id = createSafeId<"rateTable">();
  await db
    .insert(rateTables)
    .values({ id, name: "Card", isDefault: true, ...values });
  return id;
};

const insertLine = async (
  values: Omit<typeof rateEntries.$inferInsert, "id" | "effectiveFrom">,
) => {
  await db.insert(rateEntries).values({
    id: createSafeId<"rateEntry">(),
    effectiveFrom: "2026-01-01",
    ...values,
  });
};

beforeAll(async () => {
  db = await getTestDb();
});

// Every test owns its organization, matters and cards, so a card one test adds
// prices nothing in another.
beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(db, ids);

  const firmCodeId = createSafeId<"billingCode">();
  await db.insert(billingCodes).values({
    id: firmCodeId,
    organizationId: ids.orgA,
    scope: "organization",
    workspaceId: null,
    type: "activity",
    code: FIRM_ACTIVITY_CODE,
    label: "Firm call",
  });
  const firmTable = await insertTable({
    organizationId: ids.orgA,
    scope: "organization",
    currency: "CZK",
  });
  await insertLine({
    workspaceId: null,
    rateTableId: firmTable,
    hourlyRate: cents(FIRM_FALLBACK),
  });
  const clientTable = await insertTable({
    organizationId: ids.orgA,
    scope: "client",
    clientId: ids.contactA,
    currency: "EUR",
  });
  await insertLine({
    workspaceId: null,
    rateTableId: clientTable,
    userId: ids.userA1,
    hourlyRate: cents(CLIENT_PERSON),
  });
  await insertLine({
    workspaceId: null,
    rateTableId: clientTable,
    activityCodeId: firmCodeId,
    hourlyRate: cents(CLIENT_FIRM_ACTIVITY),
  });
  const otherFirmTable = await insertTable({
    organizationId: ids.orgB,
    scope: "organization",
    currency: "USD",
  });
  await insertLine({
    workspaceId: null,
    rateTableId: otherFirmTable,
    hourlyRate: cents(OTHER_FIRM_FALLBACK),
  });
});

afterAll(async () => {
  await releaseTestDb();
});

const resolve = async (
  lookups: {
    workspaceId: SafeId<"workspace">;
    userId: SafeId<"user">;
    activityCode?: string;
  }[],
) => {
  const withDate = lookups.map((lookup) => ({ ...lookup, dateWorked: DATE }));
  const result = await scopedSafeDb()(
    async (tx) =>
      await resolveWorkspaceRatesInTransaction({ tx, lookups: withDate }),
  );
  if (result.isErr()) {
    throw result.error;
  }
  return withDate.map(
    (lookup) => result.value.get(workspaceRateLookupKey(lookup)) ?? null,
  );
};

test("the client card prices what it covers and the firm card fills the rest", async () => {
  expect(
    await resolve([
      { workspaceId: ids.wsA1, userId: ids.userA1 },
      { workspaceId: ids.wsA1, userId: ids.userA2 },
      {
        workspaceId: ids.wsA1,
        userId: ids.userA2,
        activityCode: FIRM_ACTIVITY_CODE,
      },
      { workspaceId: ids.wsA2, userId: ids.userA1 },
    ]),
  ).toEqual([
    { hourlyRate: CLIENT_PERSON, currency: "EUR", source: "client" },
    { hourlyRate: FIRM_FALLBACK, currency: "CZK", source: "organization" },
    { hourlyRate: CLIENT_FIRM_ACTIVITY, currency: "EUR", source: "client" },
    // wsA2's client has no card, and another organization's never applies.
    { hourlyRate: FIRM_FALLBACK, currency: "CZK", source: "organization" },
  ]);
});

test("a matter's own default table overrides the client and firm cards", async () => {
  const matterTable = await insertTable({
    organizationId: ids.orgA,
    scope: "matter",
    workspaceId: ids.wsA2,
    currency: "CZK",
  });
  await insertLine({
    workspaceId: ids.wsA2,
    rateTableId: matterTable,
    hourlyRate: cents(MATTER_FALLBACK),
  });
  expect(
    await resolve([
      { workspaceId: ids.wsA2, userId: ids.userA1 },
      { workspaceId: ids.wsA1, userId: ids.userA1 },
    ]),
  ).toEqual([
    { hourlyRate: MATTER_FALLBACK, currency: "CZK", source: "matter" },
    { hourlyRate: CLIENT_PERSON, currency: "EUR", source: "client" },
  ]);
});

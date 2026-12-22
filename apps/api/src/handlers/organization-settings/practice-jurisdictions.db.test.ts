import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";

import { organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  BUILT_IN_STYLE_USAGE_ITEM_ID,
  libraryUsageItems,
  organizationSettings,
} from "@/api/db/schema";
import type { PracticeJurisdiction } from "@/api/db/schema";
import { changePracticeJurisdictions } from "@/api/handlers/organization-settings/practice-jurisdictions";
import {
  AUDIT_ACTION,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { modelViewOf } from "@/api/tests/helpers/mcp-model-view";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;

const organizationId = toSafeId<"organization">(`org_${Bun.randomUUIDv7()}`);
const userId = toSafeId<"user">(`user_${Bun.randomUUIDv7()}`);

const recordAuditEvent = createBackgroundAuditRecorder({
  organizationId,
  userId,
  workspaceId: null,
  execution: {
    performer: { type: "user", id: userId },
    trigger: { type: "system", source: "practice_jurisdictions_test" },
  },
});

type RunChangeOptions = {
  add?: string[];
  remove?: string[];
  primary?: string;
};

const runChange = async ({
  add = [],
  remove = [],
  primary,
}: RunChangeOptions) =>
  await testDb.transaction(async (tx) => {
    await tx.execute(sql.raw("RESET ROLE"));
    return await changePracticeJurisdictions({
      organizationId,
      add,
      remove,
      primary,
      recordAuditEvent,
      tx: testTransaction(tx),
    });
  });

const stored = async () => {
  const rows = await testDb
    .select({
      practiceJurisdictions: organizationSettings.practiceJurisdictions,
    })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, organizationId));
  return rows.at(0)?.practiceJurisdictions;
};

const auditedChanges = async () =>
  (
    await testDb
      .select({ changes: auditLogs.changes })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.action, AUDIT_ACTION.UPDATE),
        ),
      )
      .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id))
  ).map(({ changes }) => changes);

/** The first country is the primary one. */
const listed = (
  ...codes: PracticeJurisdiction["countryCode"][]
): PracticeJurisdiction[] =>
  codes.map((countryCode, index) => ({ countryCode, isPrimary: index === 0 }));

const seed = async (practiceJurisdictions: PracticeJurisdiction[]) => {
  await testDb.insert(organizationSettings).values({
    id: createSafeId<"organizationSettings">(),
    organizationId,
    practiceJurisdictions,
  });
};

beforeAll(async () => {
  testDb = await getTestDb();
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Jurisdictions firm",
    slug: organizationId,
    createdAt: new Date("2026-01-02T03:04:05.000Z"),
  });
  await testDb
    .insert(user)
    .values({ id: userId, name: "Editor", email: `${userId}@example.com` });
});

beforeEach(async () => {
  await testDb
    .delete(organizationSettings)
    .where(eq(organizationSettings.organizationId, organizationId));
});

afterAll(async () => {
  await testDb.transaction(async (tx) => {
    await tx.execute(sql.raw("RESET ROLE"));
    await deleteOrganizationsForTest(tx, [organizationId]);
    await tx.delete(user).where(eq(user.id, userId));
  });
  await releaseTestDb();
});

test("a new organization's first change is stored and audited, and repeating it adds nothing", async () => {
  const before = await auditedChanges();
  const expected: PracticeJurisdiction[] = [
    { countryCode: "CZ", isPrimary: false },
    { countryCode: "SK", isPrimary: true },
  ];
  const change = { add: ["cz", "SK", "CZ"], primary: "sk" };
  expect(await runChange(change)).toEqual({
    type: "saved",
    practiceJurisdictions: expected,
  });
  await runChange(change);
  expect(await stored()).toEqual(expected);
  expect((await auditedChanges()).slice(before.length)).toEqual([
    { practiceJurisdictions: { old: [], new: expected } },
  ]);
});

test("two administrators who started from one list both keep their country", async () => {
  await seed(listed("CZ"));
  await runChange({ add: ["SK"] });
  await runChange({ add: ["DE"] });
  expect(await stored()).toEqual(listed("CZ", "SK", "DE"));
});

test("removing the primary country passes it on, and removing a missing one succeeds", async () => {
  await seed(listed("CZ", "SK", "DE"));
  await runChange({ remove: ["CZ", "PL"] });
  expect(await stored()).toEqual(listed("SK", "DE"));
  await runChange({ remove: ["CZ"] });
  expect(await stored()).toEqual(listed("SK", "DE"));
});

test("a change past the limit is refused whole, and a full list still changes", async () => {
  const kept: PracticeJurisdiction["countryCode"][] = [
    "CZ",
    "SK",
    "DE",
    "AT",
    "PL",
    "HU",
    "FR",
    "ES",
    "IT",
    "PT",
    "NL",
  ];
  const full = listed(...kept, "BE");
  expect(full).toHaveLength(LIMITS.practiceJurisdictionsPerOrganization);
  await seed(full);
  expect(await runChange({ add: ["SE"] })).toEqual({
    type: "full",
    total: full.length,
  });
  expect(await stored()).toEqual(full);
  await runChange({ add: ["SE"], remove: ["BE"] });
  expect(await stored()).toEqual(listed(...kept, "SE"));
});

test("an unknown country is refused whole, as an addition and as the primary one", async () => {
  const before = listed("CZ", "SK");
  await seed(before);
  const audited = await auditedChanges();
  expect(await runChange({ primary: "UK" })).toEqual({
    type: "unknown",
    countryCodes: ["UK"],
  });
  expect(await runChange({ add: ["DE", "zz"], remove: ["CZ"] })).toEqual({
    type: "unknown",
    countryCodes: ["zz"],
  });
  expect(await stored()).toEqual(before);
  expect(await auditedChanges()).toEqual(audited);
});

type ListedCountry = {
  country_code: PracticeJurisdiction["countryCode"];
  is_primary: boolean;
};

const toolDb: AuthorizedMcpRequestContext["scopedDb"] = async (run) =>
  await testDb.transaction(async (tx) => {
    await tx.execute(sql.raw("RESET ROLE"));
    return await run(testTransaction(tx));
  });

/** Sets the whole list through the tool, against the real database. */
const setList = async (jurisdictions: ListedCountry[]) =>
  await handleMcpToolCall({
    args: { jurisdictions },
    context: authorizedMcpContextForTest({
      accessibleWorkspaceIds: [],
      accessibleWorkspaceIdSet: new Set<string>(),
      accessibleWorkspaceStatusById: new Map(),
      accessibleWorkspaces: [],
      grantedScopes: [],
      memberRole: "owner",
      organizationId,
      recordAuditEvent,
      safeDb: toSafeDbMock(toolDb),
      scopedDb: toolDb,
      userId,
      userEmail: `${userId}@example.com`,
    }),
    toolName: "set_practice_jurisdictions",
  });

test("the tool replaces the whole list and audits the one it replaced", async () => {
  const replaced = listed("US", "DE");
  const expected = listed("CZ", "SK");
  await seed(replaced);
  const before = await auditedChanges();
  const result = await setList([
    { country_code: "CZ", is_primary: true },
    { country_code: "SK", is_primary: false },
  ]);
  expect(result.isError).toBeUndefined();
  expect(modelViewOf(result)).toMatchObject({
    practiceJurisdictions: expected,
  });
  expect(await stored()).toEqual(expected);
  expect((await auditedChanges()).slice(before.length)).toEqual([
    { practiceJurisdictions: { old: replaced, new: expected } },
  ]);
});

test("the tool keeps each country once and makes the first one primary", async () => {
  const before = await auditedChanges();
  await setList([
    { country_code: "SK", is_primary: false },
    { country_code: "CZ", is_primary: false },
    { country_code: "SK", is_primary: false },
  ]);
  const expected = listed("SK", "CZ");
  expect(await stored()).toEqual(expected);
  expect((await auditedChanges()).slice(before.length)).toEqual([
    { practiceJurisdictions: { old: [], new: expected } },
  ]);
});

test("a change marks the organization's usage counts due, and a repeated one does not", async () => {
  const organizationItems = eq(
    libraryUsageItems.organizationId,
    organizationId,
  );
  const dueAt = async () =>
    (
      await testDb
        .select({ refreshDueAt: libraryUsageItems.refreshDueAt })
        .from(libraryUsageItems)
        .where(organizationItems)
    ).map(({ refreshDueAt }) => refreshDueAt);
  const settle = async () =>
    await testDb
      .update(libraryUsageItems)
      .set({ refreshDueAt: null })
      .where(organizationItems);
  await testDb.insert(libraryUsageItems).values({
    organizationId,
    itemKind: "style_set",
    itemId: BUILT_IN_STYLE_USAGE_ITEM_ID,
  });
  expect(await dueAt()).toEqual([null]);

  await runChange({ add: ["CZ"] });
  expect(await dueAt()).toEqual([expect.any(Date)]);

  await settle();
  await runChange({ add: ["CZ"] });
  expect(await dueAt()).toEqual([null]);

  await setList([{ country_code: "SK", is_primary: true }]);
  expect(await dueAt()).toEqual([expect.any(Date)]);
});

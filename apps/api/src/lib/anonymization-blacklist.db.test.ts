import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { normalizeUnicode } from "@stll/text-normalize";

import { organization, user } from "@/api/db/auth-schema";
import { toSafeDbError } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  anonymizationAllowlistEntries,
  anonymizationBlacklistEntries,
  auditLogs,
  workspaces,
} from "@/api/db/schema";
import createException from "@/api/handlers/workspaces/anonymization-allowlist/create";
import deleteException from "@/api/handlers/workspaces/anonymization-allowlist/delete";
import createMatterTerms from "@/api/handlers/workspaces/anonymization-terms/create";
import deleteMatterTerm from "@/api/handlers/workspaces/anonymization-terms/delete";
import {
  anonymizationTermWriteError,
  changeOrganizationAnonymizationBlacklist,
  normalizeAnonymizationBlacklistEntry,
} from "@/api/lib/anonymization-blacklist";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * Three tenancy tiers share this table: an organization's firm-wide terms,
 * another organization's, and matter-scoped terms the settings page owns
 * neither way. The fixture seeds all three and asserts only the first moves.
 *
 * The row a term already on the list keeps is the other property under test.
 * It carries `createdBy` and `createdAt` — who first asked for a name to be
 * masked, and when — so a change that re-created the row instead of updating
 * it would quietly rewrite that history while looking correct from outside.
 *
 * What this cannot reach: the `isNull(workspace_id)` on the delete and the
 * `setWhere` on the upsert are defence in depth, not the acting guard. The
 * ids both statements address come from
 * `loadOrganizationAnonymizationTermsForWrite`, which is already scoped to
 * this organization's org-wide rows, so no fixture driving this function can
 * put a foreign id in front of them. Removing either guard leaves these tests
 * green; the scope they duplicate is pinned in
 * `anonymization-write-cap.db.test.ts`.
 */

setDefaultTimeout(120_000);

let testDb: TestDatabase;

const organizationId = toSafeId<"organization">(`org_${Bun.randomUUIDv7()}`);
const otherOrganizationId = toSafeId<"organization">(
  `org_${Bun.randomUUIDv7()}`,
);
const userId = toSafeId<"user">(`user_${Bun.randomUUIDv7()}`);
const originalAuthorId = toSafeId<"user">(`user_${Bun.randomUUIDv7()}`);
const workspaceId = toSafeId<"workspace">(Bun.randomUUIDv7());

const keptId = createSafeId<"anonymizationBlacklistEntry">();
const droppedId = createSafeId<"anonymizationBlacklistEntry">();
const otherOrgId = createSafeId<"anonymizationBlacklistEntry">();
const matterScopedId = createSafeId<"anonymizationBlacklistEntry">();

const CREATED_AT = new Date("2026-01-02T03:04:05.000Z");

type TermInput = Parameters<typeof normalizeAnonymizationBlacklistEntry>[0];

type RunChangeOptions = {
  add: TermInput[];
  remove: string[];
  by?: SafeId<"user">;
};

/** What the audit log says about this organization's list, oldest first. */
const auditedEvents = async () =>
  await testDb
    .select({ changes: auditLogs.changes, metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(eq(auditLogs.organizationId, organizationId))
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));

const runChange = async ({ add, remove, by = userId }: RunChangeOptions) =>
  await testDb.transaction(async (tx) => {
    await tx.execute(sql.raw("RESET ROLE"));
    return await changeOrganizationAnonymizationBlacklist({
      add: add.map((term) => normalizeAnonymizationBlacklistEntry(term)),
      organizationId,
      recordAuditEvent: createBackgroundAuditRecorder({
        organizationId,
        userId: by,
        workspaceId: null,
        execution: {
          performer: { type: "user", id: by },
          trigger: { type: "system", source: "anonymization_blacklist_test" },
        },
      }),
      remove,
      tx: testTransaction(tx),
      userId: by,
    });
  });

const orgWideRows = async (owner: SafeId<"organization">) =>
  await testDb
    .select({
      id: anonymizationBlacklistEntries.id,
      canonical: anonymizationBlacklistEntries.canonical,
      label: anonymizationBlacklistEntries.label,
      createdBy: anonymizationBlacklistEntries.createdBy,
      createdAt: anonymizationBlacklistEntries.createdAt,
      updatedBy: anonymizationBlacklistEntries.updatedBy,
    })
    .from(anonymizationBlacklistEntries)
    .where(
      and(
        eq(anonymizationBlacklistEntries.organizationId, owner),
        isNull(anonymizationBlacklistEntries.workspaceId),
      ),
    );

beforeAll(async () => {
  testDb = await getTestDb();

  await testDb.transaction(async (tx) => {
    await tx.execute(sql.raw("RESET ROLE"));
    await tx.insert(organization).values([
      {
        id: organizationId,
        name: "Masking firm",
        slug: organizationId,
        createdAt: new Date(),
      },
      {
        id: otherOrganizationId,
        name: "Other firm",
        slug: otherOrganizationId,
        createdAt: new Date(),
      },
    ]);
    await tx.insert(user).values([
      { id: userId, name: "Editor", email: `${userId}@example.com` },
      {
        id: originalAuthorId,
        name: "First author",
        email: `${originalAuthorId}@test.local`,
      },
    ]);
    await tx.insert(workspaces).values({
      id: workspaceId,
      organizationId,
      name: "Matter",
      reference: Bun.randomUUIDv7().slice(0, 8),
    });
    await tx.insert(anonymizationBlacklistEntries).values([
      {
        // Another firm's firm-wide term.
        id: otherOrgId,
        organizationId: otherOrganizationId,
        label: "organization",
        canonical: "Project Juniper",
        variants: [],
        createdBy: originalAuthorId,
        updatedBy: originalAuthorId,
      },
      {
        // This firm's matter-scoped term, which the settings page owns
        // neither way.
        id: matterScopedId,
        organizationId,
        workspaceId,
        label: "person",
        canonical: "Matter Only",
        variants: [],
        createdBy: originalAuthorId,
        updatedBy: originalAuthorId,
      },
    ]);
  });
});

/** Every test starts from the same list, whichever ran before it. */
beforeEach(async () => {
  await testDb.transaction(async (tx) => {
    await tx.execute(sql.raw("RESET ROLE"));
    await tx
      .delete(anonymizationBlacklistEntries)
      .where(
        and(
          eq(anonymizationBlacklistEntries.organizationId, organizationId),
          isNull(anonymizationBlacklistEntries.workspaceId),
        ),
      );
    await tx.insert(anonymizationBlacklistEntries).values([
      {
        // Never only removed, so its row has to survive every change.
        id: keptId,
        organizationId,
        label: "organization",
        canonical: "Project Juniper",
        variants: ["Juniper"],
        createdBy: originalAuthorId,
        updatedBy: originalAuthorId,
        createdAt: CREATED_AT,
      },
      {
        // Named for removal, so the change drops it.
        id: droppedId,
        organizationId,
        label: "organization",
        canonical: "Stale Term",
        variants: [],
        createdBy: originalAuthorId,
        updatedBy: originalAuthorId,
      },
    ]);
  });
});

afterAll(async () => {
  await testDb.transaction(async (tx) => {
    await tx.execute(sql.raw("RESET ROLE"));
    await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await deleteOrganizationsForTest(tx, [otherOrganizationId]);
    await deleteOrganizationsForTest(tx, [organizationId]);
    await tx.delete(user).where(eq(user.id, userId));
    await tx.delete(user).where(eq(user.id, originalAuthorId));
  });
  await releaseTestDb();
});

test("a listed term is skipped, a new one is added and an unnamed one stays", async () => {
  const before = await auditedEvents();
  expect(
    await runChange({
      // The first differs from the listed term only in case.
      add: [
        { canonical: "PROJECT JUNIPER", label: "misc" },
        { canonical: "Fresh Term", label: "organization" },
      ],
      remove: ["  stale TERM "],
    }),
  ).toEqual({ type: "changed", added: 1, removed: 1, total: 2 });

  const rows = await orgWideRows(organizationId);
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.id === keptId)).toMatchObject({
    canonical: "Project Juniper",
    label: "organization",
    updatedBy: originalAuthorId,
  });
  expect(rows.find((row) => row.canonical === "Fresh Term")?.createdBy).toBe(
    userId,
  );

  // The log counts the terms that moved and never names one.
  const events = (await auditedEvents()).slice(before.length);
  expect(events).toEqual([
    {
      changes: null,
      metadata: expect.objectContaining({
        field: "anonymizationBlacklist",
        addedCount: 1,
        deletedCount: 1,
        entryCount: 2,
      }),
    },
  ]);
  const logged = JSON.stringify(events).toLowerCase();
  for (const term of ["Project Juniper", "Fresh Term", "Stale Term"]) {
    expect(logged).not.toContain(term.toLowerCase());
  }
});

test("repeating a change stores nothing twice and removes nothing more", async () => {
  const change = {
    add: [{ canonical: "Fresh Term", label: "organization" }],
    remove: ["Stale Term"],
  } satisfies RunChangeOptions;
  await runChange(change);
  const before = await orgWideRows(organizationId);
  const audited = await auditedEvents();
  expect(await runChange(change)).toEqual({
    type: "changed",
    added: 0,
    removed: 0,
    total: 2,
  });
  expect(await orgWideRows(organizationId)).toEqual(before);
  // Nothing changed, so nothing is recorded.
  expect(await auditedEvents()).toEqual(audited);
});

test("a term named on both sides is rewritten and keeps its history", async () => {
  expect(
    await runChange({
      add: [{ canonical: "PROJECT JUNIPER", label: "misc" }],
      remove: ["Project Juniper"],
    }),
  ).toEqual({ type: "changed", added: 1, removed: 1, total: 2 });
  expect(
    (await orgWideRows(organizationId)).find((row) => row.id === keptId),
  ).toEqual({
    id: keptId,
    canonical: "PROJECT JUNIPER",
    label: "misc",
    createdBy: originalAuthorId,
    createdAt: CREATED_AT,
    updatedBy: userId,
  });
});

test("two administrators who started from one list both keep their term", async () => {
  await runChange({
    add: [{ canonical: "First Admin Term", label: "organization" }],
    remove: [],
  });
  await runChange({
    add: [{ canonical: "Second Admin Term", label: "organization" }],
    remove: [],
    by: originalAuthorId,
  });
  expect(
    (await orgWideRows(organizationId)).map((row) => row.canonical).toSorted(),
  ).toEqual([
    "First Admin Term",
    "Project Juniper",
    "Second Admin Term",
    "Stale Term",
  ]);
});

test("a decomposed spelling is the same term and is stored composed", async () => {
  const composed = "Dvo\u0159\u00E1k";
  const decomposed = normalizeUnicode(composed, "NFD");
  expect(decomposed).not.toBe(composed);
  const spellings = async () =>
    (await orgWideRows(organizationId))
      .map(({ canonical }) => canonical)
      .filter((canonical) => normalizeUnicode(canonical, "NFC") === composed);

  await runChange({
    add: [{ canonical: decomposed, label: "organization" }],
    remove: [],
  });
  expect(await spellings()).toEqual([composed]);
  expect(
    await runChange({
      add: [{ canonical: composed, label: "organization" }],
      remove: [],
    }),
  ).toMatchObject({ type: "changed", added: 0 });
  expect(await spellings()).toEqual([composed]);
  expect(await runChange({ add: [], remove: [decomposed] })).toMatchObject({
    type: "changed",
    removed: 1,
  });
  expect(await spellings()).toEqual([]);
});

test("a spelling only the database matches is refused, and nothing is stored", async () => {
  // Lower case here ends in a final sigma; in the database it does not.
  const listed = "\u039F\u0394\u039F\u03A3";
  const added = "\u03BF\u03B4\u03BF\u03C3";
  await runChange({
    add: [{ canonical: listed, label: "organization" }],
    remove: [],
  });
  const before = await orgWideRows(organizationId);

  const refused = await Result.tryPromise({
    try: async () =>
      await runChange({
        add: [
          { canonical: "Beside it", label: "organization" },
          { canonical: added, label: "organization" },
        ],
        remove: [],
      }),
    catch: (error) => anonymizationTermWriteError(toSafeDbError(error)),
  });
  expect(refused).toMatchObject({
    error: { status: 409, code: "anonymization_term_conflict" },
  });
  expect(await orgWideRows(organizationId)).toEqual(before);
  await runChange({ add: [], remove: [listed] });
});

test("a change past the limit is refused whole, and a full list still takes removals", async () => {
  const limit = LIMITS.anonymizationBlacklistEntriesPerOrganization;
  const before = await orgWideRows(organizationId);
  const filler = Array.from({ length: limit }, (_, index): TermInput => ({
    canonical: `Filler ${index}`,
    label: "organization",
  }));
  expect(await runChange({ add: filler, remove: ["Stale Term"] })).toEqual({
    type: "full",
    adding: limit,
    total: before.length - 1,
  });
  expect(await orgWideRows(organizationId)).toEqual(before);

  const fitting = filler.slice(before.length);
  expect(await runChange({ add: fitting, remove: [] })).toMatchObject({
    type: "changed",
    total: limit,
  });
  expect(
    await runChange({
      add: [{ canonical: "One More", label: "organization" }],
      remove: [],
    }),
  ).toEqual({ type: "full", adding: 1, total: limit });
  expect(
    await runChange({
      add: [],
      remove: fitting.map(({ canonical }) => canonical),
    }),
  ).toEqual({
    type: "changed",
    added: 0,
    removed: fitting.length,
    total: before.length,
  });
});

test("another organization's terms and this one's matter terms are untouched", async () => {
  const otherRows = await orgWideRows(otherOrganizationId);
  expect(otherRows).toEqual([
    expect.objectContaining({
      id: otherOrgId,
      canonical: "Project Juniper",
      label: "organization",
      updatedBy: originalAuthorId,
    }),
  ]);

  const matterRows = await testDb
    .select({
      id: anonymizationBlacklistEntries.id,
      label: anonymizationBlacklistEntries.label,
      updatedBy: anonymizationBlacklistEntries.updatedBy,
    })
    .from(anonymizationBlacklistEntries)
    .where(eq(anonymizationBlacklistEntries.workspaceId, workspaceId));
  expect(matterRows).toEqual([
    { id: matterScopedId, label: "person", updatedBy: originalAuthorId },
  ]);
});

test("removing every term clears this organization's firm-wide terms only", async () => {
  const listed = await orgWideRows(organizationId);
  // Another firm's and a matter's term are named too, and stay.
  expect(
    await runChange({
      add: [],
      remove: [...listed.map((row) => row.canonical), "Matter Only"],
    }),
  ).toEqual({
    type: "changed",
    added: 0,
    removed: listed.length,
    total: 0,
  });
  expect(await orgWideRows(organizationId)).toEqual([]);
  expect(await orgWideRows(otherOrganizationId)).toHaveLength(1);

  const matterRows = await testDb
    .select({ id: anonymizationBlacklistEntries.id })
    .from(anonymizationBlacklistEntries)
    .where(eq(anonymizationBlacklistEntries.workspaceId, workspaceId));
  expect(matterRows).toEqual([{ id: matterScopedId }]);
});

test("matter terms and exceptions are logged as counts, never by name", async () => {
  const canonical = "Matter Secret";
  const label = "Confidential Witness";
  const safeDb: SafeDb = async (run) =>
    await Result.tryPromise({
      try: async () =>
        await testDb.transaction(async (tx) => {
          await tx.execute(sql.raw("RESET ROLE"));
          return await run(testTransaction(tx));
        }),
      catch: toSafeDbError,
    });
  const context = {
    safeDb,
    scopedDb: NO_DB,
    workspaceId,
    session: { activeOrganizationId: organizationId },
    memberRole: sessionMemberRole("owner"),
    user: { id: userId },
    audit: createBackgroundAuditRecorder({
      organizationId,
      userId,
      workspaceId,
      execution: {
        performer: { type: "user", id: userId },
        trigger: { type: "system", source: "anonymization_blacklist_test" },
      },
    }),
  };
  const before = await auditedEvents();
  expect(
    await createMatterTerms.handler(
      createTestHandlerContext<Parameters<typeof createMatterTerms.handler>[0]>(
        {
          ...context,
          body: { entries: [{ canonical, label, variants: ["Alias Secret"] }] },
        },
      ),
    ),
  ).toEqual({ inserted: 1 });
  const [created] = await testDb
    .select({ id: anonymizationBlacklistEntries.id })
    .from(anonymizationBlacklistEntries)
    .where(
      and(
        eq(anonymizationBlacklistEntries.workspaceId, workspaceId),
        eq(anonymizationBlacklistEntries.canonical, canonical),
      ),
    );
  const termId = created?.id ?? panic("The matter term was not stored");
  expect(
    await deleteMatterTerm.handler(
      createTestHandlerContext<Parameters<typeof deleteMatterTerm.handler>[0]>({
        ...context,
        params: { workspaceId, entryId: termId },
      }),
    ),
  ).toEqual({ success: true });

  const exception = "Exempt Secret";
  expect(
    await createException.handler(
      createTestHandlerContext<Parameters<typeof createException.handler>[0]>({
        ...context,
        body: { canonical: exception, label, scope: "workspace" },
      }),
    ),
  ).toEqual({ inserted: 1 });
  const [exempted] = await testDb
    .select({ id: anonymizationAllowlistEntries.id })
    .from(anonymizationAllowlistEntries)
    .where(eq(anonymizationAllowlistEntries.workspaceId, workspaceId));
  const exceptionId =
    exempted?.id ?? panic("The matter exception was not stored");
  expect(
    await deleteException.handler(
      createTestHandlerContext<Parameters<typeof deleteException.handler>[0]>({
        ...context,
        params: { workspaceId, entryId: exceptionId },
      }),
    ),
  ).toEqual({ success: true });

  const events = (await auditedEvents()).slice(before.length);
  const counted = (
    field: string,
    { addedCount, deletedCount }: { addedCount: number; deletedCount: number },
  ) => ({
    changes: null,
    metadata: expect.objectContaining({
      field,
      addedCount,
      deletedCount,
    }),
  });
  const added = { addedCount: 1, deletedCount: 0 };
  const deleted = { addedCount: 0, deletedCount: 1 };
  expect(events).toEqual([
    counted("anonymizationTerms", added),
    counted("anonymizationTerms", deleted),
    counted("anonymizationAllowlist", added),
    counted("anonymizationAllowlist", deleted),
  ]);
  const logged = JSON.stringify(events);
  for (const hidden of [
    canonical,
    label,
    "Alias Secret",
    termId,
    exception,
    exceptionId,
  ]) {
    expect(logged).not.toContain(hidden);
  }
});

import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { AUDIT_PERFORMER_FILTER } from "@stll/api-contract/audit-log";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs, entities, workspaces } from "@/api/db/schema";
import { createMembershipSafeDb, createSafeDb } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import { logger } from "@/api/lib/observability/logger";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { withQueryLogger } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import type { ReadAuditLogsQuery } from "./query";
import { queryAuditLogPage } from "./query";

setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;

const seededWorkspaceIds: SafeId<"workspace">[] = [];
const seededEntityIds: SafeId<"entity">[] = [];

const seededAuditLogIds: SafeId<"auditLog">[] = [];

let rowInWorkspaceA1: SafeId<"auditLog">;
let rowInWorkspaceA2: SafeId<"auditLog">;
let rowOrganizationLevel: SafeId<"auditLog">;
let rowInOrganizationB: SafeId<"auditLog">;
let rowWithForeignActor: SafeId<"auditLog">;

const noopAuditRecorder: AuditRecorder = async () => undefined;

/** Records `event` in a real transaction on the fixture database, as writers do. */
const record = async (recorder: AuditRecorder, event: AuditEvent) =>
  await transactionScopedDb(testDb)(async (tx) => await recorder(tx, event));

type SeedAuditEntryOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace"> | null;
  userId: SafeId<"user">;
};

/** Write one entry through the canonical recorder and return its id. */
const seedAuditEntry = async ({
  organizationId,
  workspaceId,
  userId,
}: SeedAuditEntryOptions): Promise<SafeId<"auditLog">> => {
  const resourceId = Bun.randomUUIDv7();
  const recorder = createBackgroundAuditRecorder({
    organizationId,
    workspaceId,
    userId,
    execution: {
      performer: { type: "user", id: userId },
      trigger: { type: "direct" },
    },
  });
  await record(recorder, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
    resourceId,
  });

  const written = await testDb
    .select({ id: auditLogs.id })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, resourceId));
  const id = written.at(0)?.id;
  if (id === undefined) {
    panic("audit fixture wrote no row");
  }
  seededAuditLogIds.push(id);
  return id;
};

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  // A compliance reader of organization A who is a member of both matters:
  // the workspace pin cannot be what hides workspace A2's entries.
  safeDb = asTestRaw<SafeDb>(
    createSafeDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );

  rowInWorkspaceA1 = await seedAuditEntry({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
  });
  rowInWorkspaceA2 = await seedAuditEntry({
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    userId: ids.userA1,
  });
  rowOrganizationLevel = await seedAuditEntry({
    organizationId: ids.orgA,
    workspaceId: null,
    userId: ids.userA1,
  });
  rowInOrganizationB = await seedAuditEntry({
    organizationId: ids.orgB,
    workspaceId: ids.wsB1,
    userId: ids.userB1,
  });
  // An entry of organization A whose actor cannot be resolved inside it (left
  // the organization, or a corrupted writer). The actor label must degrade to
  // the raw id rather than reach outside the organization for a name.
  rowWithForeignActor = await seedAuditEntry({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userB1,
  });
});

afterAll(async () => {
  await testDb
    .delete(auditLogs)
    .where(inArray(auditLogs.id, seededAuditLogIds));
  if (seededEntityIds.length > 0) {
    await testDb.delete(entities).where(inArray(entities.id, seededEntityIds));
  }
  if (seededWorkspaceIds.length > 0) {
    await testDb
      .delete(workspaces)
      .where(inArray(workspaces.id, seededWorkspaceIds));
  }
  await releaseRlsFixture();
});

const queryPage = async (
  query: ReadAuditLogsQuery,
  { reader = safeDb, recordAuditEvent = noopAuditRecorder } = {},
) =>
  await Result.gen(() =>
    queryAuditLogPage({
      safeDb: reader,
      organizationId: ids.orgA,
      userId: ids.userA1,
      featureAccessSnapshot: undefined,
      recordAuditEvent,
      query: { limit: 50, ...query },
    }),
  );

const readPage = async (query: ReadAuditLogsQuery, reader = safeDb) => {
  const result = await queryPage(query, { reader });
  if (Result.isError(result)) {
    throw result.error;
  }
  return result.value;
};

/**
 * Only the entries every test starts from: the fixture database is shared,
 * and other tests here leave entries of their own.
 */
const seededIdsOf = (items: readonly { id: SafeId<"auditLog"> }[]) => {
  const seeded = new Set([
    rowInWorkspaceA1,
    rowInWorkspaceA2,
    rowOrganizationLevel,
    rowInOrganizationB,
    rowWithForeignActor,
  ]);
  return items.map((item) => item.id).filter((id) => seeded.has(id));
};

describe("audit log compliance filter", () => {
  test("pages respect the reader's matter scope", async () => {
    const reader = asTestRaw<SafeDb>(
      createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    );
    const page = await readPage({}, reader);
    expect(seededIdsOf(page.items).toSorted()).toEqual(
      [rowInWorkspaceA1, rowOrganizationLevel, rowWithForeignActor].toSorted(),
    );
  });

  test("organization readers follow matter availability", async () => {
    const reader = asTestRaw<SafeDb>(
      createMembershipSafeDb(testDb, {
        organizationId: ids.orgA,
        serverValidatedWorkspaceIds: [],
        userId: ids.userAdmin,
      }),
    );
    const personalMatterId = toSafeId<"workspace">(Bun.randomUUIDv7());
    await testDb.insert(workspaces).values({
      id: personalMatterId,
      organizationId: ids.orgA,
      name: "Matter C",
      reference: personalMatterId,
      status: "active",
    });
    seededWorkspaceIds.push(personalMatterId);
    const closedEntryId = await seedAuditEntry({
      organizationId: ids.orgA,
      workspaceId: personalMatterId,
      userId: ids.userA1,
    });
    const page = await readPage({}, reader);
    expect(page.items.map(({ id }) => id)).not.toContain(closedEntryId);
    expect(seededIdsOf(page.items).toSorted()).toEqual(
      [
        rowInWorkspaceA1,
        rowInWorkspaceA2,
        rowOrganizationLevel,
        rowWithForeignActor,
      ].toSorted(),
    );
    await testDb
      .delete(auditLogs)
      .where(eq(auditLogs.workspaceId, personalMatterId));
    await testDb.delete(workspaces).where(eq(workspaces.id, personalMatterId));
  });

  test("stored thread changes use the standard audit detail projection", async () => {
    const entryId = await seedAuditEntry({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
    });
    await testDb
      .update(auditLogs)
      .set({
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
        changes: {
          title: { old: "Chat A", new: "Chat B" },
          chatModel: { old: "model-a", new: "model-b" },
          created: {
            old: null,
            new: { title: "Chat A", chatModel: "model-a" },
          },
        },
      })
      .where(eq(auditLogs.id, entryId));
    const page = await readPage({ workspaceId: ids.wsA1 });
    expect(page.items.find((item) => item.id === entryId)?.changes).toEqual({
      chatModel: { old: "model-a", new: "model-b" },
      created: { old: null, new: { chatModel: "model-a" } },
    });
    await testDb.delete(auditLogs).where(eq(auditLogs.id, entryId));
  });

  test("a workspaceId filter narrows the page instead of widening it", async () => {
    const page = await readPage({ workspaceId: ids.wsA2 });

    expect(seededIdsOf(page.items)).toEqual([rowInWorkspaceA2]);
  });

  test("an unfiltered page spans the organization, workspace entries and organization-level entries alike", async () => {
    const page = await readPage({});

    expect(seededIdsOf(page.items).toSorted()).toEqual(
      [
        rowInWorkspaceA1,
        rowInWorkspaceA2,
        rowOrganizationLevel,
        rowWithForeignActor,
      ].toSorted(),
    );
    expect(seededIdsOf(page.items)).not.toContain(rowInOrganizationB);
  });

  test("another organization's workspace id grants nothing", async () => {
    const page = await readPage({ workspaceId: ids.wsB1 });

    expect(seededIdsOf(page.items)).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  test("a member is shown by name, and an actor outside the organization by the raw id, never by name or email", async () => {
    const page = await readPage({ workspaceId: ids.wsA1 });

    expect(page.items.find((item) => item.id === rowInWorkspaceA1)?.actor).toBe(
      "User A1",
    );
    const foreignActorItem = page.items.find(
      (item) => item.id === rowWithForeignActor,
    );
    expect(foreignActorItem?.actor).toBe(ids.userB1);
    for (const item of page.items) {
      expect(item.actor).not.toContain("User B1");
      expect(item.actor).not.toContain(`${ids.userB1}@test.local`);
    }
  });

  test("the performer filter separates people from background services, and services read by name", async () => {
    const actor = TENANT_SYSTEM_ACTOR.sanctionsMonitoringBackfill;
    const resourceId = Bun.randomUUIDv7();
    const serviceRecorder = createBackgroundAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: null,
      userId: actor,
      execution: {
        performer: {
          type: "service",
          id: actor,
          name: "Sanctions monitoring backfill",
        },
        trigger: { type: "system", source: actor },
      },
    });
    await record(serviceRecorder, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CONTACT_DIRECTORY,
      resourceId,
      changes: { status: { old: "completed", new: "pending" } },
    });
    const [serviceRow] = await testDb
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, resourceId));
    const serviceRowId =
      serviceRow?.id ?? panic("service fixture wrote no row");

    try {
      const ofInterest = (items: readonly { id: SafeId<"auditLog"> }[]) =>
        items
          .map((item) => item.id)
          .filter((id) => id === serviceRowId || id === rowOrganizationLevel);

      const people = await readPage({
        performer: AUDIT_PERFORMER_FILTER.people,
      });
      expect(ofInterest(people.items)).toEqual([rowOrganizationLevel]);

      const automations = await readPage({
        performer: AUDIT_PERFORMER_FILTER.automations,
      });
      expect(ofInterest(automations.items)).toEqual([serviceRowId]);
      const service = automations.items.find(
        (item) => item.id === serviceRowId,
      );
      expect(service?.actor).toBe("Sanctions monitoring backfill");
      expect(service?.performerType).toBe("service");

      const everyone = await readPage({});
      expect(ofInterest(everyone.items).toSorted()).toEqual(
        [serviceRowId, rowOrganizationLevel].toSorted(),
      );
    } finally {
      await testDb.delete(auditLogs).where(eq(auditLogs.id, serviceRowId));
    }
  });

  test("a live document resolves its name only inside an authorized matter", async () => {
    const readable = toSafeId<"entity">(Bun.randomUUIDv7());
    const hidden = toSafeId<"entity">(Bun.randomUUIDv7());
    await testDb.insert(entities).values([
      {
        id: readable,
        workspaceId: ids.wsA1,
        kind: "task",
        name: "Readable audit entity",
        status: "open",
      },
      {
        id: hidden,
        workspaceId: ids.wsA2,
        kind: "task",
        name: "Hidden audit entity",
        status: "open",
      },
    ]);
    seededEntityIds.push(readable, hidden);
    const recorder = createBackgroundAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: null,
      userId: ids.userA1,
      execution: {
        performer: { type: "user", id: ids.userA1 },
        trigger: { type: "direct" },
      },
    });
    for (const resourceId of [readable, hidden]) {
      await record(recorder, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId,
      });
    }
    const seeded = await testDb
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(inArray(auditLogs.resourceId, [readable, hidden]));
    seededAuditLogIds.push(...seeded.map(({ id }) => id));

    const reader = asTestRaw<SafeDb>(
      createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    );
    const page = await readPage({}, reader);
    expect(
      page.items.find((item) => item.resourceId === readable)?.resource,
    ).toEqual({
      kind: AUDIT_RESOURCE_TYPE.ENTITY,
      id: readable,
      name: "Readable audit entity",
      available: true,
    });
    expect(
      page.items.find((item) => item.resourceId === hidden)?.resource,
    ).toEqual({
      kind: AUDIT_RESOURCE_TYPE.ENTITY,
      id: hidden,
      name: null,
      available: false,
    });
  });

  test("resource names never cross organization or matter access", async () => {
    const recorder = createBackgroundAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: null,
      userId: ids.userA1,
      execution: {
        performer: { type: "user", id: ids.userA1 },
        trigger: { type: "direct" },
      },
    });
    for (const resourceId of [ids.wsA2, ids.wsB1]) {
      await record(recorder, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
        resourceId,
      });
    }
    const seeded = await testDb
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(inArray(auditLogs.resourceId, [ids.wsA2, ids.wsB1]));
    seededAuditLogIds.push(...seeded.map(({ id }) => id));

    const reader = asTestRaw<SafeDb>(
      createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    );
    const page = await readPage({}, reader);
    const hiddenResourceIds = new Set<string>([ids.wsA2, ids.wsB1]);
    const hiddenResources = page.items.filter((item) =>
      hiddenResourceIds.has(item.resourceId),
    );
    expect(hiddenResources).toHaveLength(2);
    for (const item of hiddenResources) {
      expect(item.resource).toEqual({
        kind: AUDIT_RESOURCE_TYPE.WORKSPACE,
        id: item.resourceId,
        name: null,
        color: null,
        available: false,
      });
    }

    const hiddenNames = await testDb
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(inArray(workspaces.id, [ids.wsA2, ids.wsB1]));
    const response = JSON.stringify(page);
    for (const { name } of hiddenNames) {
      expect(response).not.toContain(name);
    }
  });

  test("entries about open matters carry their names and colours, read together however many there are", async () => {
    const matterIds: SafeId<"workspace">[] = [];
    const seedMatterEntry = async (name: string) => {
      const id = toSafeId<"workspace">(Bun.randomUUIDv7());
      await testDb.insert(workspaces).values({
        id,
        organizationId: ids.orgA,
        name,
        reference: id,
        color: "indigo",
        status: "active",
      });
      seededWorkspaceIds.push(id);
      matterIds.push(id);
      const entryId = await seedAuditEntry({
        organizationId: ids.orgA,
        workspaceId: null,
        userId: ids.userA1,
      });
      await testDb
        .update(auditLogs)
        .set({
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          resourceId: id,
        })
        .where(eq(auditLogs.id, entryId));
      return id;
    };
    /** The matters the page names, and the statements it took. */
    const readMatters = async () =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const page = await readPage(
          { resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE },
          asTestRaw<SafeDb>(
            createSafeDb(
              withQueryLogger(testDb, queryCountLogger),
              matterIds,
              ids.orgA,
              ids.userA1,
            ),
          ),
        );
        const shown = page.items
          .map(({ resource }) => resource)
          .filter(({ id }) => matterIds.some((matterId) => matterId === id));
        return { shown, statements: counter.count };
      });

    const northwind = await seedMatterEntry("Northwind acquisition");
    const one = await readMatters();
    expect(one.shown).toEqual([
      {
        kind: AUDIT_RESOURCE_TYPE.WORKSPACE,
        id: northwind,
        name: "Northwind acquisition",
        color: "indigo",
        available: true,
      },
    ]);
    expect(one.statements).toBeGreaterThan(0);

    await seedMatterEntry("Southgate lease");
    await seedMatterEntry("Eastwood merger");
    const three = await readMatters();
    // Newest first.
    expect(three.shown.map(({ name }) => name)).toEqual([
      "Eastwood merger",
      "Southgate lease",
      "Northwind acquisition",
    ]);
    expect(three.statements).toBe(one.statements);
  });

  test("an entry of a kind no longer known stays listed and says that changes are withheld", async () => {
    const rawKind = "retired_record_kind";
    const warning = spyOn(logger, "warn").mockImplementation(() => undefined);
    const seedRetired = async (
      changes: { status: { old: string; new: string } } | null,
    ) => {
      const id = await seedAuditEntry({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
      });
      await testDb
        .update(auditLogs)
        .set({ resourceType: rawKind, changes })
        .where(eq(auditLogs.id, id));
      return id;
    };
    const withoutChanges = await seedRetired(null);
    const withChanges = await seedRetired({
      status: { old: "active", new: "archived" },
    });

    try {
      const page = await readPage({ workspaceId: ids.wsA1 });
      const shown = (id: SafeId<"auditLog">) => {
        const item = page.items.find((candidate) => candidate.id === id);
        return {
          resource: item?.resource,
          changes: item?.changes,
          changesStatus: item?.changesStatus,
        };
      };
      const unknownResource = {
        kind: "unknown",
        rawKind,
        id: expect.any(String),
        name: null,
        available: false,
      };

      const plain: unknown = shown(withoutChanges);
      expect(plain).toEqual({
        resource: unknownResource,
        changes: null,
        changesStatus: "visible",
      });
      const withheld: unknown = shown(withChanges);
      expect(withheld).toEqual({
        resource: unknownResource,
        changes: null,
        changesStatus: "unrecognized_resource",
      });
      expect(warning).toHaveBeenCalledWith(
        "audit_log.stored_resource_kind_unknown",
        { kind: rawKind, count: 2 },
      );
    } finally {
      warning.mockRestore();
      await testDb
        .delete(auditLogs)
        .where(inArray(auditLogs.id, [withoutChanges, withChanges]));
    }
  });
});

describe("reading the audit log is itself recorded", () => {
  const recorderFor = (organizationId: SafeId<"organization">) =>
    createBackgroundAuditRecorder({
      organizationId,
      workspaceId: null,
      userId: ids.userA1,
      execution: {
        performer: { type: "user", id: ids.userA1 },
        trigger: { type: "direct" },
      },
    });

  const recordedReads = async () =>
    await testDb
      .select({
        id: auditLogs.id,
        organizationId: auditLogs.organizationId,
        userId: auditLogs.userId,
        action: auditLogs.action,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AUDIT_LOG),
          eq(auditLogs.resourceId, "organization-logs"),
        ),
      );

  test("one page leaves one entry, and a page whose entry is refused is not handed out", async () => {
    const before = new Set((await recordedReads()).map(({ id }) => id));
    const added = async () =>
      (await recordedReads()).filter(({ id }) => !before.has(id));

    const refused = await queryPage(
      {},
      { recordAuditEvent: recorderFor(ids.orgB) },
    );
    expect(Result.isError(refused)).toBe(true);
    expect(await added()).toEqual([]);

    const page = await queryPage(
      {},
      { recordAuditEvent: recorderFor(ids.orgA) },
    );
    expect(seededIdsOf(page.unwrap().items)).toContain(rowOrganizationLevel);
    const entries = await added();
    seededAuditLogIds.push(...entries.map(({ id }) => id));
    expect(entries).toHaveLength(1);
    expect(entries).toMatchObject([
      {
        organizationId: ids.orgA,
        userId: ids.userA1,
        action: AUDIT_ACTION.ACCESS,
      },
    ]);
  });
});

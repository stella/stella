import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";
import { WORK_OBLIGATION_STATUS } from "@stll/api-contract/workflow-status";

import {
  auditLogs,
  caseLawDecisions,
  entities,
  flowRuns,
  legislationDocuments,
  legislationSources,
  playbookDefinitions,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createReadLinkedDecisionNames } from "@/api/lib/case-law/linked-decision-names";
import {
  TASK_ASSIGNEE_AUDIT_CHANGE,
  TASK_COMMENT_AUDIT_CHANGE,
} from "@/api/lib/tasks/task-change-audit";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestCaseLawReader } from "@/api/tests/helpers/withdrawn-copy-reader";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { toMatterActivityFilters } from "./matter-activity-query";
import { readOverviewActivityPage } from "./read-overview-activity.query";

let testDb: TestDatabase;
let ids: TestIds;
const recorded: SafeId<"auditLog">[] = [];

const taskId = createSafeId<"entity">();
const hiddenItemId = createSafeId<"entity">();
const documentId = createSafeId<"entity">();
const publishedDecisionId = createSafeId<"caseLawDecision">();
const withdrawnDecisionId = createSafeId<"caseLawDecision">();
const legislationSourceId = createSafeId<"legislationSource">();
const statuteId = createSafeId<"legislationDocument">();
const flowRunId = createSafeId<"flowRun">();
const playbookId = createSafeId<"playbookDefinition">();
const foreignPlaybookId = createSafeId<"playbookDefinition">();

const readPublishedDecisionNames = createReadLinkedDecisionNames(
  createTestCaseLawReader(() => testDb),
);
let readDecisionNames = readPublishedDecisionNames;

/** Records the events in the matter and returns the feed's items for them. */
const narrate = async (...events: AuditEvent[]) => {
  const recorder = createBackgroundAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    execution: {
      performer: { type: "user", id: ids.userA1 },
      trigger: { type: "direct" },
    },
  });
  const known = new Set(
    (await testDb.select({ id: auditLogs.id }).from(auditLogs)).map(
      ({ id }) => id,
    ),
  );
  await transactionScopedDb(testDb)(async (tx) => await recorder(tx, events));
  const page = (
    await readOverviewActivityPage({
      readDecisionNames,
      cursor: null,
      featureAccessSnapshot: undefined,
      filters: toMatterActivityFilters({}),
      limit: 100,
      organizationId: ids.orgA,
      safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    })
  ).unwrap();
  const items = page.items.filter(({ id }) => !known.has(id));
  recorded.push(...items.map(({ id }) => id));
  return items;
};

const narrateOne = async (event: AuditEvent) => {
  const items = await narrate(event);
  expect(items).toHaveLength(1);
  return items.at(0) ?? panic("The feed left the entry out");
};

const decision = (
  id: SafeId<"caseLawDecision">,
  caseNumber: string,
): typeof caseLawDecisions.$inferInsert => ({
  id,
  sourceId: ids.caseLawSourceId,
  caseNumber,
  court: "Test Court",
  country: "CZE",
  language: "cs",
});

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  await testDb.insert(entities).values([
    {
      id: taskId,
      workspaceId: ids.wsA1,
      kind: "task",
      name: "Prepare the closing checklist",
    },
    {
      id: hiddenItemId,
      workspaceId: ids.wsA1,
      kind: "task",
      listItemType: LIST_ITEM_TYPE.FACT,
      name: "Hidden fact",
    },
    {
      id: documentId,
      workspaceId: ids.wsA1,
      kind: "document",
      name: "Lease",
    },
  ]);
  await testDb.insert(caseLawDecisions).values([
    decision(publishedDecisionId, "22 Cdo 1/2026"),
    {
      ...decision(withdrawnDecisionId, "22 Cdo 2/2026"),
      textWithdrawnAt: new Date("2026-01-01T00:00:00.000Z"),
    },
  ]);
  await testDb.insert(legislationSources).values({
    id: legislationSourceId,
    adapterKey: `activity-${legislationSourceId}`,
    name: "Activity",
  });
  await testDb.insert(legislationDocuments).values({
    id: statuteId,
    sourceId: legislationSourceId,
    eli: "CZ/2012/89",
    title: "Civil Code",
    country: "CZE",
    language: "cs",
    versionValidFrom: "2024-01-01",
  });
  await testDb.insert(flowRuns).values({
    id: flowRunId,
    workspaceId: ids.wsA1,
    definitionId: null,
    definitionSnapshot: { name: "Weekly summary", steps: [] },
    triggerSource: { type: "schedule" },
  });
  await testDb.insert(playbookDefinitions).values([
    {
      id: playbookId,
      organizationId: ids.orgA,
      name: "Lease review",
      positions: { version: 3, items: [] },
    },
    {
      id: foreignPlaybookId,
      organizationId: ids.orgB,
      name: "Another organization's playbook",
      positions: { version: 3, items: [] },
    },
  ]);
});

afterAll(async () => {
  await testDb.delete(auditLogs).where(inArray(auditLogs.id, recorded));
  await testDb
    .delete(playbookDefinitions)
    .where(inArray(playbookDefinitions.id, [playbookId, foreignPlaybookId]));
  await testDb.delete(flowRuns).where(eq(flowRuns.id, flowRunId));
  await testDb
    .delete(legislationDocuments)
    .where(eq(legislationDocuments.id, statuteId));
  await testDb
    .delete(legislationSources)
    .where(eq(legislationSources.id, legislationSourceId));
  await testDb
    .delete(caseLawDecisions)
    .where(
      inArray(caseLawDecisions.id, [publishedDecisionId, withdrawnDecisionId]),
    );
  await testDb
    .delete(entities)
    .where(inArray(entities.id, [taskId, hiddenItemId, documentId]));
  await releaseRlsFixture();
});

describe("what a matter activity entry is about", () => {
  test("an entry on a task's obligation names the task and what changed", async () => {
    const item = await narrateOne({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
      resourceId: taskId,
      changes: {
        status: {
          old: WORK_OBLIGATION_STATUS.UNASSIGNED,
          new: WORK_OBLIGATION_STATUS.ACTIVE,
        },
        ownerUserId: { old: null, new: ids.userA1 },
      },
    });

    expect(item).toMatchObject({
      category: "tasks",
      performer: { id: ids.userA1 },
      target: {
        deleted: false,
        entityId: taskId,
        kind: "task",
        name: "Prepare the closing checklist",
      },
    });
    expect(item.changedFields.toSorted()).toEqual(["assignee", "status"]);
  });

  test("a task's creation is told once, and a type change is no deletion", async () => {
    const items = await narrate(
      {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: taskId,
        metadata: { kind: "task" },
      },
      {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
        resourceId: taskId,
      },
      {
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
        resourceId: taskId,
        metadata: { cause: "list_item_type_change" },
      },
    );

    expect(
      items.map(({ action, target }) => ({ action, name: target.name })),
    ).toEqual([
      { action: AUDIT_ACTION.CREATE, name: "Prepare the closing checklist" },
    ]);
  });

  test("a deleted task keeps its name and says that it is deleted", async () => {
    const goneId = createSafeId<"entity">();
    const items = await narrate(
      {
        action: AUDIT_ACTION.CANCEL,
        resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
        resourceId: goneId,
      },
      {
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: goneId,
        changes: {
          deleted: {
            old: { kind: "task", name: "File the appeal" },
            new: null,
          },
        },
      },
    );

    expect(items).toHaveLength(2);
    for (const { target } of items) {
      expect(target).toMatchObject({
        deleted: true,
        entityId: null,
        kind: "task",
        name: "File the appeal",
      });
    }
  });

  test("an item out of the reader's sight is neither named nor called deleted", async () => {
    const item = await narrateOne({
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId: hiddenItemId,
      changes: {
        created: { old: null, new: { kind: "task", name: "Hidden fact" } },
      },
    });

    expect(item.target).toMatchObject({
      deleted: false,
      entityId: null,
      kind: "task",
      name: null,
    });
    expect(JSON.stringify(item)).not.toContain("Hidden fact");
  });

  test("a linked decision is named by its case number until it is withdrawn", async () => {
    const link = (decisionId: string) =>
      ({
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK,
        resourceId: Bun.randomUUIDv7(),
        metadata: { decisionId },
      }) satisfies AuditEvent;
    const published = await narrateOne(link(publishedDecisionId));
    const withdrawn = await narrateOne(link(withdrawnDecisionId));

    expect(published.target).toMatchObject({
      kind: "court",
      name: "22 Cdo 1/2026",
    });
    expect(withdrawn.target).toMatchObject({ kind: "court", name: null });
    expect(JSON.stringify(withdrawn)).not.toContain("22 Cdo 2/2026");
  });

  test("the feed reads without the public corpus, the decision unnamed", async () => {
    readDecisionNames = async () => await Promise.reject(new Error("closed"));
    try {
      const item = await narrateOne({
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK,
        resourceId: Bun.randomUUIDv7(),
        metadata: { decisionId: publishedDecisionId },
      });
      expect(item.target).toMatchObject({ kind: "court", name: null });
    } finally {
      readDecisionNames = readPublishedDecisionNames;
    }
  });

  test.each([
    AUDIT_RESOURCE_TYPE.FLOW_RUN,
    AUDIT_RESOURCE_TYPE.PLAYBOOK,
    AUDIT_RESOURCE_TYPE.LEGISLATION_MATTER_LINK,
  ])("an entry with a malformed id reads unnamed: %s", async (resourceType) => {
    const item = await narrateOne({
      action: AUDIT_ACTION.EXECUTE,
      resourceType,
      resourceId: "not-an-id",
    });

    expect(item.target).toMatchObject({ deleted: false, name: null });
  });

  test("a linked provision is named by its statute", async () => {
    const item = await narrateOne({
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.LEGISLATION_MATTER_LINK,
      resourceId: Bun.randomUUIDv7(),
      metadata: { documentId: statuteId },
    });

    expect(item.target).toMatchObject({ kind: "court", name: "Civil Code" });
  });

  test("a reader's own mark never says which document it sits on", async () => {
    const item = await narrateOne({
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_DECISION_ANNOTATION,
      resourceId: Bun.randomUUIDv7(),
      metadata: { decisionId: publishedDecisionId },
    });

    expect(item.target).toMatchObject({ kind: "court", name: null });
  });

  test("an automation run is named by its automation", async () => {
    const item = await narrateOne({
      action: AUDIT_ACTION.EXECUTE,
      resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
      resourceId: flowRunId,
    });

    expect(item.target).toMatchObject({
      kind: "automation",
      name: "Weekly summary",
    });
  });

  test("a playbook run names a playbook of the reader's organization only", async () => {
    const run = (resourceId: string) =>
      ({
        action: AUDIT_ACTION.EXECUTE,
        resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
        resourceId,
      }) satisfies AuditEvent;
    const own = await narrateOne(run(playbookId));
    const foreign = await narrateOne(run(foreignPlaybookId));

    expect(own.target).toMatchObject({
      deleted: false,
      kind: "playbook",
      name: "Lease review",
    });
    expect(foreign.target).toMatchObject({
      deleted: false,
      kind: "playbook",
      name: null,
    });
  });

  test.each([
    AUDIT_RESOURCE_TYPE.BILINGUAL_TRANSLATION_RUN,
    AUDIT_RESOURCE_TYPE.DOCUMENT_TRANSLATION_RUN,
  ])("a translation names its document: %s", async (resourceType) => {
    const item = await narrateOne({
      action: AUDIT_ACTION.EXECUTE,
      resourceType,
      resourceId: Bun.randomUUIDv7(),
      metadata: { entityId: documentId },
    });

    expect(item.target).toMatchObject({
      deleted: false,
      entityId: documentId,
      kind: "translationRun",
      name: "Lease",
    });
  });

  test("a removal names a person of the organization only", async () => {
    const removal = (assigneeUserId: string) =>
      ({
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: taskId,
        metadata: {
          kind: "task",
          change: TASK_ASSIGNEE_AUDIT_CHANGE.REMOVED,
          assigneeUserId,
        },
      }) satisfies AuditEvent;
    const colleague = await narrateOne(removal(ids.userA2));
    const stranger = await narrateOne(removal(ids.userB1));

    expect(colleague.detail).toEqual({
      change: "removed",
      personName: "User A2",
      type: "assignee",
    });
    expect(stranger.detail).toEqual({
      change: "removed",
      personName: null,
      type: "assignee",
    });
  });

  test("assignments and comments say what happened to the task", async () => {
    const change = (metadata: Record<string, string>) =>
      ({
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: taskId,
        metadata: { kind: "task", ...metadata },
      }) satisfies AuditEvent;
    const assigned = await narrateOne(
      change({
        change: TASK_ASSIGNEE_AUDIT_CHANGE.ADDED,
        assigneeUserId: ids.userA2,
      }),
    );
    const commented = await narrateOne(
      change({ change: TASK_COMMENT_AUDIT_CHANGE.ADDED }),
    );

    expect(assigned.detail).toEqual({
      change: "added",
      personName: "User A2",
      type: "assignee",
    });
    expect(commented.detail).toEqual({ change: "added", type: "comment" });
    for (const { target } of [assigned, commented]) {
      expect(target.name).toBe("Prepare the closing checklist");
    }
  });
});

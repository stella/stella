import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { auditLogs } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
  createBackgroundAuditRecorder,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  withQueryLogger,
} from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

type Execution = Parameters<
  typeof createBackgroundAuditRecorder
>[0]["execution"];

const memberActing = (): NonNullable<Execution> => ({
  performer: { id: ids.userA1, type: "user" },
  trigger: { type: "direct" },
});

const bindings = () => ({
  organizationId: ids.orgA,
  userId: ids.userA1,
  workspaceId: ids.wsA1,
});

const backgroundRecorder = (execution = memberActing()) =>
  createBackgroundAuditRecorder({ ...bindings(), execution });

/** Records on member A1's own connection; answers the stored rows in order. */
const record = async (
  events: AuditEvent[],
  recorder: ReturnType<typeof createAuditRecorder> = backgroundRecorder(),
) => {
  await createScopedDb(
    database,
    [ids.wsA1, ids.wsA2],
    ids.orgA,
    ids.userA1,
  )(async (tx) => {
    await recorder(tx, events);
  });
  const rows = await database
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.organizationId, ids.orgA));
  expect(rows).toHaveLength(events.length);
  return events.map(
    ({ resourceId }) =>
      rows.find((row) => row.resourceId === resourceId) ??
      panic(`${resourceId} was not recorded`),
  );
};

test("one write records several organizations, each entry with its own organization, matter and group", async () => {
  const groups = [
    { organizationId: ids.orgA, workspaceId: ids.wsA1 },
    { organizationId: ids.orgB, workspaceId: ids.wsB1 },
  ].map(({ organizationId, workspaceId }) => ({
    bindings: {
      organizationId,
      workspaceId: null,
      userId: ids.userA1,
      execution: {
        performer: { type: "user" as const, id: ids.userA1 },
        trigger: { type: "system" as const, source: "membership_removal" },
      },
    },
    events: ["task-1", "task-2"].map((resourceId) => ({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId,
      workspaceId,
      changes: { assigneeUserId: { old: ids.userA1, new: null } },
      metadata: { kind: "task" },
    })),
  }));
  const writes: string[] = [];
  const watched = withQueryLogger(database, {
    logQuery: (query) => {
      if (query.startsWith('insert into "audit_logs"')) {
        writes.push(query);
      }
    },
  });

  await watched.transaction(async (tx) => {
    await recordAuditGroups({ tx, groups: [] });
    await recordAuditGroups({ tx, groups });
  });

  expect(writes).toHaveLength(1);
  const rows = await database
    .select()
    .from(auditLogs)
    .where(inArray(auditLogs.organizationId, [ids.orgA, ids.orgB]));
  expect(rows).toHaveLength(4);
  for (const { bindings: group, events } of groups) {
    const own = rows.filter(
      ({ organizationId }) => organizationId === group.organizationId,
    );
    expect(own.map(({ resourceId }) => resourceId).toSorted()).toEqual([
      "task-1",
      "task-2",
    ]);
    expect(new Set(own.map(({ groupId }) => groupId)).size).toBe(1);
    for (const row of own) {
      expect(row).toMatchObject({
        workspaceId: events.at(0)?.workspaceId,
        performerId: ids.userA1,
        triggerType: "system",
        triggerSource: "membership_removal",
        activityCategory: "tasks",
        changes: { assigneeUserId: { old: ids.userA1, new: null } },
      });
    }
  }
  expect(new Set(rows.map(({ groupId }) => groupId)).size).toBe(2);
});

test("groups written through a request's recorder carry that request", async () => {
  // Neither the request nor the group is about one matter: each entry names
  // its own.
  const matters = [ids.wsA1, ids.wsA2];
  const events = matters.map((workspaceId, index) => ({
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
    resourceId: `task-${index}`,
    workspaceId,
    metadata: { kind: "task" },
  }));
  const organization = { ...bindings(), workspaceId: null };
  const recordAuditEvent = createAuditRecorder({
    ...organization,
    request: new Request("https://example.test/", {
      headers: { "user-agent": "audit-group-test" },
    }),
    server: null,
  });

  const rows = await record(events, async (tx) => {
    await recordAuditGroups({
      tx,
      groups: [
        {
          bindings: { ...organization, execution: memberActing() },
          events,
        },
      ],
      recordAuditEvent,
    });
  });

  expect(rows).toMatchObject(
    matters.map((workspaceId) => ({
      workspaceId,
      metadata: { kind: "task", userAgent: "audit-group-test" },
    })),
  );
});

describe("who acted, and why", () => {
  test("an agent's run keeps the agent, the person who sent it and one group", async () => {
    const [task, field] = await record(
      [
        {
          action: AUDIT_ACTION.CREATE,
          changes: { created: { new: { kind: "task" }, old: null } },
          resourceId: "task-1",
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        },
        {
          action: AUDIT_ACTION.UPDATE,
          resourceId: "field-1",
          resourceType: AUDIT_RESOURCE_TYPE.FIELD,
        },
      ],
      backgroundRecorder({
        performer: {
          id: "contract-review",
          name: "Contract Review",
          type: "agent",
        },
        runId: "run-1",
        trigger: {
          source: "chat",
          sourceId: "thread-1",
          type: "user_dispatch",
          userId: ids.userA1,
        },
      }),
    );

    expect(task).toMatchObject({
      performerId: "contract-review",
      performerName: "Contract Review",
      performerType: "agent",
      runId: "run-1",
      triggerSource: "chat",
      triggerSourceId: "thread-1",
      triggerType: "user_dispatch",
      triggerUserId: ids.userA1,
      userId: ids.userA1,
    });
    expect(task?.groupId).toBeString();
    expect(field?.groupId).toBe(task?.groupId ?? null);
  });

  test("a person acting directly keeps the way they came in", async () => {
    const [row] = await record(
      [
        {
          action: AUDIT_ACTION.UPDATE,
          resourceId: "matter-1",
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
        },
      ],
      backgroundRecorder({
        performer: { id: ids.userA1, type: "user" },
        trigger: { source: "mcp", type: "direct" },
      }),
    );

    expect(row).toMatchObject({
      performerId: ids.userA1,
      performerName: null,
      performerType: "user",
      triggerType: "direct",
      triggerSource: "mcp",
      triggerUserId: null,
    });
  });

  test("a flow's run is its own run, unless another run is named", async () => {
    const event = {
      action: AUDIT_ACTION.EXECUTE,
      resourceId: "flow-run-1",
      resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
    };
    const [own] = await record([event]);
    expect(own?.runId).toBe("flow-run-1");

    ids = createTestIds();
    await setupRlsTestData(database, ids);
    const [named] = await record(
      [event],
      backgroundRecorder({
        performer: { id: "router", name: "Router", type: "service" },
        runId: "service-run-1",
        trigger: { type: "system" },
      }),
    );
    expect(named?.runId).toBe("service-run-1");
  });
});

test("the activity log files each entry under what it is about", async () => {
  const task = { entityId: "task-1", kind: "task" };
  const filed: [string, AuditEvent][] = [
    [
      "tasks",
      {
        action: AUDIT_ACTION.CREATE,
        changes: { created: { new: { kind: "task" }, old: null } },
        resourceId: "created-task",
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      },
    ],
    [
      "tasks",
      {
        action: AUDIT_ACTION.DELETE,
        changes: { deleted: { new: null, old: { kind: "task" } } },
        resourceId: "deleted-task",
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      },
    ],
    [
      "documents",
      {
        action: AUDIT_ACTION.DELETE,
        changes: { deleted: { new: null, old: { kind: "document" } } },
        resourceId: "deleted-document",
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      },
    ],
    [
      "tasks",
      {
        action: AUDIT_ACTION.UPDATE,
        metadata: task,
        resourceId: "task-field",
        resourceType: AUDIT_RESOURCE_TYPE.FIELD,
      },
    ],
    [
      "documents",
      {
        action: AUDIT_ACTION.UPDATE,
        resourceId: "document-field",
        resourceType: AUDIT_RESOURCE_TYPE.FIELD,
      },
    ],
    [
      "tasks",
      {
        action: AUDIT_ACTION.UPDATE,
        metadata: task,
        resourceId: "task-version",
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
      },
    ],
    [
      "tasks",
      {
        action: AUDIT_ACTION.UPDATE,
        resourceId: "obligation",
        resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
      },
    ],
    [
      "correspondence",
      {
        action: AUDIT_ACTION.CREATE,
        metadata: { subject: "Court filing" },
        resourceId: "correspondence",
        resourceType: AUDIT_RESOURCE_TYPE.CORRESPONDENCE,
      },
    ],
    [
      "automation",
      {
        action: AUDIT_ACTION.EXECUTE,
        resourceId: "playbook-run",
        resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
      },
    ],
    [
      "other",
      {
        action: AUDIT_ACTION.UPDATE,
        resourceId: "playbook-edit",
        resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
      },
    ],
    [
      "matter",
      {
        action: AUDIT_ACTION.UPDATE,
        resourceId: "matter",
        resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
      },
    ],
    [
      "team",
      {
        action: AUDIT_ACTION.UPDATE,
        changes: { membersAdded: { old: null, new: [ids.userA2] } },
        resourceId: "matter-team",
        resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
      },
    ],
  ];

  const rows = await record(filed.map(([, event]) => event));

  expect(
    rows.map(({ activityCategory, resourceId }) => [
      activityCategory,
      resourceId,
    ]),
  ).toEqual(filed.map(([category, { resourceId }]) => [category, resourceId]));
});

describe("what a chat entry keeps", () => {
  test.each([
    ["in the background", () => backgroundRecorder()],
    [
      "from a request",
      () =>
        createAuditRecorder({
          ...bindings(),
          request: new Request("https://example.test"),
          server: null,
        }),
    ],
  ])("recorded %s, a chat never keeps its title", async (_label, recorder) => {
    const [row] = await record(
      [
        // A payload from before the field list existed, shaped as stored.
        asTestRaw<AuditEvent>({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
          resourceId: "thread-1",
          changes: {
            title: { old: "Chat A", new: "Chat B" },
            name: { old: "Chat A", new: "Chat B" },
            chatModel: { old: "model-a", new: "model-b" },
            created: {
              old: null,
              new: { title: "Chat A", summary: "Chat A", chatModel: "model-a" },
            },
          },
          metadata: { title: "Chat A", threadId: "thread-1" },
        }),
      ],
      recorder(),
    );

    expect(row?.changes).toEqual({
      chatModel: { old: "model-a", new: "model-b" },
      created: { old: null, new: { chatModel: "model-a" } },
    });
    expect(row?.metadata).toMatchObject({ threadId: "thread-1" });
    expect(JSON.stringify(row)).not.toContain("Chat A");
  });

  test("messages and files keep no change fields", async () => {
    const rows = await record(
      [AUDIT_RESOURCE_TYPE.CHAT_MESSAGE, AUDIT_RESOURCE_TYPE.CHAT_FILE].map(
        (resourceType) =>
          asTestRaw<AuditEvent>({
            action: AUDIT_ACTION.UPDATE,
            resourceType,
            resourceId: resourceType,
            changes: { text: { old: "Chat A", new: "Chat B" } },
          }),
      ),
    );

    expect(rows.map(({ changes }) => changes)).toEqual([{}, {}]);
  });

  test("chat entries accept only their listed change fields", () => {
    const listed: AuditEvent = {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
      resourceId: "thread-1",
      changes: {
        dataWorkspaceIds: { old: [], new: ["workspace-1"] },
        titleChanged: { old: false, new: true },
      },
    };
    const unlisted: AuditEvent = {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
      resourceId: "thread-1",
      changes: {
        // @ts-expect-error -- free text is not a chat thread change field
        title: { old: "Chat A", new: "Chat B" },
      },
    };
    expect([listed, unlisted]).toHaveLength(2);
  });
});

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import { entities, entityLinks, taskAssignees } from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
} from "@/api/db/scoped";
import listEntityLinks from "@/api/handlers/tasks/entity-links/list";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import type { MemberRole } from "@/api/lib/member-roles";
import { TASK_ASSIGNEE_FILTER } from "@/api/lib/tasks/assigned";
import { loadAccessibleMcpWorkspaces } from "@/api/mcp/context";
import { MATTER_TOOL_SET } from "@/api/mcp/matter-tools";
import { filterUsableMcpWorkspaces } from "@/api/mcp/workspace-session-scope";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  mcpToolHandler,
  type McpToolSetInput,
} from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

// Fixture membership (rls-helpers): userA1 belongs to wsA1 and wsA2 in org A
// and to wsB1 in org B; userA2 belongs to wsA2 only; userAdmin owns org A and
// belongs to no matter.
let testDb: TestDatabase;
let ids: TestIds;

const taskA1 = createSafeId<"entity">();
const taskA2Dated = createSafeId<"entity">();
const taskA2Undated = createSafeId<"entity">();
const taskB1 = createSafeId<"entity">();

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  await testDb.insert(entities).values([
    {
      id: taskA1,
      workspaceId: ids.wsA1,
      kind: "task",
      name: "A1 task",
      dueDate: "2026-03-01",
    },
    {
      id: taskA2Dated,
      workspaceId: ids.wsA2,
      kind: "task",
      name: "A2 dated task",
      dueDate: "2026-02-01",
    },
    {
      id: taskA2Undated,
      workspaceId: ids.wsA2,
      kind: "task",
      name: "A2 undated task",
    },
    {
      id: taskB1,
      workspaceId: ids.wsB1,
      kind: "task",
      name: "B1 task",
      dueDate: "2026-01-01",
    },
  ]);
  await testDb.insert(taskAssignees).values({
    id: createSafeId<"taskAssignee">(),
    workspaceId: ids.wsA1,
    entityId: taskA1,
    userId: ids.userA1,
    role: "assignee",
  });
});

afterAll(async () => {
  await releaseTestDb();
});

type ContextOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  memberRole: MemberRole;
  /** Replace the membership-derived access map, as a token subset would. */
  accessibleWorkspaceIds?: SafeId<"workspace">[];
};

/**
 * The MCP request context `resolveMcpSessionContext` builds, over the PGlite
 * fixture: membership-mode RLS databases and the access map enumerated
 * through them.
 */
const createContext = async ({
  organizationId,
  userId,
  memberRole,
  accessibleWorkspaceIds,
}: ContextOptions): Promise<AuthorizedMcpRequestContext> => {
  const identity = { organizationId, serverValidatedWorkspaceIds: [], userId };
  const scopedDb = driverScopedDb(createMembershipScopedDb(testDb, identity));
  const safeDb = asTestRaw<SafeDb>(createMembershipSafeDb(testDb, identity));
  const usable = filterUsableMcpWorkspaces({
    accessibleWorkspaces: await loadAccessibleMcpWorkspaces({
      organizationId,
      scopedDb,
    }),
    tokenWorkspaceIds: undefined,
  });
  const workspaceIds =
    accessibleWorkspaceIds ?? usable.map((workspace) => workspace.id);
  return asTestRaw<AuthorizedMcpRequestContext>({
    accessibleWorkspaceIds: workspaceIds,
    accessibleWorkspaceIdSet: new Set(workspaceIds),
    accessibleWorkspaceStatusById: new Map(
      workspaceIds.map((id) => [id, "active"]),
    ),
    accessibleWorkspaces: usable,
    grantedScopes: [],
    memberRole,
    organizationId,
    recordAuditEvent: async () => undefined,
    safeDb,
    scopedDb,
    userId,
    userEmail: "standard@example.test",
  });
};

type ListedTask = {
  id: string;
  matterId: string;
  detail?: { links: unknown[]; linksTotal: number } | undefined;
};
type ListedPage = { tasks: ListedTask[]; nextCursor: string | null };

const listTasks = async (
  context: AuthorizedMcpRequestContext,
  args: McpToolSetInput<typeof MATTER_TOOL_SET, "list_tasks">,
): Promise<ListedPage> => {
  const response = await mcpToolHandler(
    MATTER_TOOL_SET,
    "list_tasks",
  )({ args, context });
  if (!("egress" in response) || !("tasks" in response.payload)) {
    throw new Error(`list_tasks did not list: ${JSON.stringify(response)}`);
  }
  return response.payload;
};

const listedIds = (page: ListedPage) => page.tasks.map((task) => task.id);

describe("list_tasks without matter_id", () => {
  test("a member sees only their own matters' tasks, never another matter's or firm's", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userA2,
      memberRole: "member",
    });

    const page = await listTasks(context, {});

    // wsA1 is in the same firm but userA2 is not on it; wsB1 is another firm.
    expect(listedIds(page)).toEqual([taskA2Dated, taskA2Undated]);
  });

  test("a matter the user belongs to in another firm stays out of this firm's list", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userA1,
      memberRole: "member",
    });

    const page = await listTasks(context, {});

    // userA1 is also on wsB1, but under org B: the active firm bounds the list.
    expect(listedIds(page)).toEqual([taskA2Dated, taskA1, taskA2Undated]);
    expect(page.tasks.map((task) => task.matterId)).toEqual([
      ids.wsA2,
      ids.wsA1,
      ids.wsA2,
    ]);
  });

  test("an owner sees the firm's client matters and no other firm's", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userAdmin,
      memberRole: "owner",
    });

    const page = await listTasks(context, {});

    expect(listedIds(page)).toEqual([taskA2Dated, taskA1, taskA2Undated]);
  });

  test("a forged access map cannot widen what the database returns", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userA2,
      memberRole: "member",
      accessibleWorkspaceIds: [ids.wsA1, ids.wsA2, ids.wsB1],
    });

    const page = await listTasks(context, {});

    expect(listedIds(page)).toEqual([taskA2Dated, taskA2Undated]);
  });

  test("an access map narrower than membership narrows the list", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userA1,
      memberRole: "member",
      accessibleWorkspaceIds: [ids.wsA2],
    });

    const page = await listTasks(context, {});

    expect(listedIds(page)).toEqual([taskA2Dated, taskA2Undated]);
  });

  test("assignee 'me' keeps only the caller's assignments", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userA1,
      memberRole: "member",
    });

    const page = await listTasks(context, {
      assignee: TASK_ASSIGNEE_FILTER.ME,
    });

    expect(listedIds(page)).toEqual([taskA1]);
  });

  test("cursor pages walk the full due-date order without gaps or repeats", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userA1,
      memberRole: "member",
    });

    const walked: string[] = [];
    let cursor: string | null = null;
    do {
      const page: ListedPage = await listTasks(context, {
        limit: 1,
        ...(cursor === null ? {} : { cursor }),
      });
      walked.push(...listedIds(page));
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(walked).toEqual(listedIds(await listTasks(context, {})));
  });
});

describe("list_tasks with matter_id", () => {
  test("rejects a matter outside the caller's access map", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userA2,
      memberRole: "member",
    });

    const response = await mcpToolHandler(
      MATTER_TOOL_SET,
      "list_tasks",
    )({
      args: { matter_id: ids.wsA1 },
      context,
    });

    expect(response).toMatchObject({
      status: "error",
      error: { code: "not_found" },
    });
  });
});

describe("a task with more links than one read lists", () => {
  const linkedTask = createSafeId<"entity">();
  const linkedDocument = createSafeId<"entity">();
  const OUTGOING = LIMITS.taskEntityLinksPerDirectionMax + 3;
  const INCOMING = 2;

  beforeAll(async () => {
    const others = Array.from({ length: OUTGOING + INCOMING }, (_, index) => ({
      id: index === 0 ? linkedDocument : createSafeId<"entity">(),
      workspaceId: ids.wsA1,
      kind: "document" as const,
      name: `Linked document ${String(index)}`,
    }));
    await testDb.insert(entities).values([
      {
        id: linkedTask,
        workspaceId: ids.wsA1,
        kind: "task",
        name: "Linked task",
      },
      ...others,
    ]);
    await testDb.insert(entityLinks).values(
      others.map(({ id }, index) => ({
        id: createSafeId<"entityLink">(),
        workspaceId: ids.wsA1,
        ...(index < OUTGOING
          ? { sourceEntityId: linkedTask, targetEntityId: id }
          : { sourceEntityId: id, targetEntityId: linkedTask }),
      })),
    );
  });

  test("list_tasks says how many links there are", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userA1,
      memberRole: "member",
    });
    const page = await listTasks(context, {
      ids: [linkedTask],
      detail: "full",
    });
    const detail = page.tasks.at(0)?.detail;
    expect(detail?.links).toHaveLength(
      LIMITS.taskEntityLinksPerDirectionMax + INCOMING,
    );
    expect(detail?.linksTotal).toBe(OUTGOING + INCOMING);
  });

  test("links removed before the count never bring the total below the list", async () => {
    const context = await createContext({
      organizationId: ids.orgA,
      userId: ids.userA1,
      memberRole: "member",
    });
    const { scopedDb } = context;
    const afterRemoval: typeof scopedDb = async (fn) =>
      await scopedDb(
        async (tx) =>
          await fn(
            new Proxy(tx, {
              get: (target, property): unknown =>
                property === "$count"
                  ? async () => await Promise.resolve(0)
                  : Reflect.get(target, property, target),
            }),
          ),
      );
    const page = await listTasks(
      { ...context, scopedDb: afterRemoval },
      { ids: [linkedTask], detail: "full" },
    );
    const detail = page.tasks.at(0)?.detail;
    const listed = LIMITS.taskEntityLinksPerDirectionMax + INCOMING;
    expect(detail?.links).toHaveLength(listed);
    expect(detail?.linksTotal).toBe(listed + 1);
  });

  const readLinks = async (
    taskId: SafeId<"entity">,
    cursor?: SafeId<"entityLink">,
  ) => {
    const page = await listEntityLinks.handler(
      createTestHandlerContext<Parameters<typeof listEntityLinks.handler>[0]>({
        audit: NO_AUDIT,
        safeDb: createMembershipSafeDb(testDb, {
          organizationId: ids.orgA,
          serverValidatedWorkspaceIds: [],
          userId: ids.userA1,
        }),
        scopedDb: NO_DB,
        workspaceId: ids.wsA1,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        params: { workspaceId: ids.wsA1, taskId },
        query: cursor === undefined ? {} : { cursor },
      }),
    );
    if (!("items" in page)) {
      throw new Error(`The links were not listed: ${JSON.stringify(page)}`);
    }
    return page;
  };

  test("a linked document lists its incoming task", async () => {
    const page = await readLinks(linkedDocument);
    expect(page.items.map((link) => link.sourceEntity?.id)).toEqual([
      linkedTask,
    ]);
  });

  test("the links endpoint pages through all of them, each once", async () => {
    const seen: string[] = [];
    let cursor: SafeId<"entityLink"> | undefined;
    do {
      const page = await readLinks(linkedTask, cursor);
      seen.push(...page.items.map(({ id }) => id));
      cursor =
        page.nextCursor === null
          ? undefined
          : toSafeId<"entityLink">(page.nextCursor);
    } while (cursor !== undefined);

    expect(seen).toHaveLength(OUTGOING + INCOMING);
    expect(new Set(seen).size).toBe(seen.length);
  });
});

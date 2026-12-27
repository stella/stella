import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { playbookDefinitions } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import approvePlaybookDefinition from "@/api/handlers/playbooks/approve";
import createPlaybookDefinition from "@/api/handlers/playbooks/create";
import updatePlaybookDefinition from "@/api/handlers/playbooks/update";
import listPlaybookVersions from "@/api/handlers/playbooks/versions/list";
import restorePlaybookVersion from "@/api/handlers/playbooks/versions/restore";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { changeBeforeAuditedWrite } from "@/api/tests/helpers/change-before-audited-write";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

// Every handler under test here is root-scoped: it reads the acting org from
// `session.activeOrganizationId` and goes through `safeDb` (RLS role
// `stella`). Driven against the real pglite harness with two orgs, exactly
// like the document-types and from-starter write-handler suites, so ownership
// and cross-tenant isolation are exercised for real.

let testDb: TestDatabase;
let ids: TestIds;

const noopAuditRecorder: AuditRecorder = async () => undefined;

type OrgContext = ReturnType<typeof createOrgContext>;

const createOrgContext = (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
) => {
  const safeDb = createSafeDb(testDb, [], organizationId, userId);

  return {
    createAuditRecorder: () => noopAuditRecorder,
    getActiveWorkspaceIds: async () => [],
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    recordAuditEvent: noopAuditRecorder,
    request: new Request("https://example.test/playbooks"),
    route: "/v1/playbooks" satisfies ApiRoutePath,
    safeDb,
    scopedDb: createScopedDb(testDb, [], organizationId, userId),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
  };
};

// The exported `.handler` returns the *unwrapped* success payload on ok, or an
// `HttpStatusResponse` (`{ code, ... }`) on error — not a raw Result.
type TestEndpoint<TContext extends SafeHandlerLogContext> = {
  handler: (context: TContext) => Promise<unknown>;
};

const runHandler = async <TContext extends SafeHandlerLogContext>(
  endpoint: TestEndpoint<TContext>,
  context: OrgContext,
  requestShape: Record<string, unknown>,
): Promise<unknown> => {
  try {
    return await endpoint.handler(
      asTestRaw<TContext>({ ...context, ...requestShape }),
    );
  } catch (error) {
    return error;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const getStatusCode = (result: unknown): number | null => {
  if (!isRecord(result)) {
    return null;
  }
  for (const field of ["status", "statusCode", "code"] as const) {
    if (typeof result[field] === "number") {
      return result[field];
    }
  }
  return null;
};

// The error branch is an `HttpStatusResponse`: the numeric HTTP status on
// `code`, the `SafeErrorBody` (whose own `code` is the machine-readable
// identifier clients branch on) on `response`.
const getErrorCode = (result: unknown): string | null => {
  if (!isRecord(result)) {
    return null;
  }
  const body = result["response"];
  return isRecord(body) && typeof body["code"] === "string"
    ? body["code"]
    : null;
};

const createPlaybook = async (
  context: OrgContext,
  name: string,
): Promise<SafeId<"playbookDefinition">> => {
  const result = await runHandler(createPlaybookDefinition, context, {
    body: { name, positions: { version: 3, items: [] } },
  });
  expect(getStatusCode(result)).toBeNull();
  if (!isRecord(result) || typeof result["id"] !== "string") {
    throw new Error("Expected a created-playbook payload ({ id })");
  }
  return toSafeId<"playbookDefinition">(result["id"]);
};

type PlaybookRow = {
  status: string;
  approvedAt: Date | null;
  approvedBy: string | null;
  name: string;
  updatedAt: Date;
};

const readPlaybook = async (
  playbookId: SafeId<"playbookDefinition">,
): Promise<PlaybookRow | undefined> =>
  (
    await testDb
      .select({
        status: playbookDefinitions.status,
        approvedAt: playbookDefinitions.approvedAt,
        approvedBy: playbookDefinitions.approvedBy,
        name: playbookDefinitions.name,
        updatedAt: playbookDefinitions.updatedAt,
      })
      .from(playbookDefinitions)
      .where(eq(playbookDefinitions.id, playbookId))
  ).at(0);

const readStoredPlaybook = async (
  playbookId: SafeId<"playbookDefinition">,
): Promise<PlaybookRow> => {
  const playbook = await readPlaybook(playbookId);
  if (!playbook) {
    throw new Error("Expected a stored playbook");
  }
  return playbook;
};

/** The concurrency token a payload hands back for the caller's next write. */
const expectUpdatedAt = (result: unknown): string => {
  if (!isRecord(result) || typeof result["updatedAt"] !== "string") {
    throw new Error("Expected a payload carrying { updatedAt }");
  }
  return result["updatedAt"];
};

const approvePlaybook = async (
  context: OrgContext,
  playbookId: SafeId<"playbookDefinition">,
): Promise<unknown> => {
  const playbook = await readStoredPlaybook(playbookId);
  return runHandler(approvePlaybookDefinition, context, {
    params: { playbookId },
    body: { expectedUpdatedAt: playbook.updatedAt.toISOString() },
  });
};

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

describe("POST /playbooks/:playbookId/approve", () => {
  test("rejects approval when the definition changed after the editor loaded", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const playbookId = await createPlaybook(context, "Stale approval target");
    const loaded = await readStoredPlaybook(playbookId);

    const updateResult = await runHandler(updatePlaybookDefinition, context, {
      params: { playbookId },
      body: {
        expectedUpdatedAt: (
          await readStoredPlaybook(playbookId)
        ).updatedAt.toISOString(),
        name: "Changed in another editor",
        positions: { version: 3, items: [] },
      },
    });
    expect(getStatusCode(updateResult)).toBeNull();

    const staleApproval = await runHandler(approvePlaybookDefinition, context, {
      params: { playbookId },
      body: { expectedUpdatedAt: loaded.updatedAt.toISOString() },
    });

    expect(getStatusCode(staleApproval)).toBe(409);
    expect(getErrorCode(staleApproval)).toBe(VERSION_CONFLICT_ERROR_CODE);
    expect((await readPlaybook(playbookId))?.status).toBe("draft");
  });

  test("snapshots version 1, then version 2 on re-approve; flips status to approved", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const playbookId = await createPlaybook(context, "Approve me");

    const firstApproval = await approvePlaybook(context, playbookId);
    expect(getStatusCode(firstApproval)).toBeNull();
    if (!isRecord(firstApproval)) {
      throw new Error("Expected an approve payload");
    }
    expect(firstApproval["status"]).toBe("approved");
    expect(firstApproval["version"]).toBe(1);
    expect(typeof firstApproval["approvedAt"]).toBe("string");

    const afterFirst = await readStoredPlaybook(playbookId);
    expect(afterFirst.status).toBe("approved");
    expect(afterFirst.approvedAt).not.toBeNull();
    expect(afterFirst.approvedBy).toBe(ids.userA1);
    // The response's `updatedAt` is the caller's next concurrency token, so it
    // has to match the row rather than merely echo `approvedAt`.
    expect(expectUpdatedAt(firstApproval)).toBe(
      afterFirst.updatedAt.toISOString(),
    );

    setSystemTime(afterFirst.updatedAt);
    try {
      const secondApproval = await approvePlaybook(context, playbookId);
      expect(getStatusCode(secondApproval)).toBeNull();
      expect(secondApproval).toMatchObject({
        version: 2,
        approvedAt: afterFirst.updatedAt.toISOString(),
      });
      const saved = await readStoredPlaybook(playbookId);
      expect(saved.updatedAt.getTime()).toBeGreaterThan(
        afterFirst.updatedAt.getTime(),
      );
      expect(expectUpdatedAt(secondApproval)).toBe(
        saved.updatedAt.toISOString(),
      );
    } finally {
      setSystemTime();
    }
  });

  test("approving an unknown playbook 404s", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const result = await runHandler(approvePlaybookDefinition, context, {
      params: {
        playbookId: toSafeId<"playbookDefinition">(Bun.randomUUIDv7()),
      },
      body: { expectedUpdatedAt: new Date(0).toISOString() },
    });
    expect(getStatusCode(result)).toBe(404);
  });
});

describe("PUT /playbooks/:playbookId concurrency", () => {
  test("rejects a save whose expectedUpdatedAt is behind the stored row", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const playbookId = await createPlaybook(context, "Stale overwrite target");
    const loaded = await readStoredPlaybook(playbookId);

    const winner = await runHandler(updatePlaybookDefinition, context, {
      params: { playbookId },
      body: {
        name: "Saved by the other editor",
        positions: { version: 3, items: [] },
        expectedUpdatedAt: loaded.updatedAt.toISOString(),
      },
    });
    expect(getStatusCode(winner)).toBeNull();

    const loser = await runHandler(updatePlaybookDefinition, context, {
      params: { playbookId },
      body: {
        name: "Stale overwrite",
        positions: { version: 3, items: [] },
        expectedUpdatedAt: loaded.updatedAt.toISOString(),
      },
    });

    expect(getStatusCode(loser)).toBe(409);
    expect(getErrorCode(loser)).toBe(VERSION_CONFLICT_ERROR_CODE);
    // The rejected save left no trace: the winner's name still stands.
    expect((await readPlaybook(playbookId))?.name).toBe(
      "Saved by the other editor",
    );
  });

  test("returns the fresh updatedAt so the next save still guards", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const playbookId = await createPlaybook(context, "Resync target");
    const loaded = await readStoredPlaybook(playbookId);

    const first = await runHandler(updatePlaybookDefinition, context, {
      params: { playbookId },
      body: {
        name: "First save",
        positions: { version: 3, items: [] },
        expectedUpdatedAt: loaded.updatedAt.toISOString(),
      },
    });
    expect(getStatusCode(first)).toBeNull();
    const firstUpdatedAt = expectUpdatedAt(first);
    expect(firstUpdatedAt).toBe(
      (await readStoredPlaybook(playbookId)).updatedAt.toISOString(),
    );

    const second = await runHandler(updatePlaybookDefinition, context, {
      params: { playbookId },
      body: {
        name: "Second save",
        positions: { version: 3, items: [] },
        expectedUpdatedAt: firstUpdatedAt,
      },
    });
    expect(getStatusCode(second)).toBeNull();
    expect((await readStoredPlaybook(playbookId)).name).toBe("Second save");
  });

  test("an edit requires the version read with the definition", () => {
    expect(
      v.safeParse(updatePlaybookDefinition.config.body, {
        name: "Written without a token",
        positions: { version: 3, items: [] },
      }).success,
    ).toBe(false);
  });
});

describe("update after approval", () => {
  test("an update reverts an approved playbook to draft", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const playbookId = await createPlaybook(context, "Revert on edit");

    await approvePlaybook(context, playbookId);
    expect((await readPlaybook(playbookId))?.status).toBe("approved");

    const updateResult = await runHandler(updatePlaybookDefinition, context, {
      params: { playbookId },
      body: {
        expectedUpdatedAt: (
          await readStoredPlaybook(playbookId)
        ).updatedAt.toISOString(),
        name: "Revert on edit (edited)",
        positions: { version: 3, items: [] },
      },
    });
    expect(getStatusCode(updateResult)).toBeNull();

    const afterUpdate = await readPlaybook(playbookId);
    expect(afterUpdate?.status).toBe("draft");
    expect(afterUpdate?.name).toBe("Revert on edit (edited)");
  });
});

describe("POST /playbooks/:playbookId/versions/:version/restore", () => {
  test("restores the version's content and sets status to draft", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const playbookId = await createPlaybook(context, "Restore original");

    await approvePlaybook(context, playbookId); // version 1, snapshot name = "Restore original"

    await runHandler(updatePlaybookDefinition, context, {
      params: { playbookId },
      body: {
        expectedUpdatedAt: (
          await readStoredPlaybook(playbookId)
        ).updatedAt.toISOString(),
        name: "Mutated after approval",
        positions: { version: 3, items: [] },
      },
    });
    expect((await readPlaybook(playbookId))?.name).toBe(
      "Mutated after approval",
    );
    expect((await readPlaybook(playbookId))?.status).toBe("draft");

    await approvePlaybook(context, playbookId); // version 2, snapshot name = "Mutated after approval"
    expect((await readPlaybook(playbookId))?.status).toBe("approved");

    const restoreResult = await runHandler(restorePlaybookVersion, context, {
      params: { playbookId, version: 1 },
    });
    expect(getStatusCode(restoreResult)).toBeNull();
    if (!isRecord(restoreResult)) {
      throw new Error("Expected a restore payload");
    }
    expect(restoreResult["status"]).toBe("draft");

    const afterRestore = await readPlaybook(playbookId);
    expect(afterRestore?.name).toBe("Restore original");
    expect(afterRestore?.status).toBe("draft");
  });

  test("restoring an unknown version 404s", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const playbookId = await createPlaybook(context, "No versions yet");

    const result = await runHandler(restorePlaybookVersion, context, {
      params: { playbookId, version: 1 },
    });
    expect(getStatusCode(result)).toBe(404);
  });

  test("a playbook deleted while its version was read 404s and records no restore", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const playbookId = await createPlaybook(context, "Deleted meanwhile");
    await approvePlaybook(context, playbookId);
    const { recordAuditEvent, recorded, reached, safeDb } =
      changeBeforeAuditedWrite({
        base: context.safeDb,
        change: async () =>
          await testDb
            .delete(playbookDefinitions)
            .where(eq(playbookDefinitions.id, playbookId)),
        isAudited: ({ action, resourceId }) =>
          action === AUDIT_ACTION.UPDATE && resourceId === playbookId,
      });

    const result = await runHandler(
      restorePlaybookVersion,
      { ...context, recordAuditEvent, safeDb },
      { params: { playbookId, version: 1 } },
    );

    expect(reached()).toBe(true);
    expect(recorded()).toEqual([]);
    expect(getStatusCode(result)).toBe(404);
  });
});

describe("GET /playbooks/:playbookId/versions", () => {
  test("returns versions newest-first", async () => {
    const context = createOrgContext(ids.orgA, ids.userA1);
    const playbookId = await createPlaybook(context, "List versions");

    await approvePlaybook(context, playbookId);
    await approvePlaybook(context, playbookId);
    await approvePlaybook(context, playbookId);

    const result = await runHandler(listPlaybookVersions, context, {
      params: { playbookId },
      query: {},
    });
    expect(getStatusCode(result)).toBeNull();
    if (!isRecord(result) || !Array.isArray(result["items"])) {
      throw new Error("Expected a { items } payload");
    }
    const versions = result["items"].map((item) => {
      if (!isRecord(item) || typeof item["version"] !== "number") {
        throw new Error("Expected a version row");
      }
      return item["version"];
    });
    expect(versions).toEqual([3, 2, 1]);
  });
});

describe("cross-org isolation", () => {
  test("org B cannot approve org A's playbook", async () => {
    const orgA = createOrgContext(ids.orgA, ids.userA1);
    const orgB = createOrgContext(ids.orgB, ids.userB1);
    const playbookId = await createPlaybook(orgA, "Isolation approve target");

    const result = await approvePlaybook(orgB, playbookId);
    expect(getStatusCode(result)).toBe(404);
    expect((await readPlaybook(playbookId))?.status).toBe("draft");
  });

  test("org B cannot list org A's playbook versions", async () => {
    const orgA = createOrgContext(ids.orgA, ids.userA1);
    const orgB = createOrgContext(ids.orgB, ids.userB1);
    const playbookId = await createPlaybook(orgA, "Isolation list target");
    await approvePlaybook(orgA, playbookId);

    const result = await runHandler(listPlaybookVersions, orgB, {
      params: { playbookId },
      query: {},
    });
    expect(getStatusCode(result)).toBe(404);
  });

  test("org B cannot restore a version of org A's playbook", async () => {
    const orgA = createOrgContext(ids.orgA, ids.userA1);
    const orgB = createOrgContext(ids.orgB, ids.userB1);
    const playbookId = await createPlaybook(orgA, "Isolation restore target");
    await approvePlaybook(orgA, playbookId);

    const result = await runHandler(restorePlaybookVersion, orgB, {
      params: { playbookId, version: 1 },
    });
    expect(getStatusCode(result)).toBe(404);
    expect((await readPlaybook(playbookId))?.status).toBe("approved");
  });
});

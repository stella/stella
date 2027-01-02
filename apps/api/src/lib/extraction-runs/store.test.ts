import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { organization, user } from "@/api/db/auth-schema";
import { extractionRuns, workspaces } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createExtractionRunStore, type ExtractionRunDb } from "./store";

let testDb: TestDatabase;
let store: ReturnType<typeof createExtractionRunStore>;

const organizationId = mintAuthProviderId<"organization">();
const otherOrganizationId = mintAuthProviderId<"organization">();
const workspaceId = createSafeId<"workspace">();
const otherWorkspaceId = createSafeId<"workspace">();
const userId = mintAuthProviderId<"user">();

beforeAll(async () => {
  testDb = await getTestDb();
  store = createExtractionRunStore(asTestRaw<ExtractionRunDb>(testDb));

  await testDb.insert(organization).values([
    {
      id: organizationId,
      name: "Extraction run org",
      slug: `extraction-runs-${organizationId}`,
      createdAt: new Date(),
    },
    {
      id: otherOrganizationId,
      name: "Other extraction run org",
      slug: `extraction-runs-${otherOrganizationId}`,
      createdAt: new Date(),
    },
  ]);
  await testDb.insert(user).values({
    id: userId,
    name: "Extraction run user",
    email: `${userId}@test.local`,
  });
  await testDb.insert(workspaces).values([
    {
      id: workspaceId,
      organizationId,
      name: "Extraction matter",
      reference: "EXTRACT",
    },
    {
      id: otherWorkspaceId,
      organizationId: otherOrganizationId,
      name: "Other extraction matter",
      reference: "OTHER",
    },
  ]);
});

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  await testDb
    .delete(extractionRuns)
    .where(
      inArray(extractionRuns.workspaceId, [workspaceId, otherWorkspaceId]),
    );
});

const createRun = async (
  id = createSafeId<"extractionRun">(),
  overrides: Partial<{
    organizationId: typeof organizationId;
    workspaceId: typeof workspaceId;
  }> = {},
) => {
  const key = {
    id,
    organizationId: overrides.organizationId ?? organizationId,
    workspaceId: overrides.workspaceId ?? workspaceId,
  };
  await store.create({
    ...key,
    requestedBy: userId,
    scope: "workspace",
  });
  return key;
};

const readRun = async (
  id: ReturnType<typeof createSafeId<"extractionRun">>,
) => {
  const [run] = await testDb
    .select()
    .from(extractionRuns)
    .where(eq(extractionRuns.id, id));
  if (!run) {
    throw new Error(`Expected extraction run ${id} to exist`);
  }
  return run;
};

describe("extraction run store contract", () => {
  test("creates tenant-scoped planning metadata without workflow payloads", async () => {
    const key = await createRun();

    const run = await readRun(key.id);

    expect(run).toMatchObject({
      completed: 0,
      executionVersion: 1,
      organizationId,
      requestedBy: userId,
      scope: "workspace",
      status: "planning",
      total: 0,
      workspaceId,
    });
    expect(run.startedAt).toBeNull();
  });

  test("a run says how far it got to a start that comes back to it", async () => {
    const again = async (key: Awaited<ReturnType<typeof createRun>>) =>
      await store.create({ ...key, requestedBy: userId, scope: "workspace" });
    const key = await createRun();
    expect(await again(key)).toBe("planning");
    await store.start({ ...key, total: 2 });
    expect(await again(key)).toBe("begun");
    await store.fail(key);
    expect(await again(key)).toBe("begun");

    // A worker's progress never says that every job is in the queue.
    const partQueued = await createRun();
    await store.syncProgress({ ...partQueued, completed: 1, total: 3 });
    expect(await again(partQueued)).toBe("part-queued");
    await store.start({ ...partQueued, total: 3 });
    expect(await again(partQueued)).toBe("begun");
    expect(await readRun(partQueued.id)).toMatchObject({
      completed: 1,
      status: "running",
      total: 3,
    });

    const endedPartQueued = await createRun();
    await store.syncProgress({ ...endedPartQueued, completed: 1, total: 3 });
    await store.fail(endedPartQueued);
    expect(await again(endedPartQueued)).toBe("not-begun");

    const neverQueued = await createRun();
    await store.fail(neverQueued);
    expect(await again(neverQueued)).toBe("not-begun");

    const empty = await createRun();
    await store.skip(empty);
    expect(await again(empty)).toBe("begun");
  });

  test("the last job in the queue is recorded once and moves no finished run back", async () => {
    const key = await createRun();
    await store.syncProgress({ ...key, completed: 2, total: 2 });
    await store.complete(key);
    await store.start({ ...key, total: 2 });
    const queued = await readRun(key.id);
    expect(queued).toMatchObject({
      completed: 2,
      status: "completed",
      total: 2,
    });
    expect(queued.jobsQueuedAt).not.toBeNull();
    await store.start({ ...key, total: 5 });
    expect(await readRun(key.id)).toEqual(
      expect.objectContaining({
        jobsQueuedAt: queued.jobsQueuedAt,
        total: 2,
      }),
    );
  });

  test("syncs absolute progress monotonically and bounds it to the target", async () => {
    const key = await createRun();
    await store.start({ ...key, total: 5 });

    expect((await readRun(key.id)).startedAt).not.toBeNull();

    await store.syncProgress({ ...key, completed: 3, total: 5 });
    await store.syncProgress({ ...key, completed: 1, total: 5 });
    expect(await readRun(key.id)).toMatchObject({
      completed: 3,
      status: "running",
      total: 5,
    });

    await store.syncProgress({ ...key, completed: 7, total: 5 });
    expect(await readRun(key.id)).toMatchObject({
      completed: 5,
      status: "finalizing",
      total: 5,
    });
  });

  test("rejects invalid counters before issuing a database mutation", async () => {
    const key = await createRun();

    const invalidTotal: unknown = await rejectionOf(
      store.start({ ...key, total: -1 }),
    );
    expect(invalidTotal).toBeInstanceOf(Error);
    expect(invalidTotal instanceof Error ? invalidTotal.message : "").toBe(
      "total must be a nonnegative safe integer",
    );
    await store.start({ ...key, total: 2 });
    const invalidCompleted: unknown = await Promise.allSettled([
      store.syncProgress({ ...key, completed: Number.NaN, total: 2 }),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );
    expect(invalidCompleted).toBeInstanceOf(Error);
    expect(
      invalidCompleted instanceof Error ? invalidCompleted.message : "",
    ).toBe("completed must be a nonnegative safe integer");

    expect(await readRun(key.id)).toMatchObject({
      completed: 0,
      status: "running",
      total: 2,
    });
  });

  test("recovers a missed start write from the first absolute progress snapshot", async () => {
    const key = await createRun();

    await store.syncProgress({ ...key, completed: 1, total: 3 });

    const run = await readRun(key.id);
    expect(run).toMatchObject({ completed: 1, status: "running", total: 3 });
    expect(run.startedAt).not.toBeNull();
  });

  test("keeps terminal states immutable under late delivery", async () => {
    const key = await createRun();
    await store.start({ ...key, total: 2 });
    await store.complete(key);

    await store.syncProgress({ ...key, completed: 1, total: 2 });
    await store.fail({ ...key, errorCode: "LateFailure" });

    const run = await readRun(key.id);
    expect(run).toMatchObject({
      completed: 2,
      errorCode: null,
      status: "completed",
      total: 2,
    });
    expect(run.finishedAt).not.toBeNull();
  });

  test("records an entity failure without finishing until all work drains", async () => {
    const key = await createRun();
    await store.start({ ...key, total: 2 });

    await store.recordFailure({ ...key, errorCode: "ProviderFailed" });

    expect(await readRun(key.id)).toMatchObject({
      completed: 0,
      errorCode: "ProviderFailed",
      finishedAt: null,
      status: "running",
      total: 2,
    });

    await store.syncProgress({ ...key, completed: 2, total: 2 });
    await store.complete(key);

    const run = await readRun(key.id);
    expect(run).toMatchObject({
      completed: 2,
      errorCode: "ProviderFailed",
      status: "failed",
      total: 2,
    });
    expect(run.finishedAt).not.toBeNull();
  });

  test("requires the complete tenant key for every run mutation", async () => {
    const key = await createRun();

    await store.start({
      ...key,
      organizationId: otherOrganizationId,
      total: 4,
    });
    await store.fail({
      ...key,
      workspaceId: otherWorkspaceId,
      errorCode: "WrongTenant",
    });

    expect(await readRun(key.id)).toMatchObject({
      status: "planning",
      total: 0,
    });
  });

  test("allows tenant-scoped reads but denies app-role history writes", async () => {
    const policyResult = await testDb.execute<{
      cmd: string;
      policyName: string;
      usingExpression: string | null;
      withCheckExpression: string | null;
    }>(sql`
      SELECT
        cmd,
        policyname AS "policyName",
        qual AS "usingExpression",
        with_check AS "withCheckExpression"
      FROM pg_catalog.pg_policies
      WHERE tablename = 'extraction_runs'
    `);
    const scopedDb = driverScopedDb(
      createScopedDb(testDb, [workspaceId], organizationId, userId),
    );
    const existing = await createRun();
    const visible = await scopedDb((tx) =>
      tx
        .select({ id: extractionRuns.id })
        .from(extractionRuns)
        .where(eq(extractionRuns.id, existing.id)),
    );
    expect(visible).toEqual([{ id: existing.id }]);

    expect(policyResult.rows).toHaveLength(4);
    const selectPolicy = policyResult.rows.find(
      (policy) => policy.cmd === "SELECT",
    );
    expect(selectPolicy?.usingExpression).toContain("organization_id");
    expect(selectPolicy?.usingExpression).toContain("app.organization_id");
    expect(selectPolicy?.usingExpression).toContain("workspace_id");
    for (const command of ["INSERT", "UPDATE", "DELETE"]) {
      const policy = policyResult.rows.find((row) => row.cmd === command);
      expect(
        command === "INSERT"
          ? policy?.withCheckExpression
          : policy?.usingExpression,
      ).toBe("false");
    }

    const runId = createSafeId<"extractionRun">();

    const rejection: unknown = await Promise.allSettled([
      scopedDb(async (tx) => {
        await tx.insert(extractionRuns).values({
          id: runId,
          organizationId,
          workspaceId,
          requestedBy: userId,
          scope: "workspace",
        });
      }),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );

    expect(rejection).toBeInstanceOf(Error);
    const [inserted] = await testDb
      .select({ id: extractionRuns.id })
      .from(extractionRuns)
      .where(eq(extractionRuns.id, runId));
    expect(inserted).toBeUndefined();
  });

  test("skips only planning runs", async () => {
    const planning = await createRun();
    const running = await createRun();
    await store.start({ ...running, total: 1 });

    await store.skip(planning);
    await store.skip(running);

    expect(await readRun(planning.id)).toMatchObject({ status: "skipped" });
    expect(await readRun(running.id)).toMatchObject({ status: "running" });
  });

  test("ends the longest untouched runs first, and none that ended or is recent", async () => {
    const old = new Date("2026-01-01T00:00:00.000Z");
    const untouchedSince = async (id: typeof workspaceId, updatedAt: Date) => {
      await testDb
        .update(extractionRuns)
        .set({ updatedAt })
        .where(eq(extractionRuns.workspaceId, id));
    };
    const planning = await createRun();
    const completed = await createRun();
    await store.start({ ...completed, total: 1 });
    await store.complete(completed);
    await untouchedSince(workspaceId, old);
    const recent = await createRun();
    const later = await createRun(createSafeId<"extractionRun">(), {
      organizationId: otherOrganizationId,
      workspaceId: otherWorkspaceId,
    });
    await untouchedSince(otherWorkspaceId, new Date(old.getTime() + 1000));
    const told: string[] = [];
    const endOne = async () => {
      await store.endAbandoned({
        announce: (matter) => {
          told.push(matter);
        },
        before: new Date("2026-01-02T00:00:00.000Z"),
        holdsMatter: async () => await Promise.resolve(false),
        limit: 1,
      });
    };

    await endOne();
    expect(await readRun(planning.id)).toMatchObject({
      errorCode: "ExtractionRunAbandoned",
      status: "failed",
    });
    expect(await readRun(later.id)).toMatchObject({ status: "planning" });

    await endOne();
    await endOne();
    expect(await readRun(later.id)).toMatchObject({ status: "failed" });
    // Each matter whose run ended, and nobody when none did.
    expect(told).toEqual([workspaceId, otherWorkspaceId]);
    expect(await readRun(completed.id)).toMatchObject({ status: "completed" });
    expect(await readRun(recent.id)).toMatchObject({ status: "planning" });
  });
});

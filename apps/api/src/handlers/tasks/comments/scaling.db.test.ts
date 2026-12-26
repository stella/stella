import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { LIMITS } from "@/api/lib/limits";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import { seedMemberCandidatesScaling } from "@/api/tests/read-scaling/member-candidates";
import {
  seedTaskCommentScaling,
  taskCommentsScalingScenario,
  taskMuteStateScalingScenario,
  taskPeopleScalingScenario,
} from "@/api/tests/read-scaling/task-comments";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await releaseRlsFixture();
});

const reader = () => ({
  database: testDb,
  organizationId: ids.orgA,
  userId: ids.userA1,
  workspaceId: ids.wsA1,
});

describe("task comment reads", () => {
  test("a page of comments costs the same however many the task holds", async () => {
    const page = LIMITS.taskCommentsPageSize;
    const small = await seedTaskCommentScaling({ ...reader(), size: page });
    const large = await seedTaskCommentScaling({ ...reader(), size: page * 3 });
    try {
      const atPage = await taskCommentsScalingScenario.measure(small);
      const atThreePages = await taskCommentsScalingScenario.measure(large);
      expect(atPage.rows).toBe(page);
      expect(atThreePages.rows).toBe(page);
      expect(atPage.statements).toBeGreaterThan(0);
      expect(
        readScalingViolations({
          small: atPage,
          large: atThreePages,
          budget: { maxStatements: 7, maxTransactionRoundTrips: 0 },
        }),
      ).toEqual([]);
    } finally {
      await small.cleanup();
      await large.cleanup();
    }
  });

  test("whether a task is muted is one read, however long its conversation", async () => {
    const small = await seedTaskCommentScaling({ ...reader(), size: 1 });
    const large = await seedTaskCommentScaling({ ...reader(), size: 100 });
    try {
      const atOne = await taskMuteStateScalingScenario.measure(small);
      const atMany = await taskMuteStateScalingScenario.measure(large);
      expect(atOne.statements).toBeGreaterThan(0);
      expect(
        readScalingViolations({
          small: atOne,
          large: atMany,
          budget: { maxStatements: 4, maxTransactionRoundTrips: 0 },
        }),
      ).toEqual([]);
    } finally {
      await small.cleanup();
      await large.cleanup();
    }
  });

  test("the people to name cost the same however many people other organizations hold", async () => {
    const seed = async (size: number) =>
      await seedMemberCandidatesScaling(testDb, {
        organizationId: ids.orgA,
        otherOrganizationId: ids.orgB,
        userId: ids.userA1,
        size,
      });
    const small = await seed(10);
    const at10 = await taskPeopleScalingScenario.measure(reader());
    const large = await seed(200);
    try {
      const at210 = await taskPeopleScalingScenario.measure(reader());
      expect(at10.rows).toBeGreaterThan(0);
      expect(at210.rows).toBe(at10.rows);
      expect(at10.statements).toBeGreaterThan(0);
      expect(
        readScalingViolations({
          small: at10,
          large: at210,
          budget: { maxStatements: 3, maxTransactionRoundTrips: 0 },
        }),
      ).toEqual([]);
    } finally {
      await small.cleanup();
      await large.cleanup();
    }
  });
});

import { eq } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  entities,
  flowRuns,
  flowRunSteps,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { FlowStep } from "@/api/lib/flows/flow-types";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const stateClock = createTestClock();

type FlowReviewGateFixtureOptions = {
  initialRunStatus?: "pending" | "awaiting_review";
};

/** An organization, its owner and a matter with one stored flow run. */
export const flowReviewGateFixture = async (
  db: GatedTestDb,
  { initialRunStatus = "awaiting_review" }: FlowReviewGateFixtureOptions = {},
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  const runId = createSafeId<"flowRun">();
  const taskEntityId = createSafeId<"entity">();
  const steps = [
    { kind: "review-gate", name: "Review", instructions: "Review the output" },
  ] satisfies FlowStep[];
  const cleanup = async () => {
    await deleteOrganizationsForTest(db, [organizationId]);
    await db.delete(user).where(eq(user.id, userId));
  };
  try {
    await db.insert(organization).values({
      id: organizationId,
      name: "Review fixture",
      slug: organizationId,
      createdAt: new Date(),
    });
    await recordNewOrganizationAccessState(db, {
      organizationId,
      now: new Date(),
    });
    await db.insert(user).values({
      id: userId,
      name: "Reviewer",
      email: `${userId}@example.test`,
    });
    await db.insert(member).values({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role: "owner",
      createdAt: new Date(),
    });
    await db.insert(workspaces).values({
      id: workspaceId,
      organizationId,
      name: "Review matter",
      reference: workspaceId,
    });
    await db.insert(workspaceMembers).values({ workspaceId, userId });
    await db.insert(entities).values({
      id: taskEntityId,
      workspaceId,
      kind: "task",
      name: "Review task",
      status: "open",
    });
    const startedAt =
      initialRunStatus === "pending" ? null : new Date(stateClock.now());
    await db.insert(flowRuns).values({
      id: runId,
      workspaceId,
      status: initialRunStatus,
      startedAt,
      definitionSnapshot: { name: "Review flow", steps },
      triggerSource: { type: "manual", userId },
    });
    await db.insert(flowRunSteps).values(
      steps.map((step, index) => ({
        id: createSafeId<"flowRunStep">(),
        workspaceId,
        runId,
        index,
        kind: step.kind,
        reviewTaskEntityId: taskEntityId,
        status: initialRunStatus,
        startedAt,
      })),
    );
  } catch (error) {
    await cleanup();
    throw error;
  }
  const recordAuditEvent = createBackgroundAuditRecorder({
    organizationId,
    workspaceId,
    userId,
    execution: {
      performer: { type: "user", id: userId },
      trigger: { type: "system", source: "review_gate_test" },
    },
  });
  return {
    organizationId,
    userId,
    workspaceId,
    runId,
    recordAuditEvent,
    cleanup,
  };
};

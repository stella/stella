import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import {
  entities,
  flowRuns,
  flowRunSteps,
  WORK_OBLIGATION_SOURCE,
  WORK_OBLIGATION_STATUS,
  workObligations,
  workspaceMembers,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import acknowledgeWorkObligation from "@/api/handlers/work-obligations/acknowledgements/create";
import transitionWorkObligation from "@/api/handlers/work-obligations/transition";
import updateWorkObligation from "@/api/handlers/work-obligations/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { FlowStep } from "@/api/lib/flows/flow-types";
import type { MemberRole } from "@/api/lib/member-roles";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { WORK_OBLIGATION_TRANSITIONS } from "@/api/lib/work-obligations/transitions";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

type AcknowledgeContext = Parameters<
  typeof acknowledgeWorkObligation.handler
>[0];
type UpdateContext = Parameters<typeof updateWorkObligation.handler>[0];
type TransitionContext = Parameters<typeof transitionWorkObligation.handler>[0];

let testDb: TestDatabase;
let ids: TestIds;
const taskIds: SafeId<"entity">[] = [];
const runIds: SafeId<"flowRun">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  try {
    if (runIds.length > 0) {
      await testDb.delete(flowRuns).where(inArray(flowRuns.id, runIds));
    }
    if (taskIds.length > 0) {
      await testDb.delete(entities).where(inArray(entities.id, taskIds));
    }
  } finally {
    await releaseRlsFixture();
  }
});

const seedOpenWork = async (
  status: (typeof WORK_OBLIGATION_TRANSITIONS.cancel.from)[number] = WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
) => {
  const entityId = createSafeId<"entity">();
  taskIds.push(entityId);
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "task",
    name: "Governed test task",
    status: "open",
    createdBy: ids.userA1,
  });
  await testDb.insert(workObligations).values({
    entityId,
    workspaceId: ids.wsA1,
    ownerUserId:
      status === WORK_OBLIGATION_STATUS.UNASSIGNED ? null : ids.userA1,
    status,
    acknowledgedAt:
      status === WORK_OBLIGATION_STATUS.ACTIVE
        ? new Date("2026-04-30T09:05:00.000Z")
        : null,
    acknowledgedByUserId:
      status === WORK_OBLIGATION_STATUS.ACTIVE ? ids.userA1 : null,
    createdByUserId: ids.userA2,
  });
  return entityId;
};

const REVIEW_GATE_STEP: FlowStep = {
  kind: "review-gate",
  name: "Partner sign-off",
  instructions: "Check the draft before it goes out.",
};
const AI_STEP: FlowStep = {
  kind: "ai",
  name: "Draft",
  prompt: "Draft the letter.",
  includeDocuments: false,
};

/**
 * A run paused at its first gate, with the task that gate raised for userA1:
 * the shape `pauseAtReviewGate` leaves behind, seeded directly so the test
 * needs no worker.
 */
const seedFlowReviewWork = async () => {
  const entityId = createSafeId<"entity">();
  const runId = createSafeId<"flowRun">();
  taskIds.push(entityId);
  runIds.push(runId);
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "task",
    name: "Letter flow · Partner sign-off",
    status: "open",
    createdBy: ids.userA1,
  });
  await testDb.insert(workObligations).values({
    entityId,
    workspaceId: ids.wsA1,
    ownerUserId: ids.userA1,
    status: WORK_OBLIGATION_STATUS.ACTIVE,
    acknowledgedAt: new Date("2026-04-30T09:05:00.000Z"),
    acknowledgedByUserId: ids.userA1,
    sourceType: WORK_OBLIGATION_SOURCE.FLOW,
    createdByUserId: ids.userA1,
  });
  await testDb.insert(flowRuns).values({
    id: runId,
    workspaceId: ids.wsA1,
    definitionSnapshot: {
      name: "Letter flow",
      steps: [REVIEW_GATE_STEP, AI_STEP],
    },
    triggerSource: { type: "manual", userId: ids.userA1 },
    status: "awaiting_review",
    currentStepIndex: 0,
    startedAt: new Date("2026-04-30T09:00:00.000Z"),
  });
  await testDb.insert(flowRunSteps).values({
    id: createSafeId<"flowRunStep">(),
    workspaceId: ids.wsA1,
    runId,
    index: 0,
    kind: "review-gate",
    status: "awaiting_review",
    reviewTaskEntityId: entityId,
    startedAt: new Date("2026-04-30T09:00:00.000Z"),
  });
  return { entityId, runId };
};

const contextBase = (userId: SafeId<"user">) => {
  const scopedDb = createScopedDb(testDb, [ids.wsA1], ids.orgA, userId);
  const safeDb = createSafeDb(testDb, [ids.wsA1], ids.orgA, userId);
  const recordAuditEvent: AcknowledgeContext["recordAuditEvent"] = async () =>
    undefined;

  return {
    getActiveWorkspaceIds: async () => [ids.wsA1],
    getAccessibleWorkspaces: async () => [{ id: ids.wsA1, status: "active" }],
    getWorkspaceAccess: async () => ({ id: ids.wsA1, status: "active" }),
    createAuditRecorder: () => recordAuditEvent,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    recordAuditEvent,
    request: new Request("https://example.test/work-obligations"),
    safeDb,
    scopedDb,
    session: { activeOrganizationId: ids.orgA },
    user: { id: userId },
    workspaceId: ids.wsA1,
  };
};

const acknowledge = async (
  entityId: SafeId<"entity">,
  userId: SafeId<"user">,
) =>
  await acknowledgeWorkObligation.handler(
    asTestRaw<AcknowledgeContext>({
      ...contextBase(userId),
      params: { workspaceId: ids.wsA1, entityId },
      route:
        "/v1/work-obligations/:workspaceId/:entityId/acknowledge" satisfies ApiRoutePath,
    }),
  );

const transition = async (
  entityId: SafeId<"entity">,
  userId: SafeId<"user">,
  action: TransitionContext["body"]["action"],
  options: {
    reason?: string;
    role?: MemberRole;
  } = {},
) =>
  await transitionWorkObligation.handler(
    asTestRaw<TransitionContext>({
      ...contextBase(userId),
      ...(options.role === undefined
        ? {}
        : { memberRole: sessionMemberRole(options.role) }),
      body: {
        action,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
      },
      params: { workspaceId: ids.wsA1, entityId },
      route:
        "/v1/work-obligations/:workspaceId/:entityId/transition" satisfies ApiRoutePath,
    }),
  );

describe("work obligation assignment updates", () => {
  test.each([
    {
      name: "active self-assignment",
      previous: WORK_OBLIGATION_STATUS.ACTIVE,
      ownership: "self",
      next: WORK_OBLIGATION_STATUS.ACTIVE,
      events: ["delegated", "acknowledged"],
    },
    {
      name: "awaiting delegation",
      previous: WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
      ownership: "delegate",
      next: WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
      events: ["delegated"],
    },
    {
      name: "unassigned self-assignment",
      previous: WORK_OBLIGATION_STATUS.UNASSIGNED,
      ownership: "self",
      next: WORK_OBLIGATION_STATUS.ACTIVE,
      events: ["owner_assigned", "acknowledged"],
    },
  ])(
    "preserves $name state and ordered history",
    async ({ previous, ownership, next, events }) => {
      const entityId = await seedOpenWork(previous);
      const membershipId = createSafeId<"workspaceMember">();
      await testDb.insert(workspaceMembers).values({
        id: membershipId,
        workspaceId: ids.wsA1,
        userId: ids.userA2,
      });
      try {
        if (previous !== WORK_OBLIGATION_STATUS.UNASSIGNED) {
          await testDb
            .update(workObligations)
            .set({
              ownerUserId: ids.userA2,
              acknowledgedByUserId:
                previous === WORK_OBLIGATION_STATUS.ACTIVE ? ids.userA2 : null,
            })
            .where(eq(workObligations.entityId, entityId));
        }
        const actor = ownership === "self" ? ids.userA1 : ids.userA2;
        const audits: AuditEvent[] = [];
        const recordAuditEvent: UpdateContext["recordAuditEvent"] = async (
          _tx,
          event,
        ) => {
          audits.push(...(Array.isArray(event) ? event : [event]));
        };
        expect(
          await updateWorkObligation.handler(
            asTestRaw<UpdateContext>({
              ...contextBase(actor),
              body: { ownerUserId: ids.userA1, reason: "Coverage handoff" },
              params: { workspaceId: ids.wsA1, entityId },
              route:
                "/v1/work-obligations/:workspaceId/:entityId" satisfies ApiRoutePath,
              recordAuditEvent,
            }),
          ),
        ).toEqual({ success: true });
        const after =
          (await testDb.query.workObligations.findFirst({
            where: { entityId: { eq: entityId } },
          })) ?? panic("Updated obligation must exist");
        const history = await testDb.query.workObligationEvents.findMany({
          where: { obligationEntityId: { eq: entityId } },
          orderBy: { id: "asc" },
        });
        expect(after).toMatchObject({
          status: next,
          ownerUserId: ids.userA1,
          acknowledgedByUserId: ownership === "self" ? actor : null,
        });
        expect(after.acknowledgedAt).toEqual(
          ownership === "self" ? after.updatedAt : null,
        );
        expect(history.map((event) => event.type)).toEqual([...events]);
        expect(
          history.every(
            (event) => event.occurredAt.getTime() === after.updatedAt.getTime(),
          ),
        ).toBe(true);
        expect(audits).toHaveLength(1);
        expect(audits.at(0)).toMatchObject({
          resourceId: entityId,
          changes: {
            ownerUserId: {
              old:
                previous === WORK_OBLIGATION_STATUS.UNASSIGNED
                  ? null
                  : ids.userA2,
              new: ids.userA1,
            },
          },
        });
      } finally {
        await testDb
          .delete(workspaceMembers)
          .where(eq(workspaceMembers.id, membershipId));
      }
    },
  );

  test("metadata-only updates retain status and acknowledgement while mirroring the task", async () => {
    const entityId = await seedOpenWork(WORK_OBLIGATION_STATUS.ACTIVE);
    const before =
      (await testDb.query.workObligations.findFirst({
        where: { entityId: { eq: entityId } },
      })) ?? panic("Seeded obligation must exist");
    const audits: AuditEvent[] = [];
    const recordAuditEvent: UpdateContext["recordAuditEvent"] = async (
      _tx,
      event,
    ) => {
      audits.push(...(Array.isArray(event) ? event : [event]));
    };
    expect(
      await updateWorkObligation.handler(
        asTestRaw<UpdateContext>({
          ...contextBase(ids.userA1),
          body: { workingTargetDate: "2026-05-01" },
          params: { workspaceId: ids.wsA1, entityId },
          route:
            "/v1/work-obligations/:workspaceId/:entityId" satisfies ApiRoutePath,
          recordAuditEvent,
        }),
      ),
    ).toEqual({ success: true });
    const after =
      (await testDb.query.workObligations.findFirst({
        where: { entityId: { eq: entityId } },
      })) ?? panic("Updated obligation must exist");
    expect(after).toMatchObject({
      status: WORK_OBLIGATION_STATUS.ACTIVE,
      ownerUserId: ids.userA1,
      acknowledgedAt: before.acknowledgedAt,
      acknowledgedByUserId: before.acknowledgedByUserId,
      workingTargetDate: "2026-05-01",
    });
    const task = await testDb.query.entities.findFirst({
      where: { id: { eq: entityId } },
    });
    expect(task).toMatchObject({
      status: "open",
      dueDate: "2026-05-01",
      updatedAt: after.updatedAt,
    });
    const history = await testDb.query.workObligationEvents.findMany({
      where: { obligationEntityId: { eq: entityId } },
    });
    expect(history.map((event) => event.type)).toEqual([
      "working_target_changed",
    ]);
    expect(audits).toHaveLength(1);
    expect(audits.at(0)).toMatchObject({
      resourceId: entityId,
      changes: { workingTargetDate: { old: null, new: "2026-05-01" } },
    });
  });

  test("a task from before governed work gets its obligation with its first change", async () => {
    const entityId = createSafeId<"entity">();
    taskIds.push(entityId);
    await testDb.insert(entities).values({
      id: entityId,
      workspaceId: ids.wsA1,
      kind: "task",
      name: "Older task",
      status: "open",
      createdBy: ids.userA1,
    });
    expect(
      await updateWorkObligation.handler(
        asTestRaw<UpdateContext>({
          ...contextBase(ids.userA1),
          body: { workingTargetDate: "2026-08-21" },
          params: { workspaceId: ids.wsA1, entityId },
          route:
            "/v1/work-obligations/:workspaceId/:entityId" satisfies ApiRoutePath,
        }),
      ),
    ).toEqual({ success: true });
    expect(
      await testDb.query.workObligations.findFirst({
        where: { entityId: { eq: entityId } },
        columns: { status: true, ownerUserId: true, workingTargetDate: true },
      }),
    ).toEqual({
      status: WORK_OBLIGATION_STATUS.UNASSIGNED,
      ownerUserId: null,
      workingTargetDate: "2026-08-21",
    });
  });

  test.each([
    {
      name: "a member",
      authority: sessionMemberRole("member"),
      may: "not take over",
    },
    {
      name: "an admin credential without matter management",
      authority: authorizedMemberRole({
        role: "admin",
        credential: { type: "attenuated", permissions: { entity: ["update"] } },
      }),
      may: "not take over",
    },
    {
      name: "an admin credential with matter management",
      authority: authorizedMemberRole({
        role: "admin",
        credential: {
          type: "attenuated",
          permissions: { entity: ["update"], workspace: ["update"] },
        },
      }),
      may: "take over",
    },
    {
      name: "an admin",
      authority: sessionMemberRole("admin"),
      may: "take over",
    },
  ])("$name may $may a colleague's work", async ({ authority, may }) => {
    const entityId = await seedOpenWork(WORK_OBLIGATION_STATUS.ACTIVE);
    await testDb
      .update(workObligations)
      .set({ ownerUserId: ids.userA2, acknowledgedByUserId: ids.userA2 })
      .where(eq(workObligations.entityId, entityId));

    const answer = await updateWorkObligation.handler(
      asTestRaw<UpdateContext>({
        ...contextBase(ids.userA1),
        memberRole: authority,
        body: { ownerUserId: ids.userA1, reason: "Taking this over" },
        params: { workspaceId: ids.wsA1, entityId },
        route:
          "/v1/work-obligations/:workspaceId/:entityId" satisfies ApiRoutePath,
      }),
    );
    const owner = await testDb.query.workObligations.findFirst({
      where: { entityId: { eq: entityId } },
      columns: { ownerUserId: true },
    });

    if (may === "take over") {
      expect(answer).toEqual({ success: true });
      expect(owner).toEqual({ ownerUserId: ids.userA1 });
      return;
    }
    expect(answer).toEqual({
      code: 403,
      response: {
        message:
          "Only an admin or owner can reassign work already owned by someone else",
      },
    });
    expect(owner).toEqual({ ownerUserId: ids.userA2 });
  });
});

describe("work obligation transitions", () => {
  test("acknowledgement is an idempotent fixed point", async () => {
    const entityId = await seedOpenWork();

    expect(await acknowledge(entityId, ids.userA1)).toEqual({ success: true });
    expect(await acknowledge(entityId, ids.userA1)).toEqual({ success: true });

    const events = await testDb.query.workObligationEvents.findMany({
      where: {
        obligationEntityId: { eq: entityId },
        type: { eq: "acknowledged" },
      },
    });
    expect(events).toHaveLength(1);
  });

  test("only the owner can acknowledge or complete work", async () => {
    const entityId = await seedOpenWork();

    expect(await acknowledge(entityId, ids.userA2)).toEqual({
      code: 403,
      response: {
        message: "Only the accountable owner can acknowledge this work",
      },
    });
    await acknowledge(entityId, ids.userA1);
    expect(await transition(entityId, ids.userA2, "complete")).toEqual({
      code: 403,
      response: {
        message: "Only the accountable owner can complete this work",
      },
    });
    expect(await transition(entityId, ids.userA1, "complete")).toEqual({
      success: true,
    });

    const obligation = await testDb.query.workObligations.findFirst({
      where: { entityId: { eq: entityId } },
      columns: { status: true },
    });
    const task = await testDb.query.entities.findFirst({
      where: { id: { eq: entityId } },
      columns: { status: true },
    });
    expect(obligation?.status).toBe(WORK_OBLIGATION_STATUS.COMPLETED);
    expect(task?.status).toBe("done");
  });

  test("completed work reopens for its owner and returns the task to progress", async () => {
    const entityId = await seedOpenWork(WORK_OBLIGATION_STATUS.ACTIVE);

    expect(await transition(entityId, ids.userA1, "complete")).toEqual({
      success: true,
    });
    expect(await transition(entityId, ids.userA1, "reopen")).toEqual({
      success: true,
    });

    const obligation = await testDb.query.workObligations.findFirst({
      where: { entityId: { eq: entityId } },
      columns: { status: true },
    });
    const task = await testDb.query.entities.findFirst({
      where: { id: { eq: entityId } },
      columns: { status: true },
    });
    const events = await testDb.query.workObligationEvents.findMany({
      where: {
        obligationEntityId: { eq: entityId },
        type: { eq: "reopened" },
      },
    });
    expect(obligation?.status).toBe(WORK_OBLIGATION_STATUS.ACTIVE);
    expect(task?.status).toBe("in_progress");
    expect(events).toHaveLength(1);
  });

  test.each([undefined, "   ", "  No longer needed  "])(
    "cancellation keeps optional reason %s in the lifecycle event",
    async (reason) => {
      for (const status of WORK_OBLIGATION_TRANSITIONS.cancel.from) {
        const entityId = await seedOpenWork(status);
        expect(
          await transition(entityId, ids.userA1, "cancel", {
            ...(reason === undefined ? {} : { reason }),
          }),
        ).toEqual({ success: true });

        const obligation = await testDb.query.workObligations.findFirst({
          where: { entityId: { eq: entityId } },
          columns: { status: true },
        });
        const task = await testDb.query.entities.findFirst({
          where: { id: { eq: entityId } },
          columns: { status: true },
        });
        const events = await testDb.query.workObligationEvents.findMany({
          where: {
            obligationEntityId: { eq: entityId },
            type: { eq: "cancelled" },
          },
          columns: { reason: true },
        });
        expect(obligation?.status).toBe(WORK_OBLIGATION_STATUS.CANCELLED);
        expect(task?.status).toBe("cancelled");
        expect(events).toEqual([{ reason: reason?.trim() || null }]);
      }
    },
  );

  test("cancelling the task a review gate raised rejects the gate", async () => {
    const { entityId, runId } = await seedFlowReviewWork();

    expect(
      await transition(entityId, ids.userA1, "cancel", {
        reason: "Needs another pass",
      }),
    ).toEqual({ success: true });

    const run = await testDb.query.flowRuns.findFirst({
      where: { id: { eq: runId } },
      columns: { status: true },
    });
    const step = await testDb.query.flowRunSteps.findFirst({
      where: { runId: { eq: runId }, index: { eq: 0 } },
      columns: { status: true, output: true },
    });
    const obligation = await testDb.query.workObligations.findFirst({
      where: { entityId: { eq: entityId } },
      columns: { status: true },
    });
    const task = await testDb.query.entities.findFirst({
      where: { id: { eq: entityId } },
      columns: { status: true },
    });
    expect(run?.status).toBe("cancelled");
    expect(step?.status).toBe("completed");
    expect(step?.output).toEqual({
      kind: "review-gate",
      decision: "rejected",
      userId: ids.userA1,
      note: "Needs another pass",
    });
    // The decision fulfils the review task even when it rejects the draft.
    expect(obligation?.status).toBe(WORK_OBLIGATION_STATUS.COMPLETED);
    expect(task?.status).toBe("done");
  });

  test("a gate task cannot be reopened", async () => {
    const { entityId } = await seedFlowReviewWork();

    expect(await transition(entityId, ids.userA1, "reopen")).toEqual({
      code: 409,
      response: {
        message:
          "A workflow review cannot be reopened; start the workflow again instead",
      },
    });
  });
});

/**
 * Authorization gate for automated flow runs: an automated run (schedule /
 * file-upload trigger) executes as the definition's author against a root-scoped
 * grant for its workspace, so the start path is the only place that can enforce
 * the author's access to that matter. A file-upload trigger saved with
 * `workspaceIds: null` ("all matters") matches uploads in every matter,
 * including ones the author is not a member of, so the gate must refuse to start
 * there. Driven against a real (PGlite) database so the real
 * `resolveMemberAuthorization` membership rule runs.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import {
  member,
  organization,
  organizationTwoFactorPolicy,
  user,
} from "@/api/db/auth-schema";
import {
  flowDefinitions,
  flowRuns,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { resolveMemberAuthorization } from "@/api/lib/auth";
import type { OrganizationRefusalAudit } from "@/api/lib/auth/organization-refusal-audit";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { insertAutomatedFlowRunWithinCap } from "@/api/lib/flows/automated-run-cap";
import type { FlowStep, FlowTrigger } from "@/api/lib/flows/flow-types";
import { startAutomatedFlowRun } from "@/api/lib/flows/start-automated-flow-run";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testDb: TestDatabase = await getTestDb();
const authorizationDatabase =
  asTestRaw<NonNullable<Parameters<typeof resolveMemberAuthorization>[1]>>(
    testDb,
  );
const capDatabase =
  asTestRaw<
    NonNullable<
      Parameters<typeof insertAutomatedFlowRunWithinCap>[0]["database"]
    >
  >(testDb);

type EnqueuedStep = { runId: string; stepIndex: number };
const enqueuedSteps: EnqueuedStep[] = [];
/** What each gated insert decided, in order. */
const insertOutcomes: string[] = [];

const AI_STEP: FlowStep = {
  kind: "ai",
  name: "Draft memo",
  prompt: "Draft a short legal memo.",
  includeDocuments: false,
};

// A wildcard file-upload trigger: matches uploads in every matter of the org.
const WILDCARD_UPLOAD_TRIGGER = {
  type: "file-upload",
  workspaceIds: null,
  fileExtensions: null,
} as const satisfies FlowTrigger;

describe("startAutomatedFlowRun authorization gate", () => {
  const organizationId = mintAuthProviderId<"organization">();
  const authorId = mintAuthProviderId<"user">();
  // The author is a member of this matter and a stranger to the other.
  const authorizedWorkspaceId = createSafeId<"workspace">();
  const unauthorizedWorkspaceId = createSafeId<"workspace">();
  const definitionId = createSafeId<"flowDefinition">();
  const entityId = createSafeId<"entity">();

  beforeAll(async () => {
    await testDb.insert(organization).values({
      id: organizationId,
      name: "Automated Run Authz Org",
      slug: `automated-authz-${organizationId}`,
      createdAt: new Date(),
    });
    await testDb.insert(user).values({
      id: authorId,
      name: "Flow Author",
      email: `${authorId}@test.local`,
    });
    await testDb.insert(member).values({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: authorId,
      role: "member",
      createdAt: new Date(),
    });
    await testDb.insert(workspaces).values([
      {
        id: authorizedWorkspaceId,
        organizationId,
        clientId: null,
        name: "Author matter",
        reference: "AUTHZ-OK",
      },
      {
        id: unauthorizedWorkspaceId,
        organizationId,
        clientId: null,
        name: "Restricted matter",
        reference: "AUTHZ-NO",
      },
    ]);
    await testDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId: authorizedWorkspaceId,
      userId: authorId,
    });
    await testDb.insert(flowDefinitions).values({
      id: definitionId,
      organizationId,
      name: "Wildcard upload flow",
      steps: [AI_STEP],
      trigger: WILDCARD_UPLOAD_TRIGGER,
      enabled: true,
      createdByUserId: authorId,
    });
  });

  afterAll(async () => {
    await releaseTestDb();
  });

  const runsForWorkspace = async (workspaceId: SafeId<"workspace">) =>
    await testDb
      .select({ id: flowRuns.id })
      .from(flowRuns)
      .where(eq(flowRuns.workspaceId, workspaceId));

  const refusals: OrganizationRefusalAudit[] = [];
  const startForWorkspace = async (
    workspaceId: SafeId<"workspace">,
    {
      beforeInsert = async () => {},
    }: { beforeInsert?: () => Promise<void> } = {},
  ) =>
    await startAutomatedFlowRun(
      {
        definitionId,
        organizationId,
        workspaceId,
        createdByUserId: authorId,
        triggerSource: { type: "file-upload", entityId },
        inputEntityIds: [entityId],
        logContext: { definitionId, workspaceId, trigger: "file-upload" },
      },
      {
        findDefinition: async (args) =>
          await testDb.query.flowDefinitions.findFirst({
            where: {
              id: { eq: args.definitionId },
              organizationId: { eq: args.organizationId },
            },
            columns: { id: true, name: true, steps: true, enabled: true },
          }),
        resolveAuthorization: async (args) =>
          await resolveMemberAuthorization(
            { ...args, authentication: { kind: "credential" } },
            authorizationDatabase,
          ),
        insertWithinCap: async (input) => {
          await beforeInsert();
          const result = await insertAutomatedFlowRunWithinCap({
            ...input,
            database: capDatabase,
          });
          insertOutcomes.push(result.outcome);
          return result;
        },
        enqueueStep: async ({ runId, stepIndex }) => {
          enqueuedSteps.push({ runId, stepIndex });
        },
        recordRefusal: async (refusal) => {
          refusals.push(refusal);
        },
      },
    );

  test("skips the run when the organization requires two-factor between the author's check and the insert", async () => {
    const before = (await runsForWorkspace(authorizedWorkspaceId)).length;
    // The author has no second factor: the requirement commits after the
    // author's access was read and before the run is written.
    const outcome = await startForWorkspace(authorizedWorkspaceId, {
      beforeInsert: async () => {
        await testDb
          .insert(organizationTwoFactorPolicy)
          .values({ organizationId, requirement: "required" });
      },
    });
    try {
      expect(outcome).toEqual({
        status: "skipped",
        reason: "actor_two_factor_setup_required",
      });
      expect(insertOutcomes.at(-1)).toBe("actor_refused");
      expect(await runsForWorkspace(authorizedWorkspaceId)).toHaveLength(
        before,
      );
      // The flow started the attempt, on the author's behalf: the audit
      // names the flow and its trigger, and holds the author accountable.
      expect(refusals.at(-1)).toMatchObject({
        organizationId,
        userId: authorId,
        credential: "server",
        request: null,
        execution: {
          performer: {
            type: "agent",
            id: `flow:${definitionId}`,
            name: "Wildcard upload flow",
          },
          trigger: { type: "system", source: "file-upload" },
        },
      });
    } finally {
      await testDb
        .delete(organizationTwoFactorPolicy)
        .where(eq(organizationTwoFactorPolicy.organizationId, organizationId));
    }
  });

  test("starts the run when the author can access the upload workspace", async () => {
    await startForWorkspace(authorizedWorkspaceId);

    expect(insertOutcomes.at(-1)).toBe("started");
    expect(await runsForWorkspace(authorizedWorkspaceId)).toHaveLength(1);
    expect(enqueuedSteps.some((step) => step.stepIndex === 0)).toBe(true);
  });

  test("skips the run when the wildcard trigger fires in a matter the author cannot access", async () => {
    const enqueuedBefore = enqueuedSteps.length;

    expect(await startForWorkspace(unauthorizedWorkspaceId)).toEqual({
      status: "skipped",
      reason: "actor_unauthorized",
    });

    expect(await runsForWorkspace(unauthorizedWorkspaceId)).toHaveLength(0);
    expect(enqueuedSteps).toHaveLength(enqueuedBefore);
  });

  test("skips the run after the author loses flow permission", async () => {
    const runsBefore = await runsForWorkspace(authorizedWorkspaceId);
    const enqueuedBefore = enqueuedSteps.length;
    await testDb
      .update(member)
      .set({ role: "external" })
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, authorId),
        ),
      );

    try {
      await startForWorkspace(authorizedWorkspaceId);
    } finally {
      await testDb
        .update(member)
        .set({ role: "member" })
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, authorId),
          ),
        );
    }

    expect(await runsForWorkspace(authorizedWorkspaceId)).toHaveLength(
      runsBefore.length,
    );
    expect(enqueuedSteps).toHaveLength(enqueuedBefore);
  });

  test("skips the run after its matter is archived", async () => {
    const runsBefore = await runsForWorkspace(authorizedWorkspaceId);
    const enqueuedBefore = enqueuedSteps.length;
    await testDb
      .update(workspaces)
      .set({ status: "archived" })
      .where(eq(workspaces.id, authorizedWorkspaceId));

    try {
      await startForWorkspace(authorizedWorkspaceId);
    } finally {
      await testDb
        .update(workspaces)
        .set({ status: "active" })
        .where(eq(workspaces.id, authorizedWorkspaceId));
    }

    expect(await runsForWorkspace(authorizedWorkspaceId)).toHaveLength(
      runsBefore.length,
    );
    expect(enqueuedSteps).toHaveLength(enqueuedBefore);
  });
});

import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { BYOK_DEFAULT_MODELS } from "@stll/ai-catalog";

import {
  documentReviewRuns,
  playbookDefinitions,
  playbookDefinitionVersions,
} from "@/api/db/schema";
import create from "@/api/handlers/document-reviews/create-run";
import { createDocumentReviewRunBodySchema } from "@/api/handlers/document-reviews/schemas";
import { createSafeId } from "@/api/lib/branded-types";
import * as queue from "@/api/lib/document-review/run-queue";
import {
  PLAYBOOK_VERSION_SOURCE,
  type Position,
} from "@/api/lib/workflow/playbook-positions";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  create,
  "correcting a missing playbook queues one review with the panel's confirmed positions and the approved provenance",
  async (verify, { testDb, ids }) => {
    const { orgA: organizationId, wsA1: workspaceId, userA1: userId } = ids;
    const scope = { organizationId, workspaceIds: [workspaceId], userId };
    const playbookId = createSafeId<"playbookDefinition">();
    const approvalId = createSafeId<"playbookDefinitionVersion">();
    const confirmed = {
      mode: "extract",
      sourceId: Bun.randomUUIDv7(),
      issue: "Termination notice",
      enabled: true,
      ask: {
        question: "How much notice must the tenant give before termination?",
        content: { version: 1, type: "text" },
      },
    } satisfies Position;
    const audits: string[] = [];
    const input = (id: typeof playbookId) =>
      createTestHandlerContext<Parameters<typeof create.handler>[0]>({
        workspaceId,
        params: { workspaceId },
        body: v.parse(createDocumentReviewRunBodySchema, {
          playbookId: id,
          target: { entityId: ids.entityA1, fileFieldId: ids.fileFieldA1 },
          positions: [confirmed],
          references: [],
          perspective: { type: "neutral" },
          skipped: [],
        }),
        user: { id: userId },
        session: { activeOrganizationId: organizationId },
        orgAIConfig: {
          providers: [{ provider: "openai", apiKey: "offline-provider-key" }],
          overrideModels: {
            pdf: {
              provider: "openai",
              modelId: BYOK_DEFAULT_MODELS.openai.pdf.modelId,
            },
          },
          decision: null,
        },
        getActiveWorkspaceIds: async () => [workspaceId],
        getAccessibleWorkspaces: async () => [
          { id: workspaceId, status: "active" },
        ],
        getWorkspaceAccess: async () => ({
          id: workspaceId,
          status: "active",
        }),
        safeDb: memberSafeDb(testDb, scope),
        scopedDb: memberScopedDb(testDb, scope),
        audit: (_tx, event) => {
          for (const row of Array.isArray(event) ? event : [event]) {
            audits.push(row.resourceId);
          }
        },
      });
    const enqueue = spyOn(queue, "enqueueDocumentReviewRun").mockImplementation(
      committedEnqueue(
        "enqueueDocumentReviewRun",
        async () => await Promise.resolve(),
      ),
    );
    try {
      await testDb.insert(playbookDefinitions).values({
        id: playbookId,
        organizationId,
        name: "Lease review in progress",
        positions: {
          version: 3,
          items: [{ ...confirmed, issue: "Renewal notice" }],
        },
      });
      await testDb.insert(playbookDefinitionVersions).values({
        id: approvalId,
        organizationId,
        playbookDefinitionId: playbookId,
        version: 1,
        source: PLAYBOOK_VERSION_SOURCE.APPROVAL,
        name: "Approved lease review",
        createdBy: userId,
        positions: {
          version: 3,
          items: [{ ...confirmed, issue: "Notice requirements" }],
        },
      });
      await verify({
        read: async () => ({
          runs: await testDb
            .select({
              id: documentReviewRuns.id,
              entityId: documentReviewRuns.entityId,
              fileFieldId: documentReviewRuns.fileFieldId,
              entityVersionId: documentReviewRuns.entityVersionId,
              contentSha256: documentReviewRuns.contentSha256,
              status: documentReviewRuns.status,
              executor: documentReviewRuns.executor,
              orgCapped: documentReviewRuns.orgCapped,
              total: documentReviewRuns.total,
              basis: documentReviewRuns.basis,
              requestedBy: documentReviewRuns.requestedBy,
            })
            .from(documentReviewRuns)
            .where(eq(documentReviewRuns.workspaceId, workspaceId)),
          queued: enqueue.mock.calls.map(([job]) => job),
          audits: [...audits],
        }),
        before: { runs: [], queued: [], audits: [] },
        refused: input(createSafeId<"playbookDefinition">()),
        refusal: {
          code: 404,
          response: { code: "not_found", message: "Playbook not found" },
        },
        retry: input(playbookId),
        seededIds: [],
        createdResponse: { idKey: "runId", expected: (runId) => ({ runId }) },
        created: (id) => ({
          runs: [
            {
              id,
              entityId: ids.entityA1,
              fileFieldId: ids.fileFieldA1,
              entityVersionId: ids.entityVersionA1,
              contentSha256: "a".repeat(64),
              status: "queued",
              executor: "worker",
              orgCapped: true,
              total: 1,
              requestedBy: userId,
              basis: {
                playbook: {
                  definitionId: playbookId,
                  versionId: approvalId,
                  provenance: "approved",
                  definitionSnapshot: {
                    name: "Approved lease review",
                    positions: { version: 3, items: [confirmed] },
                    scope: null,
                  },
                },
                references: [],
                perspective: { type: "neutral" },
              },
            },
          ],
          queued: [{ runId: id, workspaceId, organizationId, userId }],
          audits: [id],
        }),
      });
    } finally {
      enqueue.mockRestore();
      await testDb
        .delete(documentReviewRuns)
        .where(eq(documentReviewRuns.playbookDefinitionId, playbookId));
      await testDb
        .delete(playbookDefinitions)
        .where(eq(playbookDefinitions.id, playbookId));
    }
  },
);

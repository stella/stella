import { panic, Result } from "better-result";
import { expect } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { BYOK_DEFAULT_MODELS } from "@stll/ai-catalog";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  documentReviewRuns,
  entities,
  entityVersions,
  fields,
  playbookDefinitions,
  playbookDefinitionVersions,
  properties,
} from "@/api/db/schema";
import { runRegistryReadTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import type { StoredReviewFix } from "@/api/lib/document-review/contract";
import {
  buildDocumentReviewFindingRow,
  writeReviewFindingBatch,
} from "@/api/lib/document-review/finding-write";
import { REVIEW_FIX_STAGING } from "@/api/lib/document-review/review-suggestion-staging";
import { DOCUMENT_REVIEW_RUN_EXECUTOR } from "@/api/lib/document-review/run-contract";
import { finalizeReviewRun } from "@/api/lib/document-review/run-finalize";
import { buildGroundedReviewFix } from "@/api/lib/grounded-review-fix";
import {
  PLAYBOOK_VERSION_SOURCE,
  type PositionSeverity,
} from "@/api/lib/workflow/playbook-positions";
import type { GradedPosition } from "@/api/lib/workflow/position-runtime";
import { startDocumentReviewDefinition } from "@/api/mcp/document-review-tools";
import type { handleMcpToolCall as dispatchMcpToolCall } from "@/api/mcp/tools";
import { actionAdmissionErrorFor } from "@/api/tests/helpers/action-admission-error";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { testModelActionAdmitter } from "@/api/tests/helpers/model-dispatch-admission";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

const position = (
  issue: string,
  severity: PositionSeverity,
): GradedPosition => ({
  mode: "graded",
  sourceId: Bun.randomUUIDv7(),
  issue,
  severity,
  standard: {
    source: "tiers",
    tiers: {
      acceptable: {
        rules: [],
        ideal: { source: "inline", text: "Thirty days' written notice." },
      },
      fallback: { entries: [] },
      notAcceptable: { rules: [] },
    },
  },
  ask: {
    mode: "manual",
    question: `What is the notice period for ${issue}?`,
    content: { version: 1, type: "text" },
  },
  enabled: true,
});

const payload = (
  response: Awaited<ReturnType<typeof dispatchMcpToolCall>>,
): unknown => {
  const part = response.content.at(0);
  if (part?.type !== "text") {
    return panic("Missing tool result");
  }
  return JSON.parse(part.text);
};

export const exerciseDocumentReviewTools = async (
  handleMcpToolCall: typeof dispatchMcpToolCall,
) => {
  const db = await getTestDb();
  try {
    const ids = createTestIds();
    await setupRlsTestData(db, ids);
    const scope = {
      organizationId: ids.orgA,
      workspaceIds: [ids.wsA1, ids.wsA2],
      userId: ids.userA1,
    };
    const sibling = createSafeId<"entity">();
    const versionId = createSafeId<"entityVersion">();
    await db.insert(entities).values({
      id: sibling,
      workspaceId: ids.wsA1,
      kind: "document",
      name: "Lease renewal",
    });
    await db
      .insert(entityVersions)
      .values({ id: versionId, workspaceId: ids.wsA1, entityId: sibling });
    await db
      .update(entities)
      .set({ currentVersionId: versionId })
      .where(eq(entities.id, sibling));
    await db.insert(fields).values({
      id: createSafeId<"field">(),
      workspaceId: ids.wsA1,
      propertyId: ids.filePropertyA1,
      entityVersionId: versionId,
      content: {
        version: 1,
        type: "file",
        id: Bun.randomUUIDv7(),
        fileName: "Lease renewal.docx",
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: 1024,
        encrypted: false,
        sha256Hex: "c".repeat(64),
        pdfFileId: null,
      },
    });
    const definitionId = createSafeId<"playbookDefinition">();
    const approvalId = createSafeId<"playbookDefinitionVersion">();
    const low = position("Renewal", "low");
    const high = position("Termination", "high");
    const urgent = position("Assignment", "high");
    const enabled = [low, high, urgent];
    await db.insert(playbookDefinitions).values({
      id: definitionId,
      organizationId: ids.orgA,
      name: "Amended checklist",
      positions: { version: 3, items: [position("Extension", "medium")] },
    });
    await db.insert(playbookDefinitionVersions).values({
      id: approvalId,
      organizationId: ids.orgA,
      playbookDefinitionId: definitionId,
      version: 1,
      source: PLAYBOOK_VERSION_SOURCE.APPROVAL,
      name: "Notice periods",
      positions: {
        version: 3,
        items: [
          ...enabled,
          { ...position("Break clause", "blocker"), enabled: false },
        ],
      },
      createdBy: ids.userA1,
    });
    const enqueued: SafeId<"documentReviewRun">[] = [];
    const context = authorizedMcpContextForTest({
      accessibleWorkspaceIds: scope.workspaceIds,
      accessibleWorkspaceIdSet: new Set(scope.workspaceIds),
      accessibleWorkspaceStatusById: new Map([
        [ids.wsA1, "active"],
        [ids.wsA2, "active"],
      ]),
      accessibleWorkspaces: [],
      grantedScopes: [],
      memberRole: "owner",
      organizationId: ids.orgA,
      userId: ids.userA1,
      userEmail: "counsel@example.test",
      safeDb: memberSafeDb(db, scope),
      scopedDb: memberScopedDb(db, scope),
      recordAuditEvent: createBackgroundAuditRecorder({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        execution: {
          performer: { type: "user", id: ids.userA1 },
          trigger: { type: "direct" },
        },
      }),
      testDependencies: {
        loadOrgAIConfig: async () =>
          Result.ok({
            providers: [{ provider: "openai", apiKey: "offline-provider-key" }],
            overrideModels: {
              pdf: {
                provider: "openai",
                modelId: BYOK_DEFAULT_MODELS.openai.pdf.modelId,
              },
            },
            decision: null,
          } satisfies OrgAIConfig),
        admitDocumentReview: testModelActionAdmitter(
          ids.orgA,
          "document-reviews.start",
        ),
        enqueueDocumentReviewRun: async ({ runId }) => {
          enqueued.push(runId);
        },
      },
    });
    const args = {
      matter_id: ids.wsA1,
      document_id: ids.entityA1,
      playbook_id: definitionId,
    };
    const start = async () =>
      await handleMcpToolCall({
        mode: "advanced",
        args,
        context,
        toolName: "run_document_review",
      });
    const runs = () =>
      db
        .select()
        .from(documentReviewRuns)
        .where(eq(documentReviewRuns.workspaceId, ids.wsA1));
    const columns = () =>
      db
        .select({ id: properties.id })
        .from(properties)
        .where(eq(properties.workspaceId, ids.wsA1))
        .orderBy(properties.id);
    const before = await columns();
    expect(
      v.safeParse(startDocumentReviewDefinition.inputSchemaSource, {
        ...args,
        confirmed_units: 20_000,
      }).success,
    ).toBe(false);
    const unconfigured = await handleMcpToolCall({
      mode: "advanced",
      args,
      context: {
        ...context,
        testDependencies: {
          ...context.testDependencies,
          loadOrgAIConfig: async () =>
            Result.ok({ providers: [], overrideModels: null, decision: null }),
        },
      },
      toolName: "run_document_review",
    });
    expect(payload(unconfigured)).toMatchObject({
      error: {
        code: "permission_denied",
      },
    });
    expect(JSON.stringify(payload(unconfigured))).toContain("pdf");
    const budgetRefusal = await handleMcpToolCall({
      mode: "advanced",
      args,
      context: {
        ...context,
        testDependencies: {
          ...context.testDependencies,
          admitDocumentReview: async () =>
            Result.err(
              actionAdmissionErrorFor(
                "daily_exhausted",
                "Daily review budget exhausted",
              ),
            ),
        },
      },
      toolName: "run_document_review",
    });
    expect(payload(budgetRefusal)).toMatchObject({
      error: { code: "action_period_exhausted", retryable: false },
    });
    for (const refused of [
      await handleMcpToolCall({
        mode: "advanced",
        args,
        context: {
          ...context,
          accessibleWorkspaceStatusById: new Map([[ids.wsA1, "archived"]]),
        },
        toolName: "run_document_review",
      }),
      await handleMcpToolCall({
        mode: "advanced",
        args,
        context: {
          ...context,
          credentialPermissions: { workspace: ["read"], playbook: ["apply"] },
        },
        toolName: "run_document_review",
      }),
      await handleMcpToolCall({
        mode: "advanced",
        args: { ...args, matter_id: ids.wsA2 },
        context,
        toolName: "run_document_review",
      }),
    ]) {
      expect(refused.isError).toBe(true);
    }
    expect(await runs()).toEqual([]);
    expect(enqueued).toEqual([]);

    const response = await start();
    const runId = enqueued.at(0);
    expect(payload(response)).toEqual({
      matterId: ids.wsA1,
      documentId: ids.entityA1,
      playbookId: definitionId,
      runId,
    });
    if (!runId) {
      panic("No review work queued");
    }
    expect(payload(await start())).toMatchObject({
      error: { code: "conflict" },
    });
    expect(enqueued).toEqual([runId]);
    expect(await columns()).toEqual(before);
    expect(await runs()).toMatchObject([
      {
        id: runId,
        entityId: ids.entityA1,
        fileFieldId: ids.fileFieldA1,
        entityVersionId: ids.entityVersionA1,
        contentSha256: "a".repeat(64),
        status: "queued",
        executor: "worker",
        orgCapped: true,
        total: 3,
        basis: {
          perspective: { type: "neutral" },
          references: [],
          playbook: {
            versionId: approvalId,
            provenance: "approved",
            definitionSnapshot: {
              name: "Notice periods",
              positions: { version: 3, items: enabled },
            },
          },
        },
      },
    ]);
    const read = async (documentId: SafeId<"entity">) =>
      await handleMcpToolCall({
        mode: "advanced",
        args: { matter_id: ids.wsA1, document_id: documentId, run_id: runId },
        context,
        toolName: "read_document_review",
      });
    expect(payload(await read(ids.entityA1))).toMatchObject({
      status: "queued",
      total: 3,
      completed: 0,
      findings: [],
    });
    const citations = [
      { blockId: "para-4", text: "4.1 Give notice within ten days." },
      { blockId: "para-5", text: "4.2 Deliver by post." },
    ];
    const grouped = buildGroundedReviewFix({
      delta: { kind: "language" },
      proposedText:
        "4.1 Give notice within thirty days.\n4.2 Deliver by email.",
      supportingEvidenceVerified: true,
      deviatingBlockId: null,
      targetAnchors: citations.map((citation) => ({
        ...citation,
        blockContentHash: "a".repeat(32),
      })),
      targetLanguage: "EN-GB",
    });
    expect(grouped?.kind).toBe("replaceParagraphs");
    const paragraph = {
      kind: "replaceBlock",
      blockId: "para-4",
      text: "4.1 Give notice within thirty days.",
    } as const;
    const single = {
      kind: "replaceInBlock",
      blockId: "para-4",
      find: "ten days",
      replace: "thirty days",
    } as const;
    const fixFor = (item: GradedPosition) => {
      switch (item.sourceId) {
        case high.sourceId:
          return grouped;
        case urgent.sourceId:
          return { ...paragraph, blockContentHash: "a".repeat(32) };
        default:
          return single;
      }
    };
    const write = memberScopedDb(db, scope);
    await write(async (tx) => {
      await tx
        .update(documentReviewRuns)
        .set({ status: "running", startedAt: new Date() })
        .where(eq(documentReviewRuns.id, runId));
    });
    const run = {
      workspaceId: ids.wsA1,
      runId,
      executor: DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER,
    } as const;
    // Deliver model results out of order through the worker's persistence path.
    for (const item of [low, urgent, high]) {
      const row = buildDocumentReviewFindingRow({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        runId,
        entityId: ids.entityA1,
        fileFieldId: ids.fileFieldA1,
        entityVersionId: ids.entityVersionA1,
        positionId: item.sourceId,
        positionTitle: item.issue,
        payload: {
          finding: {
            issue: item.issue,
            positionId: item.sourceId,
            severity: item.severity,
            standardSource: "tiers",
            verdict: "deviation",
            delta: { kind: "language" },
            extracted: { value: "10", text: "ten days" },
            rationale: "Only ten days are allowed.",
            recommendation: "Extend notice.",
            fix: fixFor(item),
            citations:
              item.sourceId === urgent.sourceId
                ? citations.slice(0, 1)
                : citations,
          },
        },
      });
      await write(
        async (tx) =>
          await writeReviewFindingBatch({ ...run, tx, rows: [row] }),
      );
    }
    expect(payload(await read(ids.entityA1))).toMatchObject({
      status: "running",
      completed: 3,
    });
    const result = await write(
      async (tx) =>
        await finalizeReviewRun({
          ...run,
          tx,
          entityId: ids.entityA1,
          fileFieldId: ids.fileFieldA1,
          expectedFindingCount: 3,
          fixStaging: {
            type: REVIEW_FIX_STAGING.stage,
            sourceDataWorkspaceIds: [],
          },
        }),
    );
    expect(result).toMatchObject({ type: "completed", committed: 3 });
    expect(
      payload(
        await handleMcpToolCall({
          mode: "advanced",
          args: {
            matter_id: ids.wsA2,
            document_id: ids.entityA1,
            run_id: runId,
          },
          context,
          toolName: "read_document_review",
        }),
      ),
    ).toMatchObject({ error: { code: "not_found" } });
    expect(payload(await read(sibling))).toMatchObject({
      error: { code: "not_found" },
    });
    const reportedFixes = new Map<string, StoredReviewFix>([
      [
        high.sourceId,
        {
          kind: "replaceParagraphs",
          replacements: [
            {
              blockId: "para-4",
              find: "4.1 Give notice within ten days.",
              replace: "4.1 Give notice within thirty days.",
            },
            {
              blockId: "para-5",
              find: "4.2 Deliver by post.",
              replace: "4.2 Deliver by email.",
            },
          ],
        },
      ],
      [urgent.sourceId, paragraph],
    ]);
    const expectedReview = {
      runId,
      status: "completed",
      playbookProvenance: "approved",
      errorCode: null,
      total: 3,
      completed: 3,
      findings: [high, urgent, low].map((item) => ({
        positionId: item.sourceId,
        positionTitle: item.issue,
        severity: item.severity,
        verdict: "deviation",
        extracted: { value: "10", text: "ten days" },
        rationale: "Only ten days are allowed.",
        recommendation: "Extend notice.",
        fix: reportedFixes.get(item.sourceId) ?? single,
      })),
    };
    expect(payload(await read(ids.entityA1))).toEqual({
      ...expectedReview,
      matterId: ids.wsA1,
      documentId: ids.entityA1,
    });

    const refRegistry = createChatRefRegistry();
    const matterId = refRegistry.toMatterRef(ids.wsA1);
    const documentId = refRegistry.toEntityRef({
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
    });
    const chat = await runRegistryReadTool({
      toolName: "read_document_review",
      args: { matter_id: matterId, document_id: documentId, run_id: runId },
      context,
      refRegistry,
    });
    expect(chat).toEqual(
      Result.ok({ ...expectedReview, matterId, documentId }),
    );

    const draftId = createSafeId<"playbookDefinition">();
    const draftPosition = position("Early renewal", "low");
    await db.insert(playbookDefinitions).values({
      id: draftId,
      organizationId: ids.orgA,
      name: "Renewal review",
      positions: { version: 3, items: [draftPosition] },
    });
    const draft = await handleMcpToolCall({
      mode: "advanced",
      args: { ...args, playbook_id: draftId },
      context,
      toolName: "run_document_review",
    });
    const draftRunId = enqueued.at(1);
    if (!draftRunId) {
      panic("No draft work queued");
    }
    expect(payload(draft)).toMatchObject({
      runId: draftRunId,
      playbookId: draftId,
    });
    expect(
      (await runs()).find((row) => row.id === draftRunId)?.basis.playbook,
    ).toMatchObject({
      provenance: "draft",
      versionId: null,
      definitionId: draftId,
      definitionSnapshot: { positions: { version: 3, items: [draftPosition] } },
    });
    expect(
      payload(
        await handleMcpToolCall({
          mode: "advanced",
          args: {
            matter_id: ids.wsA1,
            document_id: ids.entityA1,
            run_id: draftRunId,
          },
          context,
          toolName: "read_document_review",
        }),
      ),
    ).toMatchObject({
      status: "queued",
      total: 1,
      playbookProvenance: "draft",
    });
  } finally {
    await releaseTestDb();
  }
};

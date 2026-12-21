import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import { BYOK_DEFAULT_MODELS } from "@stll/ai-catalog";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  documentReviewRuns,
  fields,
  playbookDefinitions,
  properties,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import {
  buildDocumentReviewFindingRow,
  writeReviewFindingBatch,
} from "@/api/lib/document-review/finding-write";
import { resolvePlaybookPin } from "@/api/lib/document-review/resolve-playbook-pin";
import { DOCUMENT_REVIEW_RUN_EXECUTOR } from "@/api/lib/document-review/run-contract";
import type { PositionSeverity } from "@/api/lib/workflow/playbook-positions";
import type { GradedPosition } from "@/api/lib/workflow/position-runtime";
import {
  handleReadDocumentReviewTool,
  handleStartDocumentReviewTool,
  readDocumentReviewDefinition,
  startDocumentReviewDefinition,
} from "@/api/mcp/document-review-tools";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { mcpToolArgs } from "@/api/tests/helpers/mcp-tool-args";
import { testModelActionAdmitter } from "@/api/tests/helpers/model-dispatch-admission";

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

type Measurement = {
  statements: number;
  transactionRoundTrips: number;
  responseBytes: number;
  rows: number;
};

export const measureDocumentReview = async (
  tool: "read_document_review" | "run_document_review",
  size: number,
  databaseUrl: string,
) => {
  let measured: Measurement | undefined;
  await withEntityWorkflow(
    databaseUrl,
    async ({
      workspaceId,
      userId,
      organizationId,
      scopedDb,
      database,
      target,
    }) => {
      const enqueued: SafeId<"documentReviewRun">[] = [];
      const context = authorizedMcpContextForTest({
        accessibleWorkspaceIds: [workspaceId],
        accessibleWorkspaceIdSet: new Set([workspaceId]),
        accessibleWorkspaceStatusById: new Map([[workspaceId, "active"]]),
        accessibleWorkspaces: [],
        grantedScopes: [],
        memberRole: "owner",
        organizationId,
        userId,
        userEmail: "counsel@example.test",
        safeDb: createSafeDb(database, [workspaceId], organizationId, userId),
        scopedDb,
        recordAuditEvent: createBackgroundAuditRecorder({
          organizationId,
          workspaceId,
          userId,
          execution: {
            performer: { type: "user", id: userId },
            trigger: { type: "direct" },
          },
        }),
        testDependencies: {
          loadOrgAIConfig: async () =>
            await Promise.resolve(
              Result.ok({
                providers: [
                  { provider: "openai", apiKey: "offline-provider-key" },
                ],
                overrideModels: {
                  pdf: {
                    provider: "openai",
                    modelId: BYOK_DEFAULT_MODELS.openai.pdf.modelId,
                  },
                },
                decision: null,
              } satisfies OrgAIConfig),
            ),
          admitDocumentReview: testModelActionAdmitter(
            organizationId,
            "document-reviews.start",
          ),
          enqueueDocumentReviewRun: async ({ runId }) => {
            await Promise.resolve();
            enqueued.push(runId);
          },
        },
      });

      const item = position("Termination", "high");
      const definition = {
        id: createSafeId<"playbookDefinition">(),
        organizationId,
        name: "Lease checklist",
        scope: null,
        positions: { version: 3 as const, items: [item] },
      };
      const playbook = resolvePlaybookPin({
        definition,
        latestApprovedVersion: null,
      });
      const propertyId = createSafeId<"property">();
      const fileFieldId = createSafeId<"field">();
      const entityId = target.id;
      const entityVersionId = target.currentVersionId;
      const contentSha256 = "a".repeat(64);
      const source = {
        organizationId,
        workspaceId,
        entityId,
        entityVersionId,
        fileFieldId,
      };
      const history = Array.from({ length: size }, () =>
        createSafeId<"documentReviewRun">(),
      );
      const runId = history.at(-1) ?? panic("Expected review history");
      await scopedDb(async (tx) => {
        await tx.insert(properties).values({
          id: propertyId,
          workspaceId,
          name: "Source",
          content: { type: "file", version: 1 },
          tool: { type: "manual-input", version: 1 },
          status: "fresh",
        });
        await tx.insert(fields).values({
          id: fileFieldId,
          workspaceId,
          propertyId,
          entityVersionId,
          content: {
            version: 1,
            type: "file",
            id: Bun.randomUUIDv7(),
            fileName: "Lease.docx",
            mimeType: DOCX_MIME_TYPE,
            sizeBytes: 1024,
            encrypted: false,
            sha256Hex: contentSha256,
            pdfFileId: null,
          },
        });
        await tx.insert(playbookDefinitions).values(definition);
        await tx.insert(documentReviewRuns).values(
          history.map((id) => ({
            ...source,
            id,
            contentSha256,
            playbookDefinitionId: definition.id,
            requestedBy: userId,
            basis: {
              playbook,
              references: [],
              perspective: { type: "neutral" as const },
            },
            status: "completed" as const,
            total: 1,
            completed: 1,
          })),
        );
        for (const id of history) {
          await writeReviewFindingBatch({
            tx,
            workspaceId,
            runId: id,
            executor: DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER,
            rows: [
              buildDocumentReviewFindingRow({
                ...source,
                runId: id,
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
                    fix: null,
                    citations: [],
                  },
                },
              }),
            ],
          });
        }
      });
      const args = { matter_id: workspaceId, document_id: entityId };
      measured = await runWithMeasuredQueryCounter(async (counter) => {
        const result =
          tool === "read_document_review"
            ? await handleReadDocumentReviewTool({
                args: mcpToolArgs(readDocumentReviewDefinition, {
                  ...args,
                  run_id: runId,
                }),
                context,
              })
            : await handleStartDocumentReviewTool({
                args: mcpToolArgs(startDocumentReviewDefinition, {
                  ...args,
                  playbook_id: definition.id,
                }),
                context,
              });
        ok(
          "status" in result && result.status === "success",
          "Expected successful document review tool result",
        );
        const { data } = result;
        if ("findings" in data) {
          deepStrictEqual(data.runId, runId);
          deepStrictEqual(
            data.findings.map((finding) => finding.positionId),
            [item.sourceId],
          );
        } else {
          deepStrictEqual(data, {
            runId: enqueued.at(0),
            documentId: entityId,
            matterId: workspaceId,
            playbookId: definition.id,
          });
          deepStrictEqual(enqueued, [data.runId]);
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(data)),
          rows: 1,
        };
      });
      if (tool === "run_document_review") {
        const id = enqueued.at(0) ?? panic("Expected a queued review");
        deepStrictEqual(
          await scopedDb(
            async (tx) =>
              await tx
                .select({
                  entityId: documentReviewRuns.entityId,
                  status: documentReviewRuns.status,
                })
                .from(documentReviewRuns)
                .where(eq(documentReviewRuns.id, id)),
          ),
          [{ entityId, status: "queued" }],
        );
      }
    },
  );
  return measured ?? panic("Review measurement missing");
};

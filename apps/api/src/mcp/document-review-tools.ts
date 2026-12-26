import { panic, Result } from "better-result";
import * as v from "valibot";

import { compareReviewFindingOrder } from "@stll/api-contract/document-review-order";
import type { PermissionInput } from "@stll/permissions";

import { startDocumentReview } from "@/api/handlers/document-reviews/create-run";
import { loadOrgAIConfig } from "@/api/lib/ai-config-loader";
import {
  READ_DOCUMENT_REVIEW_PROJECTION,
  START_DOCUMENT_REVIEW_PROJECTION,
} from "@/api/lib/chat/document-review-projections";
import type { StoredReviewFix } from "@/api/lib/document-review/contract";
import { readDocumentReviewRunDetail } from "@/api/lib/document-review/read-run-detail";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { projectionPayload } from "@/api/lib/projection-totality";
import {
  createModelActionAdmitter,
  modelActionRefusal,
} from "@/api/lib/rate-limit/model-action-admission";
import {
  brandPersistedDocumentReviewRunId,
  brandPersistedEntityId,
  brandPersistedPlaybookDefinitionId,
} from "@/api/lib/safe-id-boundaries";
import {
  hasEffectiveAuthority,
  mcpMemberAuthority,
} from "@/api/mcp/effective-authority";
import { nullAsAbsent, uuidInputSchema } from "@/api/mcp/input-schemas";
import type { TypedMcpToolHandler } from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  ensureActiveWorkspace,
  ensureWorkspaceAccess,
  errorResult,
  internalFailureResult,
  notFoundResult,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import { defineValibotMcpTool } from "@/api/mcp/valibot-tool-definition";

const target = {
  matter_id: uuidInputSchema("Matter containing the document."),
  document_id: uuidInputSchema("One DOCX document in this matter."),
};
const startArgs = nullAsAbsent(
  v.strictObject({
    ...target,
    playbook_id: uuidInputSchema("Playbook ID from list_playbooks."),
  }),
);
const readArgs = nullAsAbsent(
  v.strictObject({
    ...target,
    run_id: uuidInputSchema("runId from run_document_review."),
  }),
);

const startPermissions = {
  workspace: ["read"],
  entity: ["update"],
  playbook: ["apply"],
} as const satisfies PermissionInput;
const readPermissions = {
  workspace: ["read"],
} as const satisfies PermissionInput;

export const startDocumentReviewDefinition = defineValibotMcpTool({
  consumesServices: true,
  name: "run_document_review",
  description:
    "Review one DOCX against a playbook, as in the document review panel. Uses enabled positions from the latest approval, or the draft if never approved. Does not edit the file or create matter columns. Pass matter_id, document_id and playbook_id. Poll read_document_review using the returned runId and the same matter and document.",
  inputSchema: startArgs,
  annotations: {
    title: "Start document review",
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
    readOnlyHint: false,
  },
  nonDestructiveReason:
    "Creates a review run without changing document contents.",
  access: "write",
  accountAccess: "sandbox",
  permissions: { type: "all", permissions: startPermissions },
  anonymized: { exposure: "excluded", reason: "write" },
  scope: "stella:knowledge_write",
});

export const readDocumentReviewDefinition = defineValibotMcpTool({
  consumesServices: false,
  name: "read_document_review",
  description:
    "Read status and findings of a single-document review by matter_id, document_id and run_id. Findings are ordered by severity. While queued or running they are incomplete. Only completed indicates a finished review. Fixes are suggestions.",
  inputSchema: readArgs,
  annotations: {
    title: "Read document review",
    destructiveHint: false,
    openWorldHint: false,
    readOnlyHint: true,
  },
  access: "read",
  readClass: "tenant",
  permissions: { type: "all", permissions: readPermissions },
  anonymized: { exposure: "excluded", reason: "dynamic_tenant_payload" },
  scope: "stella:read",
});

export const handleStartDocumentReviewTool: TypedMcpToolHandler<
  v.InferInput<typeof START_DOCUMENT_REVIEW_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, startPermissions)) {
    return errorResult("Forbidden");
  }
  const parsed = v.safeParse(startArgs, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const workspaceId = ensureActiveWorkspace({
    context,
    workspaceId: parsed.output.matter_id,
  });
  if (typeof workspaceId !== "string") {
    return workspaceId;
  }
  const { organizationId, userId, testDependencies } = context;
  const documentId = brandPersistedEntityId(parsed.output.document_id);
  const playbookId = brandPersistedPlaybookDefinitionId(
    parsed.output.playbook_id,
  );
  const reader = { organizationId, userId };
  const config = await (testDependencies?.loadOrgAIConfig?.(reader) ??
    context.scopedDb(async (tx) => await loadOrgAIConfig(tx, reader)));
  if (Result.isError(config)) {
    return internalFailureResult(
      config.error,
      "mcp.startDocumentReview.config",
    );
  }
  const admit =
    testDependencies?.admitDocumentReview ??
    createModelActionAdmitter({
      organizationId,
      userId,
      organizationStateDb: context.scopedDb,
      actionKind: "document-reviews.start",
    });
  const admitted = await admit(
    async ({ admission }) =>
      await Result.gen(() =>
        startDocumentReview({
          request: { type: "playbook", documentId, playbookId },
          userId,
          organizationId,
          workspaceId,
          memberRole: mcpMemberAuthority(context),
          orgAIConfig: config.value,
          modelAdmission: admission,
          safeDb: context.safeDb,
          recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
          ...(testDependencies?.enqueueDocumentReviewRun !== undefined
            ? { enqueue: testDependencies.enqueueDocumentReviewRun }
            : {}),
        }),
      ),
  );
  if (Result.isError(admitted)) {
    return internalFailureResult(
      modelActionRefusal(admitted.error),
      "mcp.startDocumentReview.admission",
    );
  }
  const started = admitted.value;
  if (Result.isError(started)) {
    if (HandlerError.is(started.error) && started.error.status === 428) {
      return structuredErrorResult({
        code: "confirmation_required",
        message: started.error.message,
        hint: "Ask the user to confirm this review in the document review panel. Do not retry or run a matter-wide review.",
      });
    }
    return internalFailureResult(
      started.error,
      "mcp.startDocumentReview.start",
    );
  }
  return toolDataResult(
    projectionPayload(START_DOCUMENT_REVIEW_PROJECTION, {
      matterId: workspaceId,
      documentId,
      playbookId,
      runId: started.value.runId,
    }),
  );
};

/** The change a fix proposes. The hash guarding a whole-paragraph fix belongs
 *  to the staged suggestion and says nothing to a reader of the review. */
const readableFix = (fix: StoredReviewFix) => {
  switch (fix.kind) {
    case "replaceParagraphs":
      return { kind: fix.kind, replacements: [...fix.replacements] };
    case "replaceBlock":
      return { kind: fix.kind, blockId: fix.blockId, text: fix.text };
    case "replaceInBlock":
    case "insertAfterBlock":
      return fix;
    default:
      fix satisfies never;
      return panic(`Unhandled fix: ${String(fix)}`);
  }
};

export const handleReadDocumentReviewTool: TypedMcpToolHandler<
  v.InferInput<typeof READ_DOCUMENT_REVIEW_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, readPermissions)) {
    return errorResult("Forbidden");
  }
  const parsed = v.safeParse(readArgs, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const workspaceId = ensureWorkspaceAccess({
    context,
    workspaceId: parsed.output.matter_id,
  });
  if (!workspaceId) {
    return notFoundResult("Matter not found or not accessible");
  }
  const documentId = brandPersistedEntityId(parsed.output.document_id);
  const result = await Result.gen(async function* () {
    return Result.ok(
      yield* readDocumentReviewRunDetail({
        safeDb: context.safeDb,
        organizationId: context.organizationId,
        workspaceId,
        workerDocumentId: documentId,
        runId: brandPersistedDocumentReviewRunId(parsed.output.run_id),
        userId: context.userId,
      }),
    );
  });
  if (Result.isError(result)) {
    return internalFailureResult(result.error, "mcp.readDocumentReview.read");
  }
  if (result.value === null) {
    return notFoundResult("Review run not found for this document");
  }
  const { run, findings } = result.value;
  const positions = run.basis.playbook.definitionSnapshot.positions.items;
  const order = new Map(
    positions.map((position, index) => [position.sourceId, index]),
  );
  return toolDataResult(
    projectionPayload(READ_DOCUMENT_REVIEW_PROJECTION, {
      matterId: workspaceId,
      documentId,
      runId: run.id,
      status: run.status,
      playbookProvenance: run.basis.playbook.provenance,
      errorCode: run.errorCode,
      completed: run.completed,
      total: run.total,
      findings: findings
        .map(({ positionId, positionTitle, payload: { finding } }) => ({
          finding,
          positionId,
          positionTitle,
          order: order.get(positionId) ?? positions.length,
        }))
        .toSorted(compareReviewFindingOrder)
        .map(({ positionId, positionTitle, finding }) => ({
          positionId,
          positionTitle,
          severity: finding.severity,
          verdict: finding.verdict,
          extracted: finding.extracted,
          rationale:
            finding.rationale ??
            (finding.explanation?.type === "comparison"
              ? finding.explanation.text
              : null),
          recommendation: finding.recommendation ?? null,
          fix: finding.fix === null ? null : readableFix(finding.fix),
        })),
    }),
  );
};

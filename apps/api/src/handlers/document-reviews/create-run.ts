/**
 * Start a durable document review.
 *
 * Everything the run will be judged by is pinned here, before any model call:
 * the target document's version and content hash, each reference's version and
 * hash, and the confirmed position list. When the reviewer picked a playbook,
 * the pin records which one and whether it was approved; when the positions
 * were proposed for this run alone, the pin is ephemeral and carries no
 * definition. Either way the worker executes from the row alone, so the result
 * stays intelligible after the playbook, the references, or the document move
 * on.
 */

import { panic, Result, UnhandledException } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import type * as v from "valibot";

import {
  API_VALIDATION_ERROR_CODE,
  DOCUMENT_REVIEW_LIMITS,
} from "@stll/api-contract";

import type { SafeDb } from "@/api/db/safe-db-types";
import { documentReviewRuns } from "@/api/db/schema";
import { resolveReviewSelection } from "@/api/handlers/document-reviews/review-selection";
import { createDocumentReviewRunBodySchema } from "@/api/handlers/document-reviews/schemas";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { memberAIAccessError } from "@/api/lib/ai-config-response";
import type {
  SafeHandlerGenerator,
  WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import {
  ACCOUNT_ACCESS,
  authorizeHandlerRunSize,
  configuredModelAdmission,
  createSafeHandler,
} from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { workspaceParams } from "@/api/lib/custom-schema";
import { loadLatestApprovedVersion } from "@/api/lib/document-review/approved-playbook-versions";
import {
  readableReferencePassageIds,
  referencePassageIds,
} from "@/api/lib/document-review/reference-passages";
import { resolvePlaybookPin } from "@/api/lib/document-review/resolve-playbook-pin";
import {
  DOCUMENT_REVIEW_RUN_ACTIVE_STATUSES,
  DOCUMENT_REVIEW_RUN_EXECUTOR,
  PLAYBOOK_PIN_PROVENANCE,
} from "@/api/lib/document-review/run-contract";
import type {
  DocumentReviewRunBasis,
  PinnedPlaybook,
  PinnedReference,
} from "@/api/lib/document-review/run-contract";
import { planReviewRun } from "@/api/lib/document-review/run-plan";
import { enqueueDocumentReviewRun } from "@/api/lib/document-review/run-queue";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { getTanStackTextModelInfoForTask } from "@/api/lib/tanstack-ai-models";
import {
  libraryUseOperationKey,
  recordLibraryUsesAfterCommit,
} from "@/api/lib/templates/library-usage/record";
import {
  ModelRunCapError,
  modelRunCapRefusal,
  startModelRun,
} from "@/api/lib/usage/model-run-caps/caps";
import { estimateDocumentRunUnits } from "@/api/lib/usage/run-estimate";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import { findDuplicatePositionSourceId } from "@/api/lib/workflow/playbook-positions-validation";
import { selectEnabledPositions } from "@/api/lib/workflow/position-runtime";

/**
 * The pin for a position list that was never saved as a playbook. The
 * positions are still pinned by value, exactly as an approved snapshot is, so
 * the run reads the same way; what it lacks is a definition to be newer than
 * it, which `provenance` says outright rather than leaving to a null check.
 */
const EPHEMERAL_PLAYBOOK_NAME = "Positions confirmed for this review";

const ephemeralPin = (positions: readonly Position[]): PinnedPlaybook => ({
  definitionId: null,
  versionId: null,
  provenance: PLAYBOOK_PIN_PROVENANCE.EPHEMERAL,
  definitionSnapshot: {
    name: EPHEMERAL_PLAYBOOK_NAME,
    positions: { version: 3, items: [...positions] },
    // No playbook, so no scope: the run reviews the document the reviewer
    // picked, and nothing gates it by document type.
    scope: null,
  },
});

type ReviewRequest =
  | {
      type: "confirmed";
      selection: v.InferOutput<typeof createDocumentReviewRunBodySchema>;
    }
  | {
      type: "playbook";
      documentId: SafeId<"entity">;
      playbookId: SafeId<"playbookDefinition">;
    };

type StartDocumentReviewArgs = {
  request: ReviewRequest;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  memberRole: AuthorizedMemberRole;
  orgAIConfig: OrgAIConfig | null;
  modelAdmission: ModelDispatchAdmission;
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
  enqueue?: typeof enqueueDocumentReviewRun;
};

// Only the panel can submit a confirmed list, references or a spending
// confirmation. The agent's positions and provenance come from the same pin.
export async function* startDocumentReview({
  request,
  userId,
  organizationId,
  workspaceId,
  memberRole,
  orgAIConfig,
  modelAdmission,
  safeDb,
  recordAuditEvent,
  enqueue = enqueueDocumentReviewRun,
}: StartDocumentReviewArgs): SafeHandlerGenerator<{
  runId: SafeId<"documentReviewRun">;
}> {
  const body =
    request.type === "confirmed"
      ? request.selection
      : {
          target: { entityId: request.documentId, fileFieldId: null },
          playbookId: request.playbookId,
          references: [],
          perspective: { type: "neutral" as const },
          skipped: [],
          confirmedUnits: undefined,
        };
  const { playbookId } = body;
  const entityIds = [
    body.target.entityId,
    ...body.references.map((reference) => reference.entityId),
  ];
  const preflight = yield* Result.await(
    safeDb(async (tx) => {
      let playbook: PinnedPlaybook;
      if (playbookId === null) {
        if (request.type !== "confirmed") {
          return panic("A playbook review requires a playbook");
        }
        playbook = ephemeralPin(request.selection.positions);
      } else {
        if (!hasMemberPermission(memberRole, { playbook: ["apply"] })) {
          return {
            status: "error" as const,
            error: new HandlerError({ status: 403, message: "Forbidden" }),
          };
        }
        const definition = await tx.query.playbookDefinitions.findFirst({
          where: {
            id: { eq: playbookId },
            organizationId: { eq: organizationId },
          },
          columns: { id: true, name: true, positions: true, scope: true },
        });
        if (!definition) {
          return {
            status: "error" as const,
            error: new HandlerError({
              status: 404,
              code: "not_found",
              message: "Playbook not found",
            }),
          };
        }
        const pin = resolvePlaybookPin({
          definition,
          latestApprovedVersion: await loadLatestApprovedVersion({
            tx,
            organizationId,
            playbookDefinitionId: playbookId,
          }),
        });
        const items =
          request.type === "confirmed"
            ? request.selection.positions
            : selectEnabledPositions(pin.definitionSnapshot.positions.items);
        playbook = {
          ...pin,
          definitionSnapshot: {
            ...pin.definitionSnapshot,
            positions: { version: 3, items },
          },
        };
      }
      const { positions } = playbook.definitionSnapshot;
      if (
        positions.items.length > DOCUMENT_REVIEW_LIMITS.positionsMax ||
        findDuplicatePositionSourceId(positions) !== null
      ) {
        return {
          status: "error" as const,
          error: new HandlerError({
            status: 422,
            code: API_VALIDATION_ERROR_CODE,
            message: `Provide up to ${DOCUMENT_REVIEW_LIMITS.positionsMax} positions with unique sourceIds.`,
          }),
        };
      }
      // The worker reads with service access. Check every pinned passage
      // using the caller's transaction before scheduling any work.
      const pinnedPassageIds = referencePassageIds(positions.items);
      const readablePassageIds = await readableReferencePassageIds(
        tx,
        pinnedPassageIds,
      );
      if (pinnedPassageIds.some((id) => !readablePassageIds.has(id))) {
        return {
          status: "error" as const,
          error: new HandlerError({
            status: 403,
            message: "A position quotes a reference passage you cannot read.",
          }),
        };
      }

      // References may come from other matters. The membership-scoped
      // transaction only returns rows from matters the caller can read, and
      // the selection then holds each row to the matter its reference named,
      // so an inaccessible or misattributed document resolves to "not found".
      const entities = await tx.query.entities.findMany({
        where: { id: { in: [...new Set(entityIds)] } },
        columns: { id: true, name: true, workspaceId: true },
        limit: body.references.length + 1,
        with: {
          currentVersion: {
            columns: { id: true },
            with: { fields: { columns: { id: true, content: true } } },
          },
        },
      });

      let fileFieldId = body.target.fileFieldId;
      if (fileFieldId === null) {
        const files = entities
          .find(
            (entity) =>
              entity.id === body.target.entityId &&
              entity.workspaceId === workspaceId,
          )
          ?.currentVersion?.fields.filter(
            (field) => field.content.type === "file",
          );
        const file = files?.at(0);
        if (!files || !file) {
          return {
            status: "error" as const,
            error: new HandlerError({
              status: 404,
              code: "not_found",
              message: "Document not found",
            }),
          };
        }
        if (files.length > 1) {
          return {
            status: "error" as const,
            error: new HandlerError({
              status: 422,
              code: API_VALIDATION_ERROR_CODE,
              message:
                "This document has several files. Select one in the document review panel.",
            }),
          };
        }
        fileFieldId = file.id;
      }
      const selection = resolveReviewSelection({
        target: { workspaceId, entityId: body.target.entityId, fileFieldId },
        references: body.references,
        entities,
      });
      if (Result.isError(selection)) {
        return { status: "error" as const, error: selection.error };
      }

      const referenceWorkspaceIds = [
        ...new Set(
          selection.value.references.map((reference) => reference.workspaceId),
        ),
      ];
      const referenceWorkspaces =
        referenceWorkspaceIds.length === 0
          ? []
          : await tx.query.workspaces.findMany({
              where: { id: { in: referenceWorkspaceIds } },
              columns: { id: true, name: true },
              limit: referenceWorkspaceIds.length,
            });

      return {
        status: "ok" as const,
        entities,
        selection: selection.value,
        referenceWorkspaces,
        playbook,
      };
    }),
  );
  if (preflight.status === "error") {
    return Result.err(preflight.error);
  }

  const { entities, referenceWorkspaces, playbook, selection } = preflight;
  const workspaceNameById = new Map(
    referenceWorkspaces.map((workspace) => [workspace.id, workspace.name]),
  );
  const nameByEntityId = new Map(
    entities.map((entity) => [entity.id, entity.name]),
  );
  const references: PinnedReference[] = [];
  for (const reference of selection.references) {
    const name = nameByEntityId.get(reference.entityId);
    const workspaceName = workspaceNameById.get(reference.workspaceId);
    if (name === undefined || workspaceName === undefined) {
      // Selection resolved this entity from the same rows, so a miss here
      // means the two disagree about what was loaded.
      return panic("Resolved review reference has no loaded entity row");
    }
    references.push({
      workspaceId: reference.workspaceId,
      workspaceName,
      entityId: reference.entityId,
      fileFieldId: reference.file.fileFieldId,
      entityVersionId: reference.entityVersionId,
      contentSha256: reference.file.sha256Hex,
      name,
    });
  }

  const basis: DocumentReviewRunBasis = {
    playbook,
    references,
    perspective: body.perspective,
  };

  const plan = planReviewRun({
    basis,
    executor: DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER,
  });
  if (plan.expectedFindingCount === 0) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: API_VALIDATION_ERROR_CODE,
        message: "None of the confirmed positions can be reviewed.",
      }),
    );
  }

  // Size the whole run before pinning it: every reviewed file's bytes
  // through the review model's rate, one output budget per planned
  // finding. Large runs need the client to restate the estimate.
  // Model lookup can refuse a missing PDF deployment before any model call.
  // Keep that refusal typed across both the HTTP and agent admission wrappers.
  const reviewModel = yield* Result.try({
    try: () =>
      getTanStackTextModelInfoForTask("pdf", orgAIConfig, {
        dataClass: "customer",
        organizationId,
        modelTier: modelAdmission.modelTier,
      }),
    catch: (cause) =>
      HandlerError.is(cause) ? cause : new UnhandledException({ cause }),
  });
  const inputBytes =
    selection.target.fileSizeBytes +
    selection.references.reduce(
      (total, reference) => total + reference.fileSizeBytes,
      0,
    );
  const authorization = await authorizeHandlerRunSize({
    metering: { actionType: "doc_review", modelTask: "pdf" },
    estimatedUnits: estimateDocumentRunUnits({
      modelId: reviewModel.modelId,
      actionType: "doc_review",
      storedInputBytes: inputBytes,
      plannedOutputs: plan.expectedFindingCount,
      serviceTier: "standard",
    }),
    confirmedUnits: body.confirmedUnits,
    organizationId,
    orgAIConfig,
    workspaceId,
    userId,
    safeDb,
    recordAuditEvent,
    selection,
    basis,
    plan,
    playbook,
    skipped: body.skipped,
    referenceCount: references.length,
    targetDocumentName: nameByEntityId.get(selection.target.entityId) ?? null,
  });
  if (Result.isError(authorization)) {
    return Result.err(authorization.error);
  }
  return await authorization.value.execute(
    async ({ proof }) =>
      await Result.gen(async function* () {
        const checked = proof.input.value;
        const pinnedTarget = checked.selection.target;
        // The side the run judged from, by role alone: the party's name is the
        // document's business, and the audit record does not need it to say what
        // the review was.
        const perspectiveRole =
          checked.basis.perspective.type === "party"
            ? checked.basis.perspective.role
            : null;
        // Null for positions confirmed for this run alone: those have no playbook
        // to name, and `referenceCount` says what they were drawn from instead.
        const playbookBasisName =
          checked.playbook.provenance === PLAYBOOK_PIN_PROVENANCE.EPHEMERAL
            ? null
            : checked.playbook.definitionSnapshot.name;
        const runId = createSafeId<"documentReviewRun">();
        // A review a person starts counts against the organization's
        // document review caps: the insert trigger charges the counter and
        // refuses a run past either cap, rolling the run back with it.
        const started = await startModelRun({
          safeDb: checked.safeDb,
          kind: "document-review",
          operation: "document-reviews.runs.create",
          start: async (tx) => {
            // One unfinished review per document: a second one would spend twice
            // and race the first to the same findings. The partial unique index
            // backs this up if two requests pass the check together.
            const active = await tx
              .select({ id: documentReviewRuns.id })
              .from(documentReviewRuns)
              .where(
                and(
                  eq(documentReviewRuns.workspaceId, checked.workspaceId),
                  eq(documentReviewRuns.entityId, pinnedTarget.entityId),
                  eq(
                    documentReviewRuns.fileFieldId,
                    pinnedTarget.file.fileFieldId,
                  ),
                  inArray(documentReviewRuns.status, [
                    ...DOCUMENT_REVIEW_RUN_ACTIVE_STATUSES,
                  ]),
                ),
              )
              .limit(1);
            if (active.length > 0) {
              return false;
            }

            await tx.insert(documentReviewRuns).values({
              id: runId,
              organizationId: checked.organizationId,
              workspaceId: checked.workspaceId,
              entityId: pinnedTarget.entityId,
              fileFieldId: pinnedTarget.file.fileFieldId,
              entityVersionId: pinnedTarget.entityVersionId,
              contentSha256: pinnedTarget.file.sha256Hex,
              playbookDefinitionId: checked.playbook.definitionId,
              basis: checked.basis,
              // Pinned by value with everything else the reviewer confirmed: what
              // the proposal left uncompared is part of what this run covered.
              skipped: checked.skipped,
              status: "queued",
              orgCapped: true,
              total: checked.plan.expectedFindingCount,
              requestedBy: checked.userId,
            });

            await checked.recordAuditEvent(tx, {
              action: AUDIT_ACTION.EXECUTE,
              resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_REVIEW_RUN,
              resourceId: runId,
              // The reviewed document and what the run was judged against, pinned
              // the way the run row pins them: the matter's activity names the
              // document and its basis without re-reading a row that may be gone.
              metadata: {
                documentName: checked.targetDocumentName,
                entityId: pinnedTarget.entityId,
                expectedFindingCount: checked.plan.expectedFindingCount,
                fileFieldId: pinnedTarget.file.fileFieldId,
                perspectiveRole,
                playbookName: playbookBasisName,
                playbookProvenance: checked.playbook.provenance,
                referenceCount: checked.referenceCount,
              },
            });
            return true;
          },
        });
        const inserted = yield* started.mapError((error) =>
          ModelRunCapError.is(error) ? modelRunCapRefusal(error) : error,
        );

        if (!inserted) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: "conflict",
              message: "This document is already being reviewed.",
            }),
          );
        }

        const enqueued = await Result.tryPromise({
          try: async () =>
            await enqueue({
              runId,
              workspaceId: checked.workspaceId,
              organizationId: checked.organizationId,
              userId: checked.userId,
            }),
          catch: (cause) => cause,
        });
        if (Result.isError(enqueued)) {
          // A never-enqueued run must not hold the document's active slot, so mark
          // it failed immediately rather than waiting for the orphan reconciler.
          yield* Result.await(
            checked.safeDb(async (tx) => {
              // audit: skip — status bookkeeping on the run row audited at insert.
              await tx
                .update(documentReviewRuns)
                .set({
                  status: "failed",
                  errorCode: "enqueue_failed",
                  finishedAt: new Date(),
                })
                .where(eq(documentReviewRuns.id, runId));
            }),
          );
          return Result.err(
            new HandlerError({
              status: 500,
              message: "Failed to start the review.",
              cause: enqueued.error,
            }),
          );
        }

        // A review run against a saved playbook is one use of it, counted
        // once the run is queued; positions confirmed for this run alone
        // name no playbook.
        const { definitionId } = checked.playbook;
        if (definitionId !== null) {
          await recordLibraryUsesAfterCommit({
            safeDb: checked.safeDb,
            organizationId: checked.organizationId,
            userId: checked.userId,
            uses: [
              {
                item: { kind: "playbook", id: definitionId },
                operationKey: libraryUseOperationKey("playbook-run", runId),
              },
            ],
          });
        }

        return Result.ok({ runId });
      }),
  );
}

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Review clients poll the run for progress and findings. Starting a review leaves the target document unchanged.",
  ),
  actionAdmission: { type: "handler", actionKind: "document-reviews.start" },
  description:
    "Start an asynchronous review of one document against a confirmed list of positions. Returns a run ID to poll.",
  // entity:update because every run processes an existing target document
  // (and, when applied, writes edits back onto it) the same way
  // entities/ocr/create.ts does; workspace:read alone would let a member
  // with no document-processing grant start metered AI review runs.
  permissions: { workspace: ["read"], entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  // Creating a run writes a row and enqueues metered model work, so it must
  // never be reachable through a read-only consent even though the permission
  // gate that fronts the whole review surface is a workspace read.
  access: "write",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({}),
  body: createDocumentReviewRunBodySchema,
} satisfies WorkspaceHandlerConfig;

const createDocumentReviewRun = createSafeHandler(
  config,
  async function* ({
    body,
    memberRole,
    modelAdmission,
    recordAuditEvent,
    safeDb,
    session,
    user,
    workspaceId,
    getOrgAISettings,
  }) {
    const { orgAIConfig, orgAIConfigStatus } = await getOrgAISettings();
    const accessError = memberAIAccessError(orgAIConfigStatus);
    if (accessError) {
      return Result.err(accessError);
    }
    return yield* startDocumentReview({
      request: { type: "confirmed", selection: body },
      userId: user.id,
      organizationId: session.activeOrganizationId,
      memberRole,
      workspaceId,
      orgAIConfig,
      modelAdmission: configuredModelAdmission({ modelAdmission }),
      safeDb,
      recordAuditEvent,
    });
  },
);

export default createDocumentReviewRun;

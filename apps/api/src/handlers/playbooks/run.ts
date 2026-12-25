import { Result } from "better-result";
import * as v from "valibot";

import { PLAYBOOK_RUN_PROJECTIONS } from "@stll/api-contract";

import { playbookRunRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { loadLatestApprovedVersion } from "@/api/lib/document-review/approved-playbook-versions";
import {
  openPlaybookRun,
  playbookRunUse,
} from "@/api/lib/document-review/open-playbook-run";
import type { OpenPlaybookRunResult } from "@/api/lib/document-review/open-playbook-run";
import { playbookRunFailureDetails } from "@/api/lib/document-review/playbook-run-refusal";
import { playbookRunStartError } from "@/api/lib/document-review/playbook-run-start";
import { enqueueDocumentReviewRuns } from "@/api/lib/document-review/run-queue";
import { PLAYBOOK_RUN_DOCUMENTS_MAX } from "@/api/lib/document-review/table-run-create";
import type { CreatePlaybookTableRunsResult } from "@/api/lib/document-review/table-run-create";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { requestExtractionRunStore } from "@/api/lib/extraction-runs/request-run-store";
import {
  createModelActionAdmitter,
  modelActionRefusal,
} from "@/api/lib/rate-limit/model-action-admission";
import { recordLibraryUsesAfterCommit } from "@/api/lib/templates/library-usage/record";
import { startWorkflow } from "@/api/lib/workflow-queue";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import { PLAYBOOK_RUN_PROJECTION } from "@/api/lib/workflow/playbook-run-projection";

const runPlaybookBodySchema = v.object({
  projection: v.pipe(
    v.picklist(PLAYBOOK_RUN_PROJECTIONS),
    v.description(
      'Where the run shows up. "columns" materializes the playbook\'s ' +
        "extraction and verdict columns onto the matter's table, which costs " +
        'two columns per graded position. "none" materializes no columns; the ' +
        "same review runs per document and its findings are read through the " +
        "review surface.",
    ),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Run a review playbook over a matter's documents. Every DOCX document is " +
    "reviewed against the playbook's latest approved version, and each " +
    "document's findings are recorded against its own pinned version. Pass " +
    'matterId, playbookId, and the projection: "columns" also ' +
    "materializes the playbook's extraction and verdict columns onto the " +
    'table, "none" materializes none. Findings populate asynchronously.',
  permissions: { playbook: ["apply"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: playbookRunRealtimeUpdates,
  access: "write",
  mcp: { type: "tool", name: "run_playbook" },
  params: workspaceParams({
    playbookId: resourceIdSchema("playbookDefinition", {
      description: "Playbook id to run",
    }),
  }),
  body: runPlaybookBodySchema,
} satisfies WorkspaceHandlerConfig;

type RunFailure =
  | Extract<OpenPlaybookRunResult, { ok: false }>
  | { ok: false; status: 404; message: string };

type RunSuccess = {
  ok: true;
  materializedPropertyIds: SafeId<"property">[];
  tableRuns: CreatePlaybookTableRunsResult;
};

type RunDependencies = {
  authorizeExtractionStart: typeof authorizeExtractionStart;
  loadLatestApprovedVersion: typeof loadLatestApprovedVersion;
  openPlaybookRun: typeof openPlaybookRun;
  startWorkflow: typeof startWorkflow;
};

const DEFAULT_RUN_DEPENDENCIES: RunDependencies = {
  authorizeExtractionStart,
  loadLatestApprovedVersion,
  openPlaybookRun,
  startWorkflow,
};

export const createRunPlaybook = (
  dependencies: RunDependencies = DEFAULT_RUN_DEPENDENCIES,
) =>
  createSafeHandler(
    config,
    async function* ({
      body,
      safeDb,
      scopedDb,
      workspaceId,
      params,
      session,
      user,
      getOrgAISettings,
      recordAuditEvent,
    }) {
      const organizationId = session.activeOrganizationId;
      const { projection } = body;

      // A review-only run queues one document review per document and draws
      // one action for all of them, before any run exists. A projected run
      // draws its action when its workflow starts.
      if (projection === PLAYBOOK_RUN_PROJECTION.NONE) {
        const admitted = await createModelActionAdmitter({
          organizationId,
          userId: user.id,
          organizationStateDb: scopedDb,
          actionKind: "document-reviews.start",
        })(async ({ admission }) => await Promise.resolve(admission));
        if (Result.isError(admitted)) {
          return Result.err(modelActionRefusal(admitted.error));
        }
      }

      // The columns of a projected run are filled by an extraction, so the
      // right to start one comes before the first column.
      const authorized =
        projection === PLAYBOOK_RUN_PROJECTION.NONE
          ? null
          : await dependencies.authorizeExtractionStart({
              db: scopedDb,
              getOrgAISettings,
              organizationId,
              serviceTier: "standard",
              userId: user.id,
              workspaceId,
            });
      if (authorized !== null && Result.isError(authorized)) {
        return Result.err(authorized.error.answer);
      }

      const txResult = yield* Result.await(
        safeDb(async (tx): Promise<RunFailure | RunSuccess> => {
          const definition = await tx.query.playbookDefinitions.findFirst({
            where: {
              id: { eq: params.playbookId },
              organizationId: { eq: organizationId },
            },
            columns: { id: true, name: true, positions: true, scope: true },
          });
          if (!definition) {
            return { ok: false, status: 404, message: "Playbook not found" };
          }

          const opened = await dependencies.openPlaybookRun({
            tx,
            workspaceId,
            organizationId,
            userId: user.id,
            definition,
            latestApprovedVersion: await dependencies.loadLatestApprovedVersion(
              {
                tx,
                organizationId,
                playbookDefinitionId: params.playbookId,
              },
            ),
            projection,
            recordAuditEvent,
          });
          if (!opened.ok) {
            return opened;
          }

          return {
            ok: true,
            materializedPropertyIds: opened.materializedPropertyIds,
            tableRuns: opened.tableRuns,
          };
        }),
      );

      if (!txResult.ok) {
        return Result.err(
          new HandlerError(playbookRunFailureDetails(txResult)),
        );
      }

      const { tableRuns } = txResult;
      // Counted once the review is dispatched: a refused or unstarted run is
      // not a use of the playbook.
      const recordRunUse = async () => {
        const use = playbookRunUse(params.playbookId, tableRuns);
        await recordLibraryUsesAfterCommit({
          safeDb,
          organizationId,
          userId: user.id,
          uses: use === null ? [] : [use],
        });
      };
      // Without columns the runs are the only record of the review, so covering
      // part of the matter is a refusal, not a partial success.
      if (
        projection === PLAYBOOK_RUN_PROJECTION.NONE &&
        tableRuns.uncoveredCount > 0
      ) {
        return Result.err(
          new HandlerError({
            status: 422,
            message: `This matter holds more documents than one playbook run can review (${PLAYBOOK_RUN_DOCUMENTS_MAX}). Review them in smaller matters.`,
          }),
        );
      }

      if (authorized === null) {
        yield* Result.await(
          Result.tryPromise({
            try: async () =>
              await enqueueDocumentReviewRuns(
                tableRuns.runs.map((run) => ({
                  runId: run.runId,
                  workspaceId,
                  organizationId,
                  userId: user.id,
                })),
              ),
            // A run whose job never arrived stays `queued` and is reconciled to
            // `failed` by the review queue's janitor, so a partial enqueue never
            // leaves a document blocked forever.
            catch: (cause) =>
              new HandlerError({
                status: 500,
                message: "Failed to start the review.",
                cause,
              }),
          }),
        );
        await recordRunUse();
        return Result.ok({
          runPropertyCount: 0,
          documentRunCount: tableRuns.runs.length,
          documentsWithoutRun: tableRuns.skippedActiveCount,
        });
      }

      if (txResult.materializedPropertyIds.length > 0) {
        const started = yield* Result.await(
          Result.tryPromise({
            try: async () =>
              await dependencies.startWorkflow({
                authority: authorized.value,
                scopedDb,
                propertyIds: txResult.materializedPropertyIds,
                extractionRunStore: requestExtractionRunStore,
                recordAuditEvent,
              }),
            catch: (cause) =>
              new HandlerError({
                status: 500,
                message: "Internal server error",
                cause,
              }),
          }),
        );
        // Answering 200 on a start that never happened would leave a run
        // nothing drives. Nothing is unwound: the columns are upserted by
        // playbook source id and left stale, and the runs this request opened
        // stay claimed, so a retry maps back to both.
        const startError = playbookRunStartError(started.status);
        if (startError !== null) {
          return Result.err(startError);
        }
      }

      await recordRunUse();
      return Result.ok({
        runPropertyCount: txResult.materializedPropertyIds.length,
        documentRunCount: tableRuns.runs.length,
        documentsWithoutRun:
          tableRuns.skippedActiveCount + tableRuns.uncoveredCount,
      });
    },
  );

const runPlaybook = createRunPlaybook();

export default runPlaybook;

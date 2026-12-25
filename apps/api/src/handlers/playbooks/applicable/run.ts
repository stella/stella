import { panic, Result } from "better-result";

import { pushEach } from "@stll/collections";

import { playbookRunRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { workspaceParams } from "@/api/lib/custom-schema";
import { loadLatestApprovedVersions } from "@/api/lib/document-review/approved-playbook-versions";
import type { OpenPlaybookRunResult } from "@/api/lib/document-review/open-playbook-run";
import {
  openPlaybookRun,
  playbookRunUse,
} from "@/api/lib/document-review/open-playbook-run";
import { PLAYBOOK_RUN_FAILURE_CODE } from "@/api/lib/document-review/playbook-run-refusal";
import { playbookRunStartError } from "@/api/lib/document-review/playbook-run-start";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { requestExtractionRunStore } from "@/api/lib/extraction-runs/request-run-store";
import { LIMITS } from "@/api/lib/limits";
import { recordLibraryUsesAfterCommit } from "@/api/lib/templates/library-usage/record";
import type { LibraryUse } from "@/api/lib/templates/library-usage/record";
import { startWorkflow } from "@/api/lib/workflow-queue";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import { PLAYBOOK_RUN_PROJECTION } from "@/api/lib/workflow/playbook-run-projection";
import {
  resolveApplicablePlaybooks,
  withPinnedScopes,
} from "@/api/lib/workflow/route-playbooks";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Run every applicable playbook over a matter in one pass and materialize " +
    "their columns onto its table: a playbook with no document-type scope " +
    "always applies, one scoped to a document type only when that type is " +
    "present among the matter's classified documents. Each playbook pins its " +
    "own latest approved version and opens its own per-document runs; a " +
    "playbook that hits a limit is skipped while the rest continue. Returns " +
    "typed per-playbook refusals (code, status, message, hint, retryable), " +
    "how many playbooks ran, how many columns were materialized, and how " +
    "many document runs opened. Use playbooks.run for a single playbook.",
  permissions: { playbook: ["apply"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: playbookRunRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: true,
  },
  params: workspaceParams({}),
} satisfies WorkspaceHandlerConfig;

// Auto-run materializes every APPLICABLE org playbook over the current files
// table in one pass, so the user runs the whole matter's review with one click
// instead of picking each document type's playbook by hand. Applicability:
//  - a playbook with no document-type scope is workspace-wide (always applies);
//  - a doc-type-scoped playbook applies only when its type's LABEL is present
//    among the workspace's "Document Type" classifier values, so we never
//    materialize empty columns for types absent from the matter.
// The table is the point here, so every playbook runs projected onto it. Each
// stays gated to its own subset via `openPlaybookRun`, which pins the same
// approved snapshot a single run pins and opens the same durable per-document
// runs; limits skip that playbook, while policy and configuration refusals
// remain visible in the batch response.
type AutoRunDependencies = {
  authorizeExtractionStart: typeof authorizeExtractionStart;
  loadLatestApprovedVersions: typeof loadLatestApprovedVersions;
  openPlaybookRun: typeof openPlaybookRun;
  resolveApplicablePlaybooks: typeof resolveApplicablePlaybooks;
  startWorkflow: typeof startWorkflow;
};

const DEFAULT_AUTO_RUN_DEPENDENCIES: AutoRunDependencies = {
  authorizeExtractionStart,
  loadLatestApprovedVersions,
  openPlaybookRun,
  resolveApplicablePlaybooks,
  startWorkflow,
};

type AutoRunPlaybookRefusal = Exclude<
  Extract<OpenPlaybookRunResult, { ok: false }>,
  { code: typeof PLAYBOOK_RUN_FAILURE_CODE.PROPERTIES_LIMIT }
> & {
  playbookId: SafeId<"playbookDefinition">;
  playbookName: string;
};

export const createAutoRunPlaybooks = (
  dependencies: AutoRunDependencies = DEFAULT_AUTO_RUN_DEPENDENCIES,
) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      scopedDb,
      workspaceId,
      session,
      user,
      getOrgAISettings,
      recordAuditEvent,
    }) {
      const organizationId = session.activeOrganizationId;

      const authorized = await dependencies.authorizeExtractionStart({
        db: scopedDb,
        getOrgAISettings,
        organizationId,
        serviceTier: "standard",
        userId: user.id,
        workspaceId,
      });
      if (Result.isError(authorized)) {
        return Result.err(authorized.error.answer);
      }

      const txResult = yield* Result.await(
        safeDb(async (tx) => {
          const playbooks = await tx.query.playbookDefinitions.findMany({
            where: { organizationId: { eq: organizationId } },
            columns: {
              id: true,
              name: true,
              positions: true,
              scope: true,
            },
            limit: LIMITS.playbookDefinitionsCount,
          });

          // One read for the whole batch: a pin per playbook resolved separately
          // would grow the round-trips with the org's library. Loaded before
          // applicability so the check runs on each playbook's pinned scope,
          // not its live one: a scope edited after approval takes effect only
          // once the playbook is approved again.
          const approvedVersions =
            await dependencies.loadLatestApprovedVersions({
              tx,
              organizationId,
              playbookDefinitionIds: playbooks.map((playbook) => playbook.id),
            });
          const pinned = withPinnedScopes({ playbooks, approvedVersions });

          const applicable = await dependencies.resolveApplicablePlaybooks({
            tx,
            workspaceId,
            organizationId,
            playbooks: pinned,
          });

          const materializedPropertyIds: SafeId<"property">[] = [];
          const refusals: AutoRunPlaybookRefusal[] = [];
          const uses: LibraryUse[] = [];
          let playbooksRun = 0;
          let documentRunCount = 0;

          for (const definition of applicable) {
            // db-await-in-loop: each playbook's materialization consumes the shared property cap the next one checks
            const opened = await dependencies.openPlaybookRun({
              tx,
              workspaceId,
              organizationId,
              userId: user.id,
              definition,
              latestApprovedVersion:
                approvedVersions.get(definition.id) ?? null,
              projection: PLAYBOOK_RUN_PROJECTION.COLUMNS,
              recordAuditEvent,
            });
            if (!opened.ok) {
              switch (opened.code) {
                case PLAYBOOK_RUN_FAILURE_CODE.PROPERTIES_LIMIT:
                  continue;
                case PLAYBOOK_RUN_FAILURE_CODE.SCOPE_UNRESOLVED:
                case PLAYBOOK_RUN_FAILURE_CODE.FILE_PROPERTY_TYPE_IMMUTABLE:
                  refusals.push({
                    ...opened,
                    playbookId: definition.id,
                    playbookName: definition.name,
                  });
                  continue;
                default: {
                  opened satisfies never;
                  panic("Unhandled playbook run refusal", opened);
                }
              }
            }
            if (opened.materializedPropertyIds.length === 0) {
              continue;
            }
            pushEach(materializedPropertyIds, opened.materializedPropertyIds);
            documentRunCount += opened.tableRuns.runs.length;
            playbooksRun += 1;
            const use = playbookRunUse(definition.id, opened.tableRuns);
            if (use !== null) {
              uses.push(use);
            }
          }

          return {
            playbooksRun,
            materializedPropertyIds,
            documentRunCount,
            refusals,
            uses,
          };
        }),
      );

      if (txResult.materializedPropertyIds.length === 0) {
        return Result.ok({
          playbooksRun: 0,
          runPropertyCount: 0,
          documentRunCount: 0,
          refusals: txResult.refusals,
        });
      }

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
      // Answering 200 on a start that never happened would leave the whole
      // batch's columns with nothing to grade them. Nothing is unwound: the
      // columns are upserted by playbook source id and left stale, so a retry
      // maps back to the same ones instead of materializing a second set.
      const startError = playbookRunStartError(started.status);
      if (startError !== null) {
        return Result.err(startError);
      }

      // Each playbook the started workflow runs is one use of it.
      await recordLibraryUsesAfterCommit({
        safeDb,
        organizationId,
        userId: user.id,
        uses: txResult.uses,
      });
      return Result.ok({
        playbooksRun: txResult.playbooksRun,
        runPropertyCount: txResult.materializedPropertyIds.length,
        documentRunCount: txResult.documentRunCount,
        refusals: txResult.refusals,
      });
    },
  );

const autoRunPlaybooks = createAutoRunPlaybooks();

export default autoRunPlaybooks;

/**
 * Starting one playbook over one matter's files table.
 *
 * Three surfaces do this: the single run a user picks, the auto-run over every
 * applicable playbook, and the classification trigger. What they may differ in
 * is which playbooks they select and what they do with a failure — never in
 * which version of the playbook the review is measured against, nor in whether
 * a durable run records it. So the whole sequence lives here: pin the approved
 * snapshot, resolve the document-type gate, materialize the columns the
 * projection asks for, and open one run per document against that same pin.
 */

import type { PlaybookRunProjection } from "@stll/api-contract";
import { pushEach } from "@stll/collections";

import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resolvePlaybookPin } from "@/api/lib/document-review/resolve-playbook-pin";
import type {
  PlaybookDefinitionForPin,
  PlaybookVersionForPin,
} from "@/api/lib/document-review/resolve-playbook-pin";
import type { PinnedPlaybook } from "@/api/lib/document-review/run-contract";
import { createPlaybookTableRuns } from "@/api/lib/document-review/table-run-create";
import type { CreatePlaybookTableRunsResult } from "@/api/lib/document-review/table-run-create";
import { libraryUseOperationKey } from "@/api/lib/templates/library-usage/record";
import type { LibraryUse } from "@/api/lib/templates/library-usage/record";
import {
  materializePlaybookRun,
  resolveScopedGate,
} from "@/api/lib/workflow/materialize-playbook-run";
import type { MaterializePlaybookRunResult } from "@/api/lib/workflow/materialize-playbook-run";
import { PLAYBOOK_RUN_PROJECTION } from "@/api/lib/workflow/playbook-run-projection";
import type { McpRequestContext } from "@/api/mcp/context";

/** The live definition a run starts from. The pin resolves it to the
 *  approved snapshot when one exists, scope included, so the run's document
 *  gate and materialized columns read the scope off the pin below, never the
 *  live definition. */
type PlaybookDefinitionForRun = PlaybookDefinitionForPin;

export type OpenPlaybookRunArgs = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  definition: PlaybookDefinitionForRun;
  latestApprovedVersion: PlaybookVersionForPin | null;
  projection: PlaybookRunProjection;
  recordAuditEvent: AuditRecorder;
  /** Extra context merged onto the EXECUTE audit row, e.g. the system/trigger
   *  marker an auto-routed run carries. */
  auditMetadata?: Record<string, unknown>;
  testDependencies?: McpRequestContext["testDependencies"];
};

export type OpenPlaybookRunResult =
  | {
      ok: true;
      playbook: PinnedPlaybook;
      materializedPropertyIds: SafeId<"property">[];
      tableRuns: CreatePlaybookTableRunsResult;
    }
  | Extract<MaterializePlaybookRunResult, { ok: false }>;

export const openPlaybookRun = async ({
  tx,
  workspaceId,
  organizationId,
  userId,
  definition,
  latestApprovedVersion,
  projection,
  recordAuditEvent,
  auditMetadata,
  testDependencies,
}: OpenPlaybookRunArgs): Promise<OpenPlaybookRunResult> => {
  // Findings are pinned to the version they were measured against, so every
  // surface resolves the same approved snapshot rather than reading the live
  // definition — and the columns below are materialized from that snapshot too,
  // so a table cell and a finding never disagree about the standard. The
  // document gate reads the pin's scope for the same reason: a scope edited
  // after approval must not redirect a run still pinned to that approval.
  const playbook = resolvePlaybookPin({ definition, latestApprovedVersion });

  const gateResult = await resolveScopedGate({
    tx,
    workspaceId,
    organizationId,
    scope: playbook.definitionSnapshot.scope,
    playbook: {
      id: definition.id,
      positions: playbook.definitionSnapshot.positions.items,
    },
  });
  if (!gateResult.ok) {
    return gateResult;
  }

  const materializedPropertyIds: SafeId<"property">[] = [];
  if (projection === PLAYBOOK_RUN_PROJECTION.COLUMNS) {
    const materialized = await (
      testDependencies?.materializePlaybookRun ?? materializePlaybookRun
    )({
      tx,
      workspaceId,
      organizationId,
      playbookId: definition.id,
      positions: playbook.definitionSnapshot.positions.items,
      scope: playbook.definitionSnapshot.scope,
      recordAuditEvent,
      auditMetadata: { ...auditMetadata, projection },
    });
    if (!materialized.ok) {
      return materialized;
    }
    pushEach(materializedPropertyIds, materialized.materializedPropertyIds);
  }

  const tableRuns = await (
    testDependencies?.createPlaybookTableRuns ?? createPlaybookTableRuns
  )({
    tx,
    workspaceId,
    organizationId,
    userId,
    playbook,
    docTypeGate: gateResult.gate,
    projection,
  });

  // A projected run is audited by the materializer; an unprojected one writes
  // no column, so its execution is recorded here.
  if (
    projection === PLAYBOOK_RUN_PROJECTION.NONE &&
    tableRuns.uncoveredCount === 0
  ) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.EXECUTE,
      resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
      resourceId: definition.id,
      metadata: {
        ...auditMetadata,
        documentRunCount: tableRuns.runs.length,
        playbookProvenance: playbook.provenance,
        projection,
      },
    });
  }

  return { ok: true, playbook, materializedPropertyIds, tableRuns };
};

/**
 * The use of a playbook one opened run amounts to, for the caller to record
 * once the run is dispatched: a run over many documents is one use, named by
 * its first document run so a replay counts it once. Null when the run opened
 * no document run (every document already under review).
 */
export const playbookRunUse = (
  playbookId: SafeId<"playbookDefinition">,
  tableRuns: CreatePlaybookTableRunsResult,
): LibraryUse | null => {
  const firstRun = tableRuns.runs.at(0);
  return firstRun === undefined
    ? null
    : {
        item: { kind: "playbook", id: playbookId },
        operationKey: libraryUseOperationKey("playbook-run", firstRun.runId),
      };
};

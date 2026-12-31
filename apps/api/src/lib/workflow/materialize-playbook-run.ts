import { panic, Result } from "better-result";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import {
  isNameOfDocumentType,
  isSameDocumentType,
} from "@stll/api-contract/document-type-names";
import type { NamedDocumentType } from "@stll/api-contract/document-type-names";
import {
  FILE_PROPERTY_TYPE_IMMUTABLE_CODE,
  isFileProperty,
} from "@stll/api-contract/property-policy";
import { pushEach } from "@stll/collections";
import type { ConditionNode } from "@stll/conditions";

import { properties, propertyDependencies } from "@/api/db/schema";
import type {
  PlaybookVerdictTool,
  PropertyTool,
} from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { remapNodePropertyIds } from "@/api/lib/conditions/ast-utils";
import {
  lockPlaybookColumns,
  lockWorkspaceLifecycle,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { loadLatestApprovedVersions } from "@/api/lib/document-review/approved-playbook-versions";
import { PLAYBOOK_RUN_FAILURE_CODE } from "@/api/lib/document-review/playbook-run-refusal";
import { resolvePlaybookPin } from "@/api/lib/document-review/resolve-playbook-pin";
import {
  heldColumnReason,
  offersDocumentType,
} from "@/api/lib/document-types/held-column";
import type { HeldColumnReason } from "@/api/lib/document-types/held-column";
import { readDocumentTypes } from "@/api/lib/document-types/read-types";
import { LIMITS } from "@/api/lib/limits";
import { requireComputedColumnInputs } from "@/api/lib/properties/computed-column-input";
import { createDefaultTool } from "@/api/lib/properties/create-schema";
import { deletePlaybookColumns } from "@/api/lib/properties/delete-playbook-columns";
import {
  findOptionsInUse,
  optionInUseRefusal,
} from "@/api/lib/properties/options-in-use";
import { propertyKindsForTool } from "@/api/lib/properties/property-kinds";
import { columnsOfPlaybook } from "@/api/lib/workflow/playbook-columns";
import type {
  PlaybookScope,
  Position,
  PositionRule,
  PositionSeverity,
  ResolvedTiers,
} from "@/api/lib/workflow/playbook-positions";
import type {
  EffectiveAsk,
  TierStandardPosition,
} from "@/api/lib/workflow/position-runtime";
import {
  gradedPositionRule,
  isTierStandard,
  resolveEffectiveAsk,
  selectEnabledPositions,
} from "@/api/lib/workflow/position-runtime";
import {
  loadClauseSnapshots,
  resolveTiers,
} from "@/api/lib/workflow/resolve-standards";
import { buildVerdictContent } from "@/api/lib/workflow/verdict-tiers";

const buildAskTool = (ask: EffectiveAsk): PropertyTool => {
  const question = ask.question.trim();
  const useAi = ask.content.type !== "file" && question.length > 0;
  return createDefaultTool({
    dependencies: [],
    prompt: useAi ? question : undefined,
    toolType: useAi ? "ai-model" : "manual-input",
  });
};

const buildVerdictTool = ({
  askPropertyId,
  sourceId,
  rule,
  severity,
  tiers,
}: {
  askPropertyId: SafeId<"property">;
  sourceId: string;
  rule: PositionRule;
  severity: PositionSeverity;
  tiers: ResolvedTiers;
}): PlaybookVerdictTool => {
  // A propertyConstraint condition is authored against the position's own value
  // via a `property` operand whose id is the position `sourceId`; rewrite that
  // self-reference to the materialized ASK property so the verdict engine
  // evaluates the condition over the real extracted field.
  const remappedRule =
    rule.kind === "propertyConstraint"
      ? {
          kind: "propertyConstraint" as const,
          condition: remapNodePropertyIds(rule.condition, (id) =>
            id === sourceId ? askPropertyId : id,
          ),
        }
      : rule;

  return {
    version: 1,
    type: "playbook-verdict",
    askPropertyId,
    rule: remappedRule,
    severity,
    tiers,
  };
};

export type DocTypeGate = {
  propertyId: SafeId<"property">;
  /** The type name a new column waits for. */
  label: string;
  /** The type name each column the playbook already has here waits for. */
  columnLabels: ReadonlyMap<SafeId<"property">, string>;
  /** What the names mean. */
  types: readonly NamedDocumentType[];
};

/** Whether a document of this type name is one the playbook's columns take. */
export const isTakenByDocTypeGate = (
  { label, columnLabels, types }: DocTypeGate,
  documentTypeName: string,
): boolean =>
  [label, ...columnLabels.values()].some((name) =>
    isSameDocumentType(types, name, documentTypeName),
  );

/** What a column of the playbook waits for. One that is there already keeps
 *  its name: under another one, documents could lose the answers they have. */
const columnGateCondition = (
  { propertyId, label, columnLabels }: DocTypeGate,
  columnId: SafeId<"property">,
): ConditionNode => ({
  type: "compare",
  left: { type: "property", propertyId },
  op: "eq",
  right: { type: "literal", value: columnLabels.get(columnId) ?? label },
});

// The workspace's "Document Type" classifier column, identified by property id.
export type DocTypeClassifier = { id: SafeId<"property"> };

type OfferingDocTypeClassifier = DocTypeClassifier & {
  /** The type names the column can give a document. */
  offeredNames: ReadonlySet<string>;
};

// The workspace's "Document Type" classifier. Prefer the structural
// `role` (identity: survives renames and localized column names, and the
// partial unique index guarantees at most one per workspace). Fall back to the
// legacy name heuristic — a single-select AI column literally named "document
// type" — for classifiers not yet tagged with the role. The column set is
// bounded per workspace (LIMITS.propertiesCount) and content/tool are JSONB, so
// the shape checks run in app code. Null when the workspace has no classifier.
export const resolveDocTypeClassifier = async (
  tx: Pick<PgAsyncDatabase<PgQueryResultHKT>, "select">,
  workspaceId: SafeId<"workspace">,
): Promise<OfferingDocTypeClassifier | null> => {
  const rows = await tx
    .select({
      id: properties.id,
      content: properties.content,
      tool: properties.tool,
      role: properties.role,
      name: properties.name,
    })
    .from(properties)
    .where(
      and(
        eq(properties.workspaceId, workspaceId),
        or(
          eq(properties.role, "document-type-classifier"),
          sql`lower(trim(${properties.name})) = 'document type'`,
        ),
      ),
    );
  const candidates = rows.flatMap(({ id, content, tool, role, name }) =>
    content.type === "single-select" && tool.type === "ai-model"
      ? [{ id, role, name, options: content.options }]
      : [],
  );
  const classifier =
    candidates.find(({ role }) => role === "document-type-classifier") ??
    candidates.find(
      ({ name }) => name.trim().toLowerCase() === "document type",
    );
  return classifier === undefined
    ? null
    : {
        id: classifier.id,
        offeredNames: new Set(classifier.options.map(({ value }) => value)),
      };
};

/** The type name a column's gate compares the classifier with. */
const gatedTypeName = (
  condition: ConditionNode | null,
  classifierId: SafeId<"property">,
): string | null =>
  condition?.type === "compare" &&
  condition.op === "eq" &&
  condition.left.type === "property" &&
  condition.left.propertyId === classifierId &&
  condition.right.type === "literal" &&
  typeof condition.right.value === "string"
    ? condition.right.value
    : null;

/** The type names the matching playbook columns of a matter are gated to, the
 *  oldest column first. */
export const readGatedTypeNames = async ({
  tx,
  workspaceId,
  classifierId,
  columns,
}: {
  tx: Pick<MaterializePlaybookRunArgs["tx"], "select">;
  workspaceId: SafeId<"workspace">;
  classifierId: SafeId<"property">;
  columns: SQL | undefined;
}) => {
  const read = await readBounded(
    tx
      .select({
        propertyId: properties.id,
        playbookId: properties.playbookDefinitionId,
        condition: propertyDependencies.condition,
      })
      .from(propertyDependencies)
      .innerJoin(properties, eq(properties.id, propertyDependencies.propertyId))
      .where(
        and(
          eq(propertyDependencies.workspaceId, workspaceId),
          eq(propertyDependencies.dependsOnPropertyId, classifierId),
          columns,
        ),
      )
      .orderBy(asc(properties.createdAt), asc(properties.id)),
    LIMITS.propertiesCount,
  );
  if (read.type === "overflow") {
    // A column waits for the classifier once, and a matter's columns are
    // capped. Leaving one out here would hide the name it waits for.
    return panic("Gated columns exceed the matter's column limit", {
      cap: read.cap,
    });
  }
  return read.rows.flatMap(({ propertyId, playbookId, condition }) => {
    const typeName = gatedTypeName(condition, classifierId);
    return typeName === null ? [] : [{ propertyId, playbookId, typeName }];
  });
};

type DocTypeGateResolution =
  | { type: "resolved"; gate: DocTypeGate }
  /** The matter cannot give a document the type's name; a type that no longer
   *  exists has none. */
  | { type: "unresolved"; label: string | null }
  /** The playbook's columns here wait for another type name. */
  | { type: "renamed"; label: string; columnsLabel: string };

// A playbook scoped to a document TYPE gates its materialized columns on the
// workspace's "Document Type" classifier, so a row only extracts/grades when
// its classified type matches. A column whose gate matches no document loses
// its answers in the next run, so a type the classifier has no name of, or
// columns that wait for a name of another type, resolve to no gate.
const resolveDocTypeGate = async ({
  tx,
  workspaceId,
  organizationId,
  documentTypeKey,
  playbook,
}: {
  tx: MaterializePlaybookRunArgs["tx"];
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  documentTypeKey: string;
  playbook: GatedPlaybook;
}): Promise<DocTypeGateResolution> => {
  const types = await readDocumentTypes(tx, organizationId);
  const documentType = types.find(({ key }) => key === documentTypeKey);
  if (!documentType) {
    return { type: "unresolved", label: null };
  }
  const { label } = documentType;

  const classifier = await resolveDocTypeClassifier(tx, workspaceId);
  if (!classifier) {
    return { type: "unresolved", label };
  }

  const gated = await readGatedTypeNames({
    tx,
    workspaceId,
    classifierId: classifier.id,
    columns: columnsOfPlaybook(
      playbook.id,
      playbook.positions.map(({ sourceId }) => sourceId),
    ),
  });
  const otherName = gated.find(
    ({ typeName }) => !isNameOfDocumentType(types, documentType, typeName),
  );
  if (otherName !== undefined) {
    return { type: "renamed", label, columnsLabel: otherName.typeName };
  }
  if (!offersDocumentType(classifier.offeredNames, types, label)) {
    return { type: "unresolved", label };
  }

  return {
    type: "resolved",
    gate: {
      propertyId: classifier.id,
      // A new position joins the columns there are, so that its columns take
      // the same documents: the name of the oldest one where they differ. A
      // playbook without columns starts with today's name.
      label: gated.at(0)?.typeName ?? label,
      columnLabels: new Map(
        gated.map(({ propertyId, typeName }) => [propertyId, typeName]),
      ),
      types,
    },
  };
};

type GatedPlaybook = {
  id: SafeId<"playbookDefinition">;
  positions: readonly Position[];
};

export type ScopeRefusal = {
  ok: false;
  message: string;
  hint: string;
  retryable: false;
} & (
  | {
      status: 400;
      code: typeof PLAYBOOK_RUN_FAILURE_CODE.SCOPE_UNRESOLVED;
      playbookType?: { current: string };
    }
  | {
      status: 409;
      code: typeof PLAYBOOK_RUN_FAILURE_CODE.DOCUMENT_TYPE_RENAMED;
      playbookType: { current: string; columns: string };
    }
);

type ScopedGateResult = { ok: true; gate: DocTypeGate | null } | ScopeRefusal;

// Resolves a playbook's document-type gate, rejecting a scoped playbook whose
// type does not resolve in this workspace. Reads only, so a refusal leaves the
// columns, their gates and their answers as they are.
export const resolveScopedGate = async ({
  tx,
  workspaceId,
  organizationId,
  scope,
  playbook,
}: {
  tx: MaterializePlaybookRunArgs["tx"];
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  scope: PlaybookScope | null;
  playbook: GatedPlaybook;
}): Promise<ScopedGateResult> => {
  const docTypeKey = scope?.documentTypeKey;
  if (!docTypeKey) {
    return { ok: true, gate: null };
  }
  const resolution = await resolveDocTypeGate({
    tx,
    workspaceId,
    organizationId,
    documentTypeKey: docTypeKey,
    playbook,
  });
  return resolution.type === "resolved"
    ? { ok: true, gate: resolution.gate }
    : scopeRefusal(resolution);
};

const scopeRefusal = (
  resolution:
    Exclude<DocTypeGateResolution, { type: "resolved" }> | HeldColumnReason,
): ScopeRefusal => {
  switch (resolution.type) {
    case "unresolved":
      if (resolution.label === null) {
        return {
          ok: false,
          status: 400,
          code: PLAYBOOK_RUN_FAILURE_CODE.SCOPE_UNRESOLVED,
          retryable: false,
          hint: "Choose another document type for the playbook. An approved playbook runs on its approved scope until it is approved again.",
          message:
            "This playbook is scoped to a document type that no longer exists. Nothing was changed.",
        };
      }
      return {
        ok: false,
        status: 400,
        code: PLAYBOOK_RUN_FAILURE_CODE.SCOPE_UNRESOLVED,
        playbookType: { current: resolution.label },
        retryable: false,
        hint: "Add the document type's current name to the options of the matter's Document Type column and classify the documents, or change the playbook document-type scope before running it. An approved playbook runs on its approved scope until it is approved again.",
        message:
          "This playbook is scoped to a document type whose current name the matter's Document Type column does not offer. Nothing was changed.",
      };
    case "renamed":
      return {
        ok: false,
        status: 409,
        code: PLAYBOOK_RUN_FAILURE_CODE.DOCUMENT_TYPE_RENAMED,
        playbookType: {
          current: resolution.label,
          columns: resolution.columnsLabel,
        },
        retryable: false,
        hint: "Give the document type, or the playbook's document-type scope, back what the columns use, then run the playbook again. To start over under the current name, delete the playbook's columns in this matter first; their answers are deleted with them. The matter's Document Type column must then offer the current name and the documents must be classified again.",
        message: `The playbook's columns in this matter are for the document type "${resolution.columnsLabel}", and the playbook is now for "${resolution.label}". Nothing was changed.`,
      };
    case "nameless":
      return {
        ok: false,
        status: 400,
        code: PLAYBOOK_RUN_FAILURE_CODE.SCOPE_UNRESOLVED,
        retryable: false,
        hint: "Create a document type with that name, or change which document type the columns apply to. Their answers stay as they are.",
        message: `These columns wait for documents of the type "${resolution.columnsLabel}", and the organization has no document type of that name. Nothing was changed.`,
      };
    default:
      resolution satisfies never;
      return panic("Unhandled document type gate", resolution);
  }
};

type ColumnRunArgs = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  /** All columns of the matter when none are named. */
  propertyIds?: readonly SafeId<"property">[] | undefined;
};

/** Why a run of these columns must not start, or null. */
export const columnRunRefusal = async (
  args: ColumnRunArgs,
): Promise<ScopeRefusal | null> =>
  (await readHeldColumns(args)).at(0)?.refusal ?? null;

/**
 * The playbook columns a run has to leave as they are, each with the reason. A
 * column run rewrites no gate but follows the stored one, and a document that
 * no longer matches it loses its answer. A name the playbook's type has or had
 * goes on for as long as the classifier offers one of its names. Another name
 * was given up in a rename nobody kept, or belongs to the type the playbook
 * was for: its columns go on while sorting can only give the documents that
 * name, and are held once the classifier no longer offers it, or offers the
 * playbook's type beside it. The columns of a playbook without a type are held
 * while the name they wait for is no type's: which other names meant the same
 * type went with it. A column without a gate depends on no type name.
 */
export const readHeldColumns = async ({
  tx,
  workspaceId,
  organizationId,
  propertyIds,
}: ColumnRunArgs): Promise<
  { propertyId: SafeId<"property">; refusal: ScopeRefusal }[]
> => {
  const classifier = await resolveDocTypeClassifier(tx, workspaceId);
  if (!classifier) {
    return [];
  }
  const gated = await readGatedTypeNames({
    tx,
    workspaceId,
    classifierId: classifier.id,
    columns: and(
      // The columns of a deleted playbook keep their gate and answers.
      isNotNull(properties.playbookSourceId),
      // A start that names no column runs them all, an empty list included.
      propertyIds === undefined || propertyIds.length === 0
        ? undefined
        : inArray(properties.id, propertyIds),
    ),
  });
  if (gated.length === 0) {
    return [];
  }
  const types = await readDocumentTypes(tx, organizationId);
  const typeKeys = await readPlaybookTypeKeys({
    tx,
    organizationId,
    playbookIds: [
      ...new Set(
        gated.flatMap(({ playbookId }) =>
          playbookId === null ? [] : [playbookId],
        ),
      ),
    ],
  });
  return gated.flatMap(({ propertyId, playbookId, typeName }) => {
    const typeKey = playbookId === null ? undefined : typeKeys.get(playbookId);
    // A playbook without a type, or whose type was deleted, has none.
    const playbookType = types.find(({ key }) => key === typeKey);
    const reason = heldColumnReason({
      types,
      playbookType,
      typeName,
      offeredNames: classifier.offeredNames,
    });
    return reason === null
      ? []
      : [{ propertyId, refusal: scopeRefusal(reason) }];
  });
};

/** The key of the document type each playbook runs for; a playbook without a
 *  type has none. */
const readPlaybookTypeKeys = async ({
  tx,
  organizationId,
  playbookIds,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  playbookIds: SafeId<"playbookDefinition">[];
}): Promise<Map<SafeId<"playbookDefinition">, string>> => {
  if (playbookIds.length === 0) {
    return new Map();
  }
  const definitions = await tx.query.playbookDefinitions.findMany({
    where: {
      organizationId: { eq: organizationId },
      id: { in: playbookIds },
    },
    columns: { id: true, name: true, positions: true, scope: true },
    limit: LIMITS.playbookDefinitionsCount,
  });
  const approvedVersions = await loadLatestApprovedVersions({
    tx,
    organizationId,
    playbookDefinitionIds: playbookIds,
  });
  return new Map(
    definitions.flatMap((definition) => {
      const { definitionSnapshot } = resolvePlaybookPin({
        definition,
        latestApprovedVersion: approvedVersions.get(definition.id) ?? null,
      });
      const documentTypeKey = definitionSnapshot.scope?.documentTypeKey;
      return documentTypeKey ? [[definition.id, documentTypeKey] as const] : [];
    }),
  );
};

export type MaterializePlaybookRunResult =
  | { ok: true; materializedPropertyIds: SafeId<"property">[] }
  | ScopeRefusal
  | {
      ok: false;
      status: 400;
      code: typeof PLAYBOOK_RUN_FAILURE_CODE.PROPERTIES_LIMIT;
      message: string;
    }
  | {
      ok: false;
      status: 422;
      code: typeof FILE_PROPERTY_TYPE_IMMUTABLE_CODE;
      retryable: false;
      message: string;
      hint: string;
    }
  | ReturnType<typeof optionInUseRefusal>;

type MaterializePlaybookRunArgs = {
  tx: Pick<
    PgAsyncDatabase<PgQueryResultHKT>,
    "select" | "insert" | "delete" | "execute" | "$count"
  > &
    Pick<Transaction, "query" | "rollback">;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  playbookId: SafeId<"playbookDefinition">;
  positions: readonly Position[];
  scope: PlaybookScope | null;
  recordAuditEvent: AuditRecorder;
  // Extra context merged onto the EXECUTE audit row. An auto-routed run passes a
  // system/trigger marker so the row is distinguishable from a manual run; a
  // manual run omits it and the row stays exactly as before.
  auditMetadata?: Record<string, unknown>;
};

// Materialize one playbook's ASK + verdict columns (and their dependencies:
// the file input, the doc-type gate, and the verdict→ask edge) into the
// workspace, upserting in place by `playbookSourceId` so a re-run maps back to
// the same columns instead of duplicating them. Returns the ids to extract;
// the caller starts the workflow once over the union across playbooks. Shared
// by the single-playbook run and the auto-run batch so the materialization
// rules cannot drift between the two surfaces.
export const materializePlaybookRun = async ({
  tx,
  workspaceId,
  organizationId,
  playbookId,
  positions,
  scope,
  recordAuditEvent,
  auditMetadata,
}: MaterializePlaybookRunArgs): Promise<MaterializePlaybookRunResult> => {
  if (positions.length === 0) {
    return { ok: true, materializedPropertyIds: [] };
  }

  await lockWorkspaceLifecycle(tx, workspaceId);

  // When the playbook is scoped to a document type, gate every materialized
  // column on the workspace's "Document Type" classifier so only matching
  // documents extract/grade. Null = ungated fallback.
  // Resolve the document-type gate (null when the playbook is unscoped). A
  // scoped playbook whose classifier does not resolve is rejected rather than
  // materialized ungated (which would grade every document); the auto-run path
  // already skips scoped playbooks in that case.
  const gateResult = await resolveScopedGate({
    tx,
    workspaceId,
    organizationId,
    scope,
    playbook: { id: playbookId, positions },
  });
  if (!gateResult.ok) {
    return gateResult;
  }
  const docTypeGate = gateResult.gate;

  // Drop disabled positions before materializing. A disabled position emits no
  // columns; any it previously owned falls out of the emitted set below and is
  // deleted as obsolete, so toggling `enabled` off tears its columns down.
  const enabledPositions = selectEnabledPositions(positions);

  const clauseSnapshots = await loadClauseSnapshots(
    tx,
    organizationId,
    enabledPositions,
  );

  // The AI extraction batch only receives files that are among a property's
  // dependency inputs (generate-batch resolves documents from `batch.inputs`),
  // so every AI ASK column must depend on the workspace's file column to
  // actually read the document.

  const systemFileProperty = await tx.query.properties.findFirst({
    where: {
      workspaceId: { eq: workspaceId },
      system: { eq: true },
    },
    columns: { id: true, content: true },
  });
  // The workspace's system file property is a structural invariant every AI ASK
  // column depends on to read the document; a missing or non-file one means the
  // workspace was provisioned wrong, so fail fast rather than materialize columns
  // that can never receive their document input.
  if (!systemFileProperty || systemFileProperty.content.type !== "file") {
    panic("Workspace system file property is missing or not a file column");
  }
  const sourceIds = enabledPositions.map((position) => position.sourceId);
  const owned = await lockPlaybookColumns(tx, {
    workspaceId,
    playbookId,
    sourceIds,
  });

  // ASK vs verdict materialized columns share a position's sourceId; the tool
  // type disambiguates which existing row to update in place.
  const askIdBySourceId = new Map<string, SafeId<"property">>();
  const askContentBySourceId = new Map<
    string,
    (typeof owned)[number]["content"]
  >();
  const verdictIdBySourceId = new Map<string, SafeId<"property">>();
  for (const row of owned) {
    if (row.playbookSourceId === null) {
      continue;
    }
    if (row.tool.type === "playbook-verdict") {
      verdictIdBySourceId.set(row.playbookSourceId, row.id);
    } else {
      askIdBySourceId.set(row.playbookSourceId, row.id);
      askContentBySourceId.set(row.playbookSourceId, row.content);
    }
  }

  const existingCount = await tx.$count(
    properties,
    eq(properties.workspaceId, workspaceId),
  );

  const askRows: (typeof properties.$inferInsert)[] = [];
  const verdictRows: (typeof properties.$inferInsert)[] = [];
  const dependencyRows: (typeof propertyDependencies.$inferInsert)[] = [];
  const materializedPropertyIds: SafeId<"property">[] = [];
  const verdictPropertyIds: SafeId<"property">[] = [];
  let newCount = 0;

  for (const position of enabledPositions) {
    const ask = resolveEffectiveAsk(position);
    const storedContent = askContentBySourceId.get(position.sourceId);
    if (
      storedContent &&
      isFileProperty(storedContent) !== isFileProperty(ask.content)
    ) {
      return {
        ok: false,
        status: 422,
        code: FILE_PROPERTY_TYPE_IMMUTABLE_CODE,
        retryable: false,
        message:
          "File property types cannot be changed. Keep the existing type; create a custom property for other values.",
        hint: "Keep the existing ASK content.type, or add a new playbook position for values of another type.",
      };
    }
    const askTool = buildAskTool(ask);
    const askId =
      askIdBySourceId.get(position.sourceId) ?? createSafeId<"property">();
    if (!askIdBySourceId.has(position.sourceId)) {
      newCount += 1;
    }

    askRows.push({
      id: askId,
      workspaceId,
      name: position.issue,
      content: ask.content,
      tool: askTool,
      kinds: propertyKindsForTool(askTool),
      status: askTool.type === "ai-model" ? "stale" : "fresh",
      playbookSourceId: position.sourceId,
      playbookDefinitionId: playbookId,
    });
    materializedPropertyIds.push(askId);

    if (askTool.type === "ai-model") {
      const inputs = requireComputedColumnInputs({
        candidates: [systemFileProperty],
        inputs: [],
      });
      if (Result.isError(inputs)) {
        panic(inputs.error.message);
      }
      pushEach(
        dependencyRows,
        inputs.value.map(({ dependsOnPropertyId, condition }) => ({
          workspaceId,
          propertyId: askId,
          dependsOnPropertyId,
          condition,
        })),
      );
    }

    // Gate the ASK column on the document-type classifier so a non-matching
    // document never extracts (the condition short-circuits its computation in
    // the trigger engine).
    if (docTypeGate !== null) {
      dependencyRows.push({
        workspaceId,
        propertyId: askId,
        dependsOnPropertyId: docTypeGate.propertyId,
        condition: columnGateCondition(docTypeGate, askId),
      });
    }

    // Extract-only positions materialize a value column with no verdict, and a
    // reference standard has no ladder a verdict column could hold: it is
    // graded against the document's own blocks, which the files-table path
    // never reads.
    if (!isTierStandard(position)) {
      continue;
    }
    const gradedPosition: TierStandardPosition = position;

    const verdictId =
      verdictIdBySourceId.get(position.sourceId) ?? createSafeId<"property">();
    if (!verdictIdBySourceId.has(position.sourceId)) {
      newCount += 1;
    }
    verdictPropertyIds.push(verdictId);

    const verdictTool = buildVerdictTool({
      askPropertyId: askId,
      sourceId: gradedPosition.sourceId,
      rule: gradedPositionRule(gradedPosition),
      severity: gradedPosition.severity,
      tiers: resolveTiers(gradedPosition, clauseSnapshots),
    });
    verdictRows.push({
      id: verdictId,
      workspaceId,
      name: `${position.issue} (verdict)`.slice(0, 256),
      content: buildVerdictContent(),
      tool: verdictTool,
      kinds: propertyKindsForTool(verdictTool),
      status: "stale",
      playbookSourceId: position.sourceId,
      playbookDefinitionId: playbookId,
    });
    materializedPropertyIds.push(verdictId);

    // The verdict is graded after its ASK extraction; the DAG schedules it a
    // level later via this dependency (no gate condition).
    dependencyRows.push({
      workspaceId,
      propertyId: verdictId,
      dependsOnPropertyId: askId,
      condition: null,
    });

    // The verdict inherits the gate transitively via its ASK dependency, but
    // gating it directly skips non-matching documents entirely rather than
    // grading a missing ASK value.
    if (docTypeGate !== null) {
      dependencyRows.push({
        workspaceId,
        propertyId: verdictId,
        dependsOnPropertyId: docTypeGate.propertyId,
        condition: columnGateCondition(docTypeGate, verdictId),
      });
    }
  }

  const upsertProperties = async (rows: (typeof properties.$inferInsert)[]) => {
    if (rows.length === 0) {
      return;
    }
    // audit: skip — the playbook run is audited once via recordAuditEvent in
    // the enclosing transaction; this helper only upserts materialized rows.
    await tx
      .insert(properties)
      .values(rows)
      .onConflictDoUpdate({
        target: properties.id,
        set: {
          name: sql`excluded.name`,
          content: sql`excluded.content`,
          tool: sql`excluded.tool`,
          kinds: sql`excluded.kinds`,
          status: sql`excluded.status`,
          playbookDefinitionId: sql`excluded.playbook_definition_id`,
          // An edit begun before the run then has to read the column again.
          updatedAt: new Date(),
        },
      });
  };

  const emittedAskIds = new Set(askRows.map((row) => row.id));
  const emittedVerdictIds = new Set(verdictPropertyIds);
  const obsoleteVerdictIds = [...verdictIdBySourceId.values()].filter(
    (id) => !emittedVerdictIds.has(id),
  );
  const obsoleteAskIds = [...askIdBySourceId.values()].filter(
    (id) => !emittedAskIds.has(id),
  );
  const retainedCount =
    existingCount - obsoleteVerdictIds.length - obsoleteAskIds.length;
  if (retainedCount + newCount > LIMITS.propertiesCount) {
    return {
      ok: false,
      status: 400,
      code: PLAYBOOK_RUN_FAILURE_CODE.PROPERTIES_LIMIT,
      message: "Properties limit reached",
    };
  }

  const nextContents = new Map(
    [...askRows, ...verdictRows].map((row) => [row.id, row.content]),
  );
  const optionsInUse = await findOptionsInUse({
    tx,
    workspaceId,
    changes: owned.flatMap(({ id, content }) => {
      const next = nextContents.get(id);
      return next === undefined
        ? []
        : [{ propertyId: id, previous: content, next }];
    }),
    rewritten: new Set([
      ...materializedPropertyIds,
      ...obsoleteVerdictIds,
      ...obsoleteAskIds,
    ]),
  });
  if (optionsInUse) {
    return optionInUseRefusal(optionsInUse);
  }

  // ASK rows first so the verdict rows' `askPropertyId` FK targets exist.
  await upsertProperties(askRows);
  await upsertProperties(verdictRows);

  // Drop columns this pass no longer produces: verdicts for positions edited
  // back to extract-only, and both ASK/verdict columns for removed positions.
  // The order the two kinds come down in is the helper's business.
  await deletePlaybookColumns({
    tx,
    workspaceId,
    verdictIds: obsoleteVerdictIds,
    askIds: obsoleteAskIds,
  });

  // Replace the materialized columns' dependencies wholesale: clear the existing
  // edges for every ASK/verdict id this run owns, then insert the current set.
  // An upsert alone would leave behind edges the run no longer emits — e.g. a
  // playbook narrowed from a document-type scope back to All keeps its stale
  // classifier gate, or an ASK flipped AI→manual keeps its file dependency — so
  // the workflow planner would keep gating/skipping under the old wiring.
  const materializedIds = materializedPropertyIds;
  if (materializedIds.length > 0) {
    await tx
      .delete(propertyDependencies)
      .where(
        and(
          eq(propertyDependencies.workspaceId, workspaceId),
          inArray(propertyDependencies.propertyId, materializedIds),
        ),
      );
  }

  if (dependencyRows.length > 0) {
    await tx.insert(propertyDependencies).values(dependencyRows);
  }

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.EXECUTE,
    resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
    resourceId: playbookId,
    changes: {
      run: {
        old: null,
        new: { materializedPropertyCount: materializedPropertyIds.length },
      },
    },
    ...(auditMetadata && { metadata: auditMetadata }),
  });

  return { ok: true, materializedPropertyIds };
};

import { panic, Result, TaggedError } from "better-result";

import type { ConditionNode } from "@stll/conditions";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { PropertyStatus } from "@/api/db/schema";
import type {
  AiExtractablePropertyContent,
  AIModelTool,
  PlaybookVerdictTool,
  PropertyContent,
  PropertyTool,
} from "@/api/db/schema-validators";
import { isAiExtractablePropertyContent } from "@/api/db/schema-validators";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import { parseStoredCondition } from "@/api/lib/conditions/parse-stored";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedPropertyId } from "@/api/lib/safe-id-boundaries";
import type { AnswerShape } from "@/api/lib/workflow/ai-answer-schema";
import { answerShapeForRule } from "@/api/lib/workflow/position-runtime";

/**
 * Whether a property is queued for the workflow to (re)compute it.
 *
 * Exhaustive over `PropertyStatus` so adding a future status (e.g.
 * "computing", "errored") becomes a TS compile error here — the
 * planner can't silently skip new states and leave callers stuck
 * on optimistic pending forever.
 */
const needsComputation = (status: PropertyStatus): boolean => {
  switch (status) {
    case "stale":
      return true;
    case "fresh":
      return false;
    default: {
      status satisfies never;
      return panic(`Unhandled property status: ${String(status)}`);
    }
  }
};

type DependencySignature = string; // Sorted, joined property IDs

const toPropertyId = (value: string) => brandPersistedPropertyId(value);

export type BatchPropertyDependency = {
  dependsOnPropertyId: string;
  condition: ConditionNode | null;
};

type BatchPropertyBase = {
  id: SafeId<"property">;
  status: PropertyStatus;
  content: AiExtractablePropertyContent;
  dependencies: BatchPropertyDependency[];
};

// An extraction column the LLM fills from the document.
export type AIBatchProperty = BatchPropertyBase & {
  tool: AIModelTool;
  answerShape: AnswerShape;
};

// A derived verdict column graded after its ASK extraction (see
// `playbookVerdictToolSchema`). Carried in the same batch machinery as
// `AIBatchProperty` but dispatched to the verdict engine, never the LLM
// extraction path.
export type VerdictBatchProperty = BatchPropertyBase & {
  tool: PlaybookVerdictTool;
};

export type BatchProperty = AIBatchProperty | VerdictBatchProperty;

/**
 * The tool types a run computes. `needsComputation` answers whether a column is
 * owed work; this answers which kinds can be owed it, and the straggler
 * catch-up reads the same list to decide whether a finished run left the
 * workspace owing anything. Bound to the plan's own union, so a tool type the
 * planner never schedules cannot be listed here.
 */
export const COMPUTED_PROPERTY_TOOL_TYPES = [
  "ai-model",
  "playbook-verdict",
] as const satisfies readonly BatchProperty["tool"]["type"][];

export type PropertyBatch = {
  id: string;
  inputs: SafeId<"property">[];
  properties: BatchProperty[];
};

export type ExecutionLevel = PropertyBatch[];

class ComputedColumnPlanError extends TaggedError("ComputedColumnPlanError")<{
  message: string;
  code: "ai-column-input-required";
  propertyIds: string[];
}> {}

export type ExecutionPlanProperty = {
  id: SafeId<"property">;
  status: PropertyStatus;
  content: PropertyContent;
  tool: PropertyTool;
};

export type PropertyDependencyEdge = {
  propertyId: string;
  dependsOnPropertyId: string;
  condition: ConditionNode | null;
};

type DependencyGraph = {
  propertyDependenciesMap: Map<string, BatchPropertyDependency[]>;
  dependsOn: Map<string, Set<string>>;
  inDegree: Map<string, number>;
  dependents: Map<string, string[]>;
  propertyIds: Set<string>;
  /** The shape each verdict column asks of the ask column it reads. */
  answerShapeByAskId: Map<string, AnswerShape>;
};

type ExecutionPlanData = {
  properties: ExecutionPlanProperty[];
  dependencies: PropertyDependencyEdge[];
};

export const getExecutionPlanData = async (
  workspaceId: SafeId<"workspace">,
  scopedDb: ScopedDb,
): Promise<ExecutionPlanData> => {
  const propertiesResult = await scopedDb((tx) =>
    tx.query.properties.findMany({
      columns: {
        id: true,
        status: true,
        content: true,
        tool: true,
      },
      with: {
        dependencies: {
          columns: {
            dependsOnPropertyId: true,
            condition: true,
          },
        },
      },
      where: {
        workspaceId: { eq: workspaceId },
      },
      limit: LIMITS.propertiesCount,
    }),
  );

  const allProperties: ExecutionPlanProperty[] = propertiesResult.map(
    (property) => ({
      id: property.id,
      status: property.status,
      content: property.content,
      tool: property.tool,
    }),
  );

  const edges: PropertyDependencyEdge[] = propertiesResult.flatMap((property) =>
    property.dependencies.flatMap((dep) => {
      const parsed = parseStoredCondition(
        dep.condition,
        dep.dependsOnPropertyId,
      );
      if (parsed.status === "invalid") {
        return [];
      }
      return [
        {
          propertyId: property.id,
          dependsOnPropertyId: dep.dependsOnPropertyId,
          condition: parsed.condition,
        },
      ];
    }),
  );

  return { properties: allProperties, dependencies: edges };
};

export const buildDependencyGraph = ({
  properties,
  dependencies,
}: ExecutionPlanData): DependencyGraph => {
  const propertyDependenciesMap = new Map<string, BatchPropertyDependency[]>();

  for (const edge of dependencies) {
    if (!propertyDependenciesMap.has(edge.propertyId)) {
      propertyDependenciesMap.set(edge.propertyId, []);
    }
    propertyDependenciesMap.get(edge.propertyId)?.push({
      dependsOnPropertyId: edge.dependsOnPropertyId,
      condition: edge.condition,
    });
  }

  const propertyIds = new Set(properties.map((p) => p.id));

  const dependsOn = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const id of propertyIds) {
    dependsOn.set(id, new Set());
    inDegree.set(id, 0);
    dependents.set(id, []);
  }

  for (const edge of dependencies) {
    dependsOn.get(edge.propertyId)?.add(edge.dependsOnPropertyId);
    inDegree.set(edge.propertyId, (inDegree.get(edge.propertyId) ?? 0) + 1);
    dependents.get(edge.dependsOnPropertyId)?.push(edge.propertyId);
  }

  // An ask read by several verdicts answers in the shape they all accept. A
  // text answer cannot be both a summary and the value a check reads, so it
  // stays the value. Any other type answers in that type on every shape, so it
  // takes the shape that cites every block a tier match needs.
  const textPropertyIds = new Set<string>(
    properties
      .filter(({ content }) => content.type === "text")
      .map(({ id }) => id),
  );
  const answerShapeByAskId = new Map<string, AnswerShape>();
  for (const { tool } of properties) {
    if (tool.type !== "playbook-verdict") {
      continue;
    }
    const shape = answerShapeForRule(tool.rule);
    const shared = answerShapeByAskId.get(tool.askPropertyId);
    const sharedByBoth = textPropertyIds.has(tool.askPropertyId)
      ? "value"
      : "clause-summary";
    answerShapeByAskId.set(
      tool.askPropertyId,
      shared === undefined || shared === shape ? shape : sharedByBoth,
    );
  }

  return {
    answerShapeByAskId,
    propertyDependenciesMap,
    dependsOn,
    inDegree,
    dependents,
    propertyIds,
  };
};

export const buildLevelBatches = (
  levelPropertyIds: string[],
  propertiesById: Map<string, ExecutionPlanProperty>,
  graph: DependencyGraph,
): PropertyBatch[] => {
  const signatureToProperties = new Map<DependencySignature, BatchProperty[]>();

  for (const propId of levelPropertyIds) {
    const deps = graph.dependsOn.get(propId) ?? new Set();
    const signature = [...deps].toSorted().join(",");

    if (!signatureToProperties.has(signature)) {
      signatureToProperties.set(signature, []);
    }

    const property = propertiesById.get(propId);
    if (!property) {
      panic("Property in dependency graph not found");
    }

    if (
      !isAiExtractablePropertyContent(property.content) ||
      !needsComputation(property.status)
    ) {
      continue;
    }

    const dependencies = arrayOrEmpty(
      graph.propertyDependenciesMap.get(propId),
    );
    const base = {
      id: property.id,
      status: property.status,
      content: property.content,
      dependencies,
    };

    // ai-model columns run the LLM extraction; playbook-verdict columns are
    // graded by the verdict engine after their ASK dependency resolves. Both
    // ride the same batch/level machinery so the DAG schedules a verdict in a
    // later level than the ASK property it depends on. manual-input columns
    // are user-entered and never computed.
    // Two separate narrowing branches (not a shared else-if) so TS resolves
    // property.tool to a single discriminated-union member for each push; it
    // cannot distribute AIModelTool | PlaybookVerdictTool across the spread.
    const computed = signatureToProperties.get(signature);
    if (property.tool.type === "ai-model") {
      computed?.push({
        ...base,
        tool: property.tool,
        answerShape: graph.answerShapeByAskId.get(propId) ?? "value",
      });
    }
    if (property.tool.type === "playbook-verdict") {
      computed?.push({ ...base, tool: property.tool });
    }
  }

  const batches: PropertyBatch[] = [];
  for (const [signature, batchProperties] of signatureToProperties) {
    if (batchProperties.length > 0) {
      batches.push({
        id: Bun.randomUUIDv7(),
        inputs: signature ? signature.split(",").map(toPropertyId) : [],
        properties: batchProperties,
      });
    }
  }

  return batches;
};

export const getPropertyExecutionPlan = ({
  properties,
  dependencies,
}: ExecutionPlanData): Result<ExecutionLevel[], ComputedColumnPlanError> => {
  const propertyIdsWithDependencies = new Set(
    dependencies.map(({ propertyId }) => propertyId),
  );
  const inputlessComputedPropertyIds = properties
    .filter(
      ({ id, tool }) =>
        (tool.type === "ai-model" || tool.type === "playbook-verdict") &&
        !propertyIdsWithDependencies.has(id),
    )
    .map(({ id }) => id);
  if (inputlessComputedPropertyIds.length > 0) {
    return Result.err(
      new ComputedColumnPlanError({
        code: "ai-column-input-required",
        message: "Stored computed columns have no input dependencies",
        propertyIds: inputlessComputedPropertyIds,
      }),
    );
  }

  const graph = buildDependencyGraph({ properties, dependencies });
  const propertiesById = new Map(properties.map((p) => [p.id, p]));

  const levels: ExecutionLevel[] = [];
  let currentLevelIds = [...graph.propertyIds].filter(
    (id) => graph.inDegree.get(id) === 0,
  );

  while (currentLevelIds.length > 0) {
    levels.push(buildLevelBatches(currentLevelIds, propertiesById, graph));

    const nextLevelIds: string[] = [];
    for (const current of currentLevelIds) {
      const dependents = graph.dependents.get(current) ?? new Set<string>();
      for (const dependent of dependents) {
        const newDegree = (graph.inDegree.get(dependent) ?? 1) - 1;
        graph.inDegree.set(dependent, newDegree);
        if (newDegree === 0) {
          nextLevelIds.push(dependent);
        }
      }
    }
    currentLevelIds = nextLevelIds;
  }

  // The first level contains user-entered source properties only.
  return Result.ok(levels.slice(1));
};

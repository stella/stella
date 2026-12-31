import { Result } from "better-result";
import { deepEquals } from "bun";
import { eq, inArray } from "drizzle-orm";
import type { GetColumnData } from "drizzle-orm";
import * as v from "valibot";

import {
  FILE_PROPERTY_TYPE_IMMUTABLE_CODE,
  isFileProperty,
} from "@stll/api-contract/property-policy";

import { properties, propertyDependencies } from "@/api/db/schema";
import type { PropertyRole } from "@/api/db/schema";
import {
  aiModelToolSchema,
  manualInputToolSchema,
  scalarPropertyContentSchema,
} from "@/api/db/schema-validators";
import type { PropertyContent, PropertyTool } from "@/api/db/schema-validators";
import { comparePropertiesForStale } from "@/api/handlers/properties/utils";
import { propertyRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { tConditionNode } from "@/api/lib/conditions/contract";
import {
  displayNameSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import {
  lockPropertyForUpdate,
  lockWorkspaceLifecycle,
} from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { serializeAITool } from "@/api/lib/markdown/ai-tool";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { requireComputedColumnInputs } from "@/api/lib/properties/computed-column-input";
import { computedColumnInputHandlerError } from "@/api/lib/properties/computed-column-input-handler-error";
import {
  DOCUMENT_TYPE_CLASSIFIER_ROLE,
  isDocumentTypeClassifierProperty,
  isDocumentTypeClassifierShape,
} from "@/api/lib/properties/create-schema";
import {
  assertPropertyDependencyReadWithinLimit,
  dependencyCountExceedsCap,
  PROPERTY_DEPENDENCY_LIMITS,
  propertyDependencyReadLimit,
} from "@/api/lib/properties/dependency-limits";
import {
  findOptionsInUse,
  optionInUseRefusal,
} from "@/api/lib/properties/options-in-use";
import { propertyKindsForUpdate } from "@/api/lib/properties/property-kinds";
import { UPDATE_PROPERTY_TABLE_ANALYSIS_ACCESS } from "@/api/lib/properties/table-analysis-access";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

type PropertyWithDeps = {
  id: SafeId<"property">;
  name: string;
  content: PropertyContent;
  tool: PropertyTool;
  role: PropertyRole | null;
  dependencies: { dependsOnPropertyId: SafeId<"property"> }[];
};

const resolveUpdatedClassifierRole = ({
  content,
  name,
  oldProperty,
  preserveLegacyIdentity,
  tool,
}: {
  content: PropertyContent;
  name: string;
  oldProperty: Pick<PropertyWithDeps, "content" | "name" | "role" | "tool">;
  preserveLegacyIdentity: boolean;
  tool: PropertyTool;
}): PropertyRole | null => {
  const hadClassifierIdentity =
    oldProperty.role === DOCUMENT_TYPE_CLASSIFIER_ROLE ||
    (preserveLegacyIdentity &&
      isDocumentTypeClassifierProperty({
        content: oldProperty.content,
        name: oldProperty.name,
        role: null,
        tool: oldProperty.tool,
      }));

  if (hadClassifierIdentity) {
    return isDocumentTypeClassifierShape({ content, tool })
      ? DOCUMENT_TYPE_CLASSIFIER_ROLE
      : null;
  }

  if (isDocumentTypeClassifierProperty({ content, name, role: null, tool })) {
    return DOCUMENT_TYPE_CLASSIFIER_ROLE;
  }

  return null;
};

const isTaggedDocumentTypeClassifier = (
  property: Pick<PropertyWithDeps, "content" | "name" | "role" | "tool">,
): boolean =>
  property.role === DOCUMENT_TYPE_CLASSIFIER_ROLE &&
  isDocumentTypeClassifierProperty({
    content: property.content,
    name: property.name,
    role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
    tool: property.tool,
  });

const isLegacyDocumentTypeClassifier = (
  property: Pick<PropertyWithDeps, "content" | "name" | "role" | "tool">,
): boolean =>
  isDocumentTypeClassifierProperty({
    content: property.content,
    name: property.name,
    role: null,
    tool: property.tool,
  });

/**
 * Collect all transitive dependents of `rootId` via BFS.
 * Returns the set of property IDs that transitively depend
 * on `rootId` (excludes `rootId` itself).
 */
const getTransitiveDependents = (
  rootId: SafeId<"property">,
  allProperties: PropertyWithDeps[],
): Set<SafeId<"property">> => {
  const dependents = new Map<SafeId<"property">, SafeId<"property">[]>();
  for (const prop of allProperties) {
    for (const dep of prop.dependencies) {
      const list = dependents.get(dep.dependsOnPropertyId);
      if (list) {
        list.push(prop.id);
      } else {
        dependents.set(dep.dependsOnPropertyId, [prop.id]);
      }
    }
  }

  const visited = new Set<SafeId<"property">>();
  const storedQueue = dependents.get(rootId);
  const queue = arrayOrEmpty(storedQueue);

  for (const id of queue) {
    if (visited.has(id)) {
      continue;
    }
    visited.add(id);
    const storedDependents = dependents.get(id);
    const nextDependents = arrayOrEmpty(storedDependents);
    for (const next of nextDependents) {
      queue.push(next);
    }
  }

  return visited;
};

const hasCircularDependency = ({
  propertyId,
  allProperties,
  proposedInputs,
}: {
  propertyId: SafeId<"property">;
  allProperties: PropertyWithDeps[];
  proposedInputs: SafeId<"property">[];
}): boolean => {
  const dependencyGraph = new Map<SafeId<"property">, SafeId<"property">[]>();

  for (const property of allProperties) {
    if (property.id === propertyId) {
      continue;
    }

    dependencyGraph.set(
      property.id,
      property.dependencies.map((d) => d.dependsOnPropertyId),
    );
  }

  dependencyGraph.set(propertyId, proposedInputs);

  const detectCycle = (
    startId: SafeId<"property">,
    visited: Set<SafeId<"property">>,
  ): boolean => {
    if (startId === propertyId) {
      return true;
    }

    if (visited.has(startId)) {
      return false;
    }

    visited.add(startId);

    const storedInputIds = dependencyGraph.get(startId);
    const inputIds = arrayOrEmpty(storedInputIds);
    for (const inputId of inputIds) {
      if (detectCycle(inputId, visited)) {
        return true;
      }
    }

    return false;
  };

  for (const inputId of proposedInputs) {
    if (inputId === propertyId) {
      return true;
    }

    if (detectCycle(inputId, new Set())) {
      return true;
    }
  }

  return false;
};

type PropertyUpdatePlanInput = {
  previous: Pick<PropertyWithDeps, "name" | "role" | "tool"> & {
    kinds: GetColumnData<typeof properties.kinds>;
    status: GetColumnData<typeof properties.status>;
    playbookSourceId: GetColumnData<typeof properties.playbookSourceId>;
  };
  next: Pick<PropertyWithDeps, "name" | "role" | "tool" | "content">;
  extractionChanged: boolean;
  storedDependencyCount: number;
};

const planPropertyUpdate = ({
  previous,
  next,
  extractionChanged,
  storedDependencyCount,
}: PropertyUpdatePlanInput) => {
  // A manual playbook column keeps its classifier gates even after the
  // definition is deleted. Its composer cannot round-trip those inputs.
  const preserveGates =
    previous.playbookSourceId !== null && next.tool.type === "manual-input";
  const rewriteDependencies =
    !preserveGates &&
    (extractionChanged ||
      (next.tool.type === "manual-input" && storedDependencyCount > 0));
  const kinds = propertyKindsForUpdate({ previous, next: next.tool });

  // Extraction compares a verdict like a manual tool. A tool change, a
  // classifier tag or a scope correction still needs a write.
  if (
    !extractionChanged &&
    !rewriteDependencies &&
    previous.tool.type === next.tool.type &&
    previous.name === next.name &&
    previous.role === next.role &&
    deepEquals(previous.kinds, kinds)
  ) {
    return null;
  }

  // Only recomputation can make an outstanding extraction fresh.
  const status = extractionChanged ? "stale" : previous.status;
  return { values: { ...next, kinds, status }, rewriteDependencies };
};

const updatePropertyBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  name: displayNameSchema(),
  content: scalarPropertyContentSchema,
  tool: v.union([
    v.intersect([
      aiModelToolSchema,
      v.object({
        dependencies: v.pipe(
          v.array(
            v.object({
              dependsOnPropertyId: resourceIdSchema("property"),
              condition: v.nullable(tConditionNode),
            }),
          ),
          v.maxLength(PROPERTY_DEPENDENCY_LIMITS.perProperty),
        ),
      }),
    ]),
    manualInputToolSchema,
  ]),
});

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "updatedAt", field: "expectedUpdatedAt" },
  description:
    "Pass expectedUpdatedAt from list_properties. " +
    "Replace one property's name, value type, and tool (an AI prompt with " +
    "its dependencies, or manual input) in a matter. A change that affects " +
    "extraction marks the column, and every column that transitively depends " +
    "on it, stale so the next run recomputes them. Refused on a circular " +
    "dependency, on a second document-type classifier, on a file property " +
    "without a manual-input tool, and on a select fallback that is not one " +
    "of the supplied options. The dependency rows of a playbook-materialized " +
    "manual column are preserved rather than rewritten. File types cannot be " +
    "changed to or from another type. Keep the existing type when renaming; " +
    "use properties.create for a custom column with another value type.",
  permissions: { property: ["update"] },
  featureAccess: UPDATE_PROPERTY_TABLE_ANALYSIS_ACCESS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: propertyRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  params: workspaceParams({ propertyId: resourceIdSchema("property") }),
  body: updatePropertyBodySchema,
} satisfies WorkspaceHandlerConfig;

const updateProperty = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    params: { propertyId },
    body,
    recordAuditEvent,
  }) {
    const { name, content } = body;

    if (
      (content.type === "single-select" || content.type === "multi-select") &&
      content.fallback !== null &&
      !content.options.some((option) => option.value === content.fallback)
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Fallback must match one of the supplied options",
        }),
      );
    }

    const tool =
      body.tool.type === "ai-model" ? serializeAITool(body.tool) : body.tool;

    let dependencies =
      body.tool.type === "ai-model" ? body.tool.dependencies : [];

    // Strip dependencies from the tool for DB storage
    const dbTool: PropertyTool =
      tool.type === "ai-model"
        ? {
            version: tool.version,
            type: tool.type,
            prompt: tool.prompt,
          }
        : tool;

    const txResult = yield* Result.await(
      safeDb(async (tx) => {
        await lockWorkspaceLifecycle(tx, workspaceId);
        const propertyRows = await lockPropertyForUpdate(
          tx,
          workspaceId,
          propertyId,
        );
        const oldProperty = propertyRows.at(0);

        if (!oldProperty) {
          return {
            ok: false as const,
            status: 404 as const,
            message: "Property not found",
          };
        }

        const conflict = enforceWritePrecondition({
          type: "updatedAt",
          field: "expectedUpdatedAt",
          resource: "Property",
          storedUpdatedAt: oldProperty.updatedAt,
          expectedUpdatedAt: body.expectedUpdatedAt,
        });
        if (conflict) {
          return { conflict };
        }

        if (isFileProperty(oldProperty.content) !== isFileProperty(content)) {
          return {
            ok: false,
            status: 422,
            code: FILE_PROPERTY_TYPE_IMMUTABLE_CODE,
            retryable: false,
            message:
              "File property types cannot be changed. Keep the existing type; create a custom property for other values.",
            hint: "Keep the existing content.type in properties.update, or use properties.create to add a custom property with another type.",
          } as const;
        }

        if (isFileProperty(content) && tool.type !== "manual-input") {
          return {
            ok: false as const,
            status: 422 as const,
            message: "File properties must have a manual input tool",
          };
        }

        const optionsInUse = await findOptionsInUse({
          tx,
          workspaceId,
          changes: [
            { propertyId, previous: oldProperty.content, next: content },
          ],
        });
        if (optionsInUse) {
          return optionInUseRefusal(optionsInUse);
        }

        const oldDependencies = await tx.query.propertyDependencies.findMany({
          where: {
            propertyId: { eq: propertyId },
            workspaceId: { eq: workspaceId },
          },
          columns: {
            dependsOnPropertyId: true,
            condition: true,
          },
          limit: propertyDependencyReadLimit("perProperty"),
        });
        assertPropertyDependencyReadWithinLimit(
          oldDependencies.length,
          "perProperty",
        );

        if (
          dependencyCountExceedsCap({
            incoming: dependencies.length,
            stored: oldDependencies.length,
          })
        ) {
          return {
            ok: false as const,
            status: 422 as const,
            message: "Too many dependencies",
          };
        }

        let allProperties =
          body.tool.type === "ai-model"
            ? await tx.query.properties.findMany({
                where: { workspaceId: { eq: workspaceId } },
                columns: {
                  id: true,
                  name: true,
                  content: true,
                  tool: true,
                  role: true,
                },
                limit: LIMITS.propertiesCount,
                with: {
                  dependencies: {
                    columns: { dependsOnPropertyId: true },
                  },
                },
              })
            : [];

        const otherTaggedClassifierExists = allProperties.some(
          (property) =>
            property.id !== propertyId &&
            isTaggedDocumentTypeClassifier(property),
        );
        const legacyClassifierCount = allProperties.filter(
          isLegacyDocumentTypeClassifier,
        ).length;
        const nextRole = resolveUpdatedClassifierRole({
          content,
          name,
          oldProperty,
          preserveLegacyIdentity:
            !otherTaggedClassifierExists && legacyClassifierCount === 1,
          tool: dbTool,
        });
        const isAcquiringClassifierRole =
          oldProperty.role !== DOCUMENT_TYPE_CLASSIFIER_ROLE &&
          nextRole === DOCUMENT_TYPE_CLASSIFIER_ROLE;

        if (
          nextRole !== null &&
          allProperties.some((property) => {
            if (property.id === propertyId) {
              return false;
            }

            if (isTaggedDocumentTypeClassifier(property)) {
              return true;
            }

            if (!isAcquiringClassifierRole) {
              return false;
            }

            return isLegacyDocumentTypeClassifier(property);
          })
        ) {
          return {
            ok: false as const,
            status: 422 as const,
            message: "Document type classifier already exists",
          };
        }

        if (body.tool.type === "ai-model") {
          const resolved = requireComputedColumnInputs({
            candidates: allProperties.filter(({ id }) => id !== propertyId),
            inputs: dependencies,
          });
          if (Result.isError(resolved)) {
            return Result.err(computedColumnInputHandlerError(resolved.error));
          }
          dependencies = [...resolved.value];
        }

        const resolvedTool =
          tool.type === "ai-model" ? { ...tool, dependencies } : tool;
        const extractionChanged = comparePropertiesForStale({
          oldProperty: {
            content: oldProperty.content,
            // Manual-input and verdict columns both compare as a plain manual
            // single-select; the update body cannot set a verdict tool, so an
            // existing verdict is treated like a manual column for staleness.
            tool:
              oldProperty.tool.type === "ai-model"
                ? {
                    ...oldProperty.tool,
                    dependencies: oldDependencies,
                  }
                : { version: 1, type: "manual-input" },
          },
          newProperty: { content, tool: resolvedTool },
        });

        if (body.tool.type !== "ai-model" && extractionChanged) {
          allProperties = await tx.query.properties.findMany({
            where: { workspaceId: { eq: workspaceId } },
            columns: {
              id: true,
              name: true,
              content: true,
              tool: true,
              role: true,
            },
            limit: LIMITS.propertiesCount,
            with: {
              dependencies: {
                columns: { dependsOnPropertyId: true },
              },
            },
          });
        }

        if (
          body.tool.type === "ai-model" &&
          hasCircularDependency({
            propertyId,
            allProperties,
            proposedInputs: dependencies.map((d) => d.dependsOnPropertyId),
          })
        ) {
          return {
            ok: false as const,
            status: 422 as const,
            message: "Circular dependency detected",
          };
        }

        const plan = planPropertyUpdate({
          previous: oldProperty,
          next: { name, content, tool: dbTool, role: nextRole },
          extractionChanged,
          storedDependencyCount: oldDependencies.length,
        });
        if (!plan) {
          return { ok: true as const };
        }
        const { values, rewriteDependencies } = plan;
        const updatePropertyQuery = tx
          .update(properties)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(properties.id, propertyId));

        const promises: Promise<unknown>[] = [updatePropertyQuery];

        if (rewriteDependencies) {
          promises.push(
            tx
              .delete(propertyDependencies)
              .where(eq(propertyDependencies.propertyId, propertyId)),
          );
        }

        if (extractionChanged) {
          const staleIds = getTransitiveDependents(propertyId, allProperties);

          if (staleIds.size > 0) {
            promises.push(
              tx
                .update(properties)
                .set({ status: "stale" })
                .where(inArray(properties.id, [...staleIds])),
            );
          }
        }

        await Promise.all(promises);

        if (rewriteDependencies && dependencies.length > 0) {
          await tx.insert(propertyDependencies).values(
            dependencies.map(({ dependsOnPropertyId, condition }) => ({
              workspaceId,
              propertyId,
              dependsOnPropertyId,
              condition,
            })),
          );
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.PROPERTY,
          resourceId: propertyId,
          changes: {
            name: { old: oldProperty.name, new: name },
            content: { old: oldProperty.content, new: content },
            tool: { old: oldProperty.tool, new: dbTool },
            role: { old: oldProperty.role, new: nextRole },
            dependencies: {
              old: oldDependencies,
              new: rewriteDependencies ? dependencies : oldDependencies,
            },
            status: {
              old: oldProperty.status,
              new: values.status,
            },
          },
        });

        return { ok: true as const };
      }),
    );

    if ("status" in txResult && txResult.status === "error") {
      return txResult;
    }
    if ("conflict" in txResult) {
      return Result.err(txResult.conflict);
    }
    const transactionValue = txResult;
    if (!transactionValue.ok) {
      return Result.err(
        new HandlerError({
          status: transactionValue.status,
          message: transactionValue.message,
          ...("code" in transactionValue
            ? {
                code: transactionValue.code,
                retryable: transactionValue.retryable,
                hint: transactionValue.hint,
              }
            : {}),
          ...("optionsInUse" in transactionValue
            ? { optionsInUse: transactionValue.optionsInUse }
            : {}),
        }),
      );
    }

    return Result.ok({});
  },
);

export default updateProperty;

import { panic } from "better-result";

import {
  type ConditionNode,
  type ConditionValue,
  evaluateCondition as evaluateConditionNode,
  type OperandResolver,
  pruneIncomplete,
  type RefOperand,
} from "@stll/conditions";

import type { FieldContent } from "@/api/db/schema-validators";
import type { PropertyBatch } from "@/api/lib/workflow/get-execution-plan";

/** Whether a cell with this content has an answer a run could replace. */
export const isAnsweredContent = (
  type: FieldContent["type"] | undefined,
): boolean =>
  type !== undefined &&
  type !== "error" &&
  type !== "pending" &&
  type !== "unsupported";

export const prepareBatch = (
  rawBatch: PropertyBatch,
  fieldContentMap: Map<string, FieldContent["type"]>,
  lockedPropertyIds: ReadonlySet<string> = new Set(),
  forcedPropertyIds: ReadonlySet<string> = new Set(),
): PropertyBatch => {
  const propertiesToProcess = rawBatch.properties.filter((prop) => {
    if (lockedPropertyIds.has(prop.id)) {
      return false;
    }

    if (forcedPropertyIds.has(prop.id)) {
      return true;
    }

    return (
      prop.status !== "fresh" ||
      !isAnsweredContent(fieldContentMap.get(prop.id))
    );
  });

  return {
    ...rawBatch,
    properties: propertiesToProcess,
  };
};

/**
 * Projects a field's content onto a concrete condition value. Money gates on
 * its minor-unit amount and a person on their name. Content types that cannot
 * gate (file, clip, record, error, pending, unsupported) resolve to `undefined`, which
 * the evaluator treats as empty/absent.
 */
const fieldContentToValue = (content: FieldContent): ConditionValue => {
  switch (content.type) {
    case "text":
      return content.value;
    case "single-select":
      return content.value;
    case "multi-select":
      return content.value;
    case "int":
      return content.value;
    case "money":
      return content.amountCents;
    case "person":
      return content.name;
    case "date":
      return content.value;
    case "file":
    case "clip":
    case "record":
    case "error":
    case "pending":
    case "unsupported":
      return undefined;
    default: {
      content satisfies never;
      return panic(`Unhandled content: ${String(content)}`);
    }
  }
};

/**
 * Builds an `OperandResolver` over the field contents available to a
 * batch row. Extraction gating only references the dependency property
 * by id, so a `property` operand resolves from the map; every other
 * operand kind (builtin/kind/path) is irrelevant here and resolves to
 * `undefined`.
 */
const buildGatingResolver =
  (
    fieldContentByPropertyId: ReadonlyMap<string, FieldContent>,
  ): OperandResolver =>
  (operand: RefOperand): ConditionValue => {
    if (operand.type !== "property") {
      return undefined;
    }
    const content = fieldContentByPropertyId.get(operand.propertyId);
    if (!content) {
      return undefined;
    }
    return fieldContentToValue(content);
  };

/**
 * Whether a dependent property's AI extraction should run, given the
 * gating condition and the field contents available to its batch.
 * A `null` condition always runs (no gate).
 */
export const evaluateGatingCondition = (
  condition: ConditionNode | null,
  fieldContentByPropertyId: ReadonlyMap<string, FieldContent>,
): boolean => {
  if (!condition) {
    return true;
  }
  // An incomplete gate (a leaf whose value was never entered) is no gate.
  const pruned = pruneIncomplete(condition);
  if (!pruned) {
    return true;
  }
  return evaluateConditionNode(
    pruned,
    buildGatingResolver(fieldContentByPropertyId),
  );
};

import { panic } from "better-result";

import type { HandlerErrorOptionsInUse } from "@stll/api-contract/handler-refusal";
import { PROPERTY_OPTION_IN_USE_CODE } from "@stll/api-contract/property-policy";
import type {
  ConditionNode,
  LiteralValue,
  Operand,
  PredicateNode,
} from "@stll/conditions";
import { pruneIncomplete } from "@stll/conditions";

import type { PropertyContent } from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { parseStoredCondition } from "@/api/lib/conditions/parse-stored";
import { LIMITS } from "@/api/lib/limits";
import {
  assertPropertyDependencyReadWithinLimit,
  propertyDependencyReadLimit,
} from "@/api/lib/properties/dependency-limits";

const optionValues = (content: PropertyContent): string[] =>
  content.type === "single-select" || content.type === "multi-select"
    ? content.options.map(({ value }) => value)
    : [];

const isProperty = (operand: Operand, propertyId: string): boolean =>
  operand.type === "property" && operand.propertyId === propertyId;

/** An option of a column, and how a condition reads the column's cells. */
type ColumnOption = {
  propertyId: string;
  option: string;
  type: "single-select" | "multi-select";
};

const literalNames = (
  value: LiteralValue,
  { option, type }: ColumnOption,
): boolean => {
  const words = Array.isArray(value) ? value : [String(value)];
  // The words of a multi select are compared joined by commas.
  return (
    words.includes(option) ||
    (type === "multi-select" &&
      words.some((word) => word.split(",").includes(option)))
  );
};

const predicateNames = (
  { op, value }: PredicateNode,
  target: ColumnOption,
): boolean => {
  const { option, type } = target;
  switch (op) {
    case "is_empty":
    case "is_not_empty":
    case "is_truthy":
      return false;
    case "contains_all":
      return (Array.isArray(value) ? value : [value]).includes(option);
    case "in":
      return literalNames(value ?? "", target);
    // The rest compares without regard to capitals: a multi select word by
    // word, a single select a part of the word.
    case "contains":
    case "not_contains":
      return type === "multi-select"
        ? option.toLowerCase() === String(value).toLowerCase()
        : option.toLowerCase().includes(String(value).toLowerCase());
    case "starts_with":
      return option.toLowerCase().startsWith(String(value).toLowerCase());
    case "ends_with":
      return option.toLowerCase().endsWith(String(value).toLowerCase());
    default:
      op satisfies never;
      return panic(`Unhandled condition operator: ${String(op)}`);
  }
};

/** Whether a condition tells this option from the others of its column. */
const conditionNamesOption = (
  condition: ConditionNode,
  target: ColumnOption,
): boolean => {
  switch (condition.type) {
    case "group":
      return condition.children.some((child) =>
        conditionNamesOption(child, target),
      );
    case "compare": {
      const { left, right } = condition;
      return (
        (isProperty(left, target.propertyId) &&
          right.type === "literal" &&
          literalNames(right.value, target)) ||
        (isProperty(right, target.propertyId) &&
          left.type === "literal" &&
          literalNames(left.value, target))
      );
    }
    case "predicate":
      return (
        isProperty(condition.operand, target.propertyId) &&
        predicateNames(condition, target)
      );
    default:
      condition satisfies never;
      return panic("Unhandled condition node");
  }
};

type FindOptionsInUseArgs = {
  tx: Pick<Transaction, "query">;
  workspaceId: SafeId<"workspace">;
  changes: readonly {
    propertyId: SafeId<"property">;
    previous: PropertyContent;
    next: PropertyContent;
  }[];
  /** Columns whose conditions the same transaction writes anew. */
  rewritten?: ReadonlySet<string>;
};

/**
 * The options a write would take from a column while the condition of another
 * column still uses them. Such a condition would stop matching the stored
 * cells, and the next run would remove the answers behind it.
 *
 * Every writer of a condition takes the matter's lifecycle lock, so the caller
 * holds it from before this read until its own write.
 */
export const findOptionsInUse = async ({
  tx,
  workspaceId,
  changes,
  rewritten,
}: FindOptionsInUseArgs): Promise<HandlerErrorOptionsInUse | null> => {
  const leaving = changes.flatMap(
    ({ propertyId, previous, next }): ColumnOption[] => {
      if (
        previous.type !== "single-select" &&
        previous.type !== "multi-select"
      ) {
        return [];
      }
      const { type, options } = previous;
      const kept = new Set(optionValues(next));
      return options
        .filter(({ value }) => !kept.has(value))
        .map(({ value }) => ({ propertyId, option: value, type }));
    },
  );
  if (leaving.length === 0) {
    return null;
  }

  // A condition may name any column, so the matter's conditions are all read.
  const dependencies = await tx.query.propertyDependencies.findMany({
    where: {
      workspaceId: { eq: workspaceId },
      condition: { isNotNull: true },
    },
    columns: { propertyId: true, dependsOnPropertyId: true, condition: true },
    with: { property: { columns: { name: true } } },
    orderBy: { id: "asc" },
    limit: propertyDependencyReadLimit("perWorkspace"),
  });
  assertPropertyDependencyReadWithinLimit(dependencies.length, "perWorkspace");
  // A playbook's verdict keeps the condition it grades by in its tool.
  const matterColumns = await tx.query.properties.findMany({
    where: { workspaceId: { eq: workspaceId } },
    columns: { id: true, name: true, tool: true },
    orderBy: { id: "asc" },
    limit: LIMITS.propertiesCount,
  });

  const conditions = [
    ...dependencies.map((dependency) => {
      const stored = parseStoredCondition(
        dependency.condition,
        dependency.dependsOnPropertyId,
      );
      return {
        propertyId: dependency.propertyId,
        name:
          dependency.property?.name ??
          panic("A dependency belongs to no column"),
        // No run follows a condition it cannot read, so it guards no answer.
        condition: stored.status === "valid" ? stored.condition : null,
      };
    }),
    ...matterColumns.flatMap(({ id, name, tool }) =>
      tool.type === "playbook-verdict" &&
      tool.rule.kind === "propertyConstraint"
        ? [{ propertyId: id, name, condition: tool.rule.condition }]
        : [],
    ),
  ];

  const columnsByOption = new Map<string, Set<string>>(
    leaving.map(({ option }) => [option, new Set()]),
  );
  for (const { propertyId, name, condition } of conditions) {
    const complete =
      condition === null || rewritten?.has(propertyId)
        ? null
        : pruneIncomplete(condition);
    if (complete === null) {
      continue;
    }
    for (const target of leaving) {
      if (conditionNamesOption(complete, target)) {
        columnsByOption.get(target.option)?.add(name);
      }
    }
  }
  const inUse = [...columnsByOption].flatMap(([option, columns]) =>
    columns.size === 0 ? [] : [{ option, columns: [...columns] }],
  );
  return inUse.length === 0 ? null : inUse;
};

const quoted = (names: readonly string[]) =>
  names.map((name) => JSON.stringify(name)).join(", ");

type OptionInUseRefusal = {
  ok: false;
  status: 409;
  code: typeof PROPERTY_OPTION_IN_USE_CODE;
  retryable: false;
  optionsInUse: HandlerErrorOptionsInUse;
  message: string;
  hint: string;
};

/** The refusal of such a write; nothing is changed. */
export const optionInUseRefusal = (
  optionsInUse: HandlerErrorOptionsInUse,
): OptionInUseRefusal => ({
  ok: false,
  status: 409,
  code: PROPERTY_OPTION_IN_USE_CODE,
  retryable: false,
  optionsInUse,
  message:
    "Nothing was changed: these options cannot be renamed or removed, because " +
    `conditions of other columns use them: ${optionsInUse
      .map(({ option, columns }) => `${quoted([option])} (${quoted(columns)})`)
      .join("; ")}.`,
  hint:
    "To replace an option without losing answers: add the new option beside " +
    "the old one, let the condition accept both, set the cells to the new " +
    "option, then take the old one out of the condition and last out of the " +
    "column.",
});

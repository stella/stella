import { AGENT_INPUT_REFUSAL_REASON } from "./normalized";
import type { AgentInputNormalizationIssue } from "./schema";
import { resolveLocalReference } from "./schema";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const MAX_REFERENCE_DEPTH = 8;

/**
 * The plain schemas a schema may stand for: `$ref` followed within the root,
 * `anyOf` and `oneOf` opened into their branches.
 */
const branchesOf = (
  schema: unknown,
  root: unknown,
  depth = MAX_REFERENCE_DEPTH,
): Record<string, unknown>[] => {
  if (!isRecord(schema) || depth === 0) {
    return [];
  }
  const reference = schema["$ref"];
  if (typeof reference === "string") {
    const resolved = resolveLocalReference(reference, root);
    return resolved === schema ? [] : branchesOf(resolved, root, depth - 1);
  }
  const union = schema["anyOf"] ?? schema["oneOf"];
  if (Array.isArray(union)) {
    return union.flatMap((branch: unknown) =>
      branchesOf(branch, root, depth - 1),
    );
  }
  return [schema];
};

/** The fields of every object an array in `schema` may hold. */
const entryShapesOf = (
  schema: unknown,
  root: unknown,
): Record<string, unknown>[] =>
  branchesOf(schema, root).flatMap((branch) =>
    branch["type"] === "array"
      ? branchesOf(branch["items"], root).flatMap((item) => {
          const fields = item["properties"];
          return isRecord(fields) ? [fields] : [];
        })
      : [],
  );

export type FlatEntryReading =
  | { type: "batch"; value: Record<string, unknown>; note: string }
  | { type: "ask"; issue: AgentInputNormalizationIssue }
  | { type: "as_sent" };

const AS_SENT: FlatEntryReading = { type: "as_sent" };

/**
 * A call that sends one entry's fields at the top level, where the tool takes
 * them inside its only array of objects, has one meaning: a batch holding that
 * one entry. It is read so only when the tool admits no other keys, exactly
 * one property may hold an array of objects (through `$ref`, `anyOf` and
 * `oneOf`), that array is absent, and every undeclared key is a field of its
 * one entry shape. A sent key that is both a top-level argument and an entry
 * field could belong to either, so the call is asked about instead of split.
 */
export const readFlatEntryAsBatch = ({
  schema,
  value,
}: {
  schema: unknown;
  value: Record<string, unknown>;
}): FlatEntryReading => {
  if (!isRecord(schema) || schema["additionalProperties"] !== false) {
    return AS_SENT;
  }
  const properties = schema["properties"];
  if (!isRecord(properties)) {
    return AS_SENT;
  }
  const batches = Object.entries(properties).flatMap(([name, property]) => {
    const shapes = entryShapesOf(property, schema);
    return shapes.length === 0 ? [] : [{ name, shapes }];
  });
  const batch = batches.length === 1 ? batches.at(0) : undefined;
  const fields = batch?.shapes.length === 1 ? batch.shapes.at(0) : undefined;
  if (
    batch === undefined ||
    fields === undefined ||
    value[batch.name] !== undefined
  ) {
    return AS_SENT;
  }
  const undeclared = Object.keys(value).filter(
    (key) => !Object.hasOwn(properties, key),
  );
  if (
    undeclared.length === 0 ||
    undeclared.some((key) => !Object.hasOwn(fields, key))
  ) {
    return AS_SENT;
  }
  const shared = Object.keys(value).find(
    (key) => Object.hasOwn(properties, key) && Object.hasOwn(fields, key),
  );
  if (shared !== undefined) {
    return {
      type: "ask",
      issue: {
        path: shared,
        reason: AGENT_INPUT_REFUSAL_REASON.ambiguous,
        received: `${shared} beside ${undeclared.join(", ")}`,
        expected: `one ${batch.name}[] entry`,
        hint: `${shared} is both an argument and a ${batch.name}[] field; send the entry inside ${batch.name}: [{ ... }], with ${shared} where you mean it.`,
      },
    };
  }
  const entry = Object.fromEntries(undeclared.map((key) => [key, value[key]]));
  const rest = Object.fromEntries(
    Object.entries(value).filter(([key]) => Object.hasOwn(properties, key)),
  );
  return {
    type: "batch",
    value: { ...rest, [batch.name]: [entry] },
    note: `Read ${undeclared.join(", ")} as one ${batch.name}[] entry; send entry fields inside ${batch.name}.`,
  };
};

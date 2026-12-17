import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

/** A step into an input: a property, or the one item of a list. */
export type InputStep = { type: "property"; name: string } | { type: "item" };

/** One property of an input schema, wherever it sits. */
export type InputProperty = {
  path: readonly InputStep[];
  presence: "optional" | "required";
  /** The property's own schema first, then every branch it may stand for. */
  nodes: readonly Record<string, unknown>[];
};

const REFERENCE_DEPTH = 8;

const resolveReference = (root: unknown, reference: string): unknown => {
  let node = root;
  for (const segment of reference.replace(/^#\/?/u, "").split("/")) {
    if (segment.length > 0) {
      node = isRecord(node) ? node[segment] : undefined;
    }
  }
  return node;
};

/** A schema with every `$ref`, `anyOf`, `oneOf` and `allOf` opened. */
export const schemaNodesOf = (
  schema: unknown,
  root: unknown,
  depth = REFERENCE_DEPTH,
): Record<string, unknown>[] => {
  if (!isRecord(schema) || depth === 0) {
    return [];
  }
  const reference = schema["$ref"];
  const nested = [
    ...(typeof reference === "string"
      ? [resolveReference(root, reference)]
      : []),
    ...["anyOf", "oneOf", "allOf"].flatMap((keyword) => {
      const branches = schema[keyword];
      return isUnknownArray(branches) ? branches : [];
    }),
  ];
  return [
    schema,
    ...nested.flatMap((node) => schemaNodesOf(node, root, depth - 1)),
  ];
};

type InputPropertiesOptions = {
  schema: unknown;
  root: unknown;
  path?: readonly InputStep[];
};

/** Every property of an input schema, through objects, lists and branches. */
export const inputPropertiesOf = ({
  schema,
  root,
  path = [],
}: InputPropertiesOptions): InputProperty[] =>
  path.length > REFERENCE_DEPTH
    ? []
    : schemaNodesOf(schema, root).flatMap((node) => {
        const properties = isRecord(node["properties"])
          ? node["properties"]
          : {};
        const required = isUnknownArray(node["required"])
          ? node["required"]
          : [];
        return [
          ...Object.entries(properties).flatMap(([name, property]) => {
            const at = [...path, { type: "property", name } as const];
            return [
              {
                path: at,
                presence: required.includes(name)
                  ? ("required" as const)
                  : ("optional" as const),
                nodes: schemaNodesOf(property, root),
              },
              ...inputPropertiesOf({ schema: property, root, path: at }),
            ];
          }),
          ...inputPropertiesOf({
            schema: node["items"],
            root,
            path: [...path, { type: "item" }],
          }),
        ];
      });

/** A path the way a failure message names it: `items[].as_of`. */
export const inputPathName = (path: readonly InputStep[]): string =>
  path
    .map((step, at) => {
      if (step.type === "item") {
        return "[]";
      }
      return at === 0 ? step.name : `.${step.name}`;
    })
    .join("");

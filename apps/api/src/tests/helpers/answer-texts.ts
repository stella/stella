import { panic } from "better-result";
import * as v from "valibot";

import {
  CHAT_PROJECTION_METADATA_KEY,
  getProjectionBranchSource,
} from "@/api/lib/chat/projection-fields";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Where a tool's answer can hold text, read from its output schema, and what
 * one given answer holds there. A path names each branch of a union it passes
 * by what tells that branch apart (`content<type=date>.value`), so two
 * branches with a field of one name stay two places. A record with open keys
 * holds text at its keys (`byName{key}`) and at its values (`byName{}`).
 */
export type TextPlace = { path: string; kind: "text" | "open" };

type Schema = v.GenericSchema & Record<string, unknown>;

/** What an annotated field holds instead of text. */
const REFERENCE_ROLES: ReadonlySet<string> = new Set([
  "ref",
  "entityRef",
  "passthroughId",
  "publicUrl",
]);

const isSchema = (value: unknown): value is Schema =>
  isRecord(value) && value["kind"] === "schema";

/** The schema itself, where a union wraps its branch. */
const schemaOf = (value: unknown): Schema => {
  const declared = isSchema(value) ? value : panic("Expected a schema");
  const source = getProjectionBranchSource(declared) ?? declared;
  return isSchema(source) ? source : panic("Expected a schema");
};

const annotatedRole = (schema: Schema): string | undefined => {
  const { pipe } = schema;
  if (!Array.isArray(pipe)) {
    return undefined;
  }
  for (const step of pipe) {
    if (isRecord(step) && isRecord(step["metadata"])) {
      const annotation = step["metadata"][CHAT_PROJECTION_METADATA_KEY];
      if (isRecord(annotation) && typeof annotation["role"] === "string") {
        return annotation["role"];
      }
    }
  }
  return undefined;
};

const OBJECT_TYPES: ReadonlySet<string> = new Set([
  "loose_object",
  "object",
  "object_with_rest",
  "strict_object",
]);

const objectEntries = (schema: Schema): [string, unknown][] | null =>
  OBJECT_TYPES.has(schema.type) && isRecord(schema["entries"])
    ? Object.entries(schema["entries"])
    : null;

/** What a schema admits under keys it does not name. */
type OpenEntries = { key: unknown; value: unknown };

const openEntries = (schema: Schema): OpenEntries | null => {
  switch (schema.type) {
    case "record":
      return { key: schema["key"], value: schema["value"] };
    case "object_with_rest":
      return { key: v.string(), value: schema["rest"] };
    case "loose_object":
      return { key: v.string(), value: v.unknown() };
    default:
      return null;
  }
};

/** The words a literal or a picklist admits, as one label. */
const closedWords = (value: unknown): string | null => {
  const schema = schemaOf(value);
  if (schema.type === "literal") {
    return String(schema["literal"]);
  }
  return schema.type === "picklist" && Array.isArray(schema["options"])
    ? schema["options"].join("|")
    : null;
};

const isUnion = (schema: Schema): boolean =>
  schema.type === "union" || schema.type === "variant";

const flatOptions = (schema: Schema): Schema[] =>
  Array.isArray(schema["options"])
    ? schema["options"]
        .map(schemaOf)
        .flatMap((option) => (isUnion(option) ? flatOptions(option) : [option]))
    : panic("A union without options");

const areDistinct = (labels: (string | null)[]): labels is string[] =>
  !labels.includes(null) && new Set(labels).size === labels.length;

/**
 * What tells the object branches of a union apart: one closed key they share,
 * all their closed keys together, or a key only one of them has.
 */
const branchLabels = (branches: readonly [string, unknown][][]): string[] => {
  if (branches.length < 2) {
    return branches.map(() => "");
  }
  const closed = branches.map(
    (entries) =>
      new Map(
        entries.flatMap(([key, entry]) => {
          const words = closedWords(entry);
          return words === null ? [] : [[key, `${key}=${words}`] as const];
        }),
      ),
  );
  const labellings = [
    ...[...(closed.at(0)?.keys() ?? [])].map((key) =>
      closed.map((words) => words.get(key) ?? null),
    ),
    closed.map((words) => [...words.values()].join(",") || null),
    branches.map((entries, index) => {
      const own = entries
        .map(([key]) => key)
        .find((key) =>
          branches.every(
            (other, position) =>
              position === index || other.every(([name]) => name !== key),
          ),
        );
      return own === undefined ? null : `has ${own}`;
    }),
  ];
  const labels =
    labellings.find(areDistinct) ??
    panic("The branches of a union cannot be told apart");
  return labels.map((label) => `<${label}>`);
};

type Branch = { label: string; schema: Schema };

const unionBranches = (schema: Schema): Branch[] => {
  const options = flatOptions(schema);
  const objects = options.flatMap((option) => {
    const entries = objectEntries(option);
    return entries === null ? [] : [{ entries, option }];
  });
  const labels = branchLabels(objects.map(({ entries }) => entries));
  const labelOf = new Map(
    objects.map(({ option }, index) => [option, labels[index]]),
  );
  return options.map((option) => ({
    label: labelOf.get(option) ?? "",
    schema: option,
  }));
};

const memberPath = (path: string, key: string): string =>
  path === "" ? key : `${path}.${key}`;

const openKeyPath = (path: string): string => `${path}{key}`;
const openValuePath = (path: string): string => `${path}{}`;

type SchemaNode =
  | { type: "nothing" }
  | { type: "place"; kind: TextPlace["kind"] }
  | { type: "wrapped"; schema: unknown }
  | { type: "list"; item: unknown }
  | { type: "union"; branches: Branch[] }
  | {
      type: "object";
      entries: [string, unknown][];
      open: OpenEntries | null;
    };

const readNode = (schema: Schema): SchemaNode => {
  const role = annotatedRole(schema);
  if (role !== undefined && REFERENCE_ROLES.has(role)) {
    return { type: "nothing" };
  }
  const entries = objectEntries(schema);
  const open = openEntries(schema);
  if (entries !== null || open !== null) {
    return { type: "object", entries: entries ?? [], open };
  }
  if (role !== undefined) {
    return { type: "place", kind: role === "json" ? "open" : "text" };
  }
  switch (schema.type) {
    case "number":
    case "boolean":
    case "null":
    case "undefined":
    case "never":
    case "picklist":
    case "literal":
    case "enum":
      return { type: "nothing" };
    case "string":
      return { type: "place", kind: "text" };
    case "optional":
    case "exact_optional":
    case "nullable":
    case "nullish":
      return { type: "wrapped", schema: schema["wrapped"] };
    case "array":
      return { type: "list", item: schema["item"] };
    case "union":
    case "variant":
      return { type: "union", branches: unionBranches(schema) };
    default:
      return { type: "place", kind: "open" };
  }
};

/** Every place an answer can hold text at; an unknown schema type is open. */
export const textPlaces = (
  declared: unknown,
  path = "",
  parents: readonly unknown[] = [],
): TextPlace[] => {
  const schema = schemaOf(declared);
  if (parents.includes(schema)) {
    return [];
  }
  const inside = [...parents, schema];
  const node = readNode(schema);
  switch (node.type) {
    case "nothing":
      return [];
    case "place":
      return [{ path, kind: node.kind }];
    case "wrapped":
      return textPlaces(node.schema, path, inside);
    case "list":
      return textPlaces(node.item, `${path}[]`, inside);
    case "union":
      return node.branches.flatMap((branch) =>
        textPlaces(branch.schema, `${path}${branch.label}`, inside),
      );
    case "object":
      return [
        ...node.entries.flatMap(([key, entry]) =>
          textPlaces(entry, memberPath(path, key), inside),
        ),
        ...(node.open === null
          ? []
          : [
              ...textPlaces(node.open.key, openKeyPath(path), inside),
              ...textPlaces(node.open.value, openValuePath(path), inside),
            ]),
      ];
    default:
      node satisfies never;
      return panic("Unhandled schema node");
  }
};

export type HeldText = {
  /** The place in the schema that holds it. */
  place: string;
  /** Where it stands; deeper than its place inside an open one. */
  path: string;
  text: string;
};

/** Inside an open part only the name of a field is not a text itself. */
const isFieldName = (key: string): boolean => /^[a-z][A-Za-z0-9]*$/u.test(key);

const jsonTexts = (value: unknown, place: string, path: string): HeldText[] => {
  if (typeof value === "string") {
    return [{ place, path, text: value }];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => jsonTexts(item, place, `${path}[]`));
  }
  return isRecord(value)
    ? Object.entries(value).flatMap(([key, member]) =>
        isFieldName(key)
          ? jsonTexts(member, place, memberPath(path, key))
          : [
              { place, path: openKeyPath(path), text: key },
              ...jsonTexts(member, place, openValuePath(path)),
            ],
      )
    : [];
};

/** Every text `value` holds, each under the place the schema gives it. */
export const heldTexts = (
  declared: unknown,
  value: unknown,
  path = "",
): HeldText[] => {
  if (value === null || value === undefined) {
    return [];
  }
  const node = readNode(schemaOf(declared));
  switch (node.type) {
    case "nothing":
      return [];
    case "place":
      return node.kind === "open" || typeof value === "string"
        ? jsonTexts(value, path, path)
        : panic(`${path} holds something other than text`);
    case "wrapped":
      return heldTexts(node.schema, value, path);
    case "list":
      return Array.isArray(value)
        ? value.flatMap((item) => heldTexts(node.item, item, `${path}[]`))
        : panic(`${path} is not a list`);
    case "union": {
      const branch =
        node.branches.find(({ schema }) => v.is(schema, value)) ??
        panic(`${path} fits no branch of its union`);
      return heldTexts(branch.schema, value, `${path}${branch.label}`);
    }
    case "object": {
      if (!isRecord(value)) {
        return panic(`${path} is not an object`);
      }
      const { entries, open } = node;
      const named = new Set(entries.map(([key]) => key));
      return [
        ...entries.flatMap(([key, entry]) =>
          heldTexts(entry, value[key], memberPath(path, key)),
        ),
        ...(open === null
          ? []
          : Object.entries(value)
              .filter(([key]) => !named.has(key))
              .flatMap(([key, member]) => [
                ...heldTexts(open.key, key, openKeyPath(path)),
                ...heldTexts(open.value, member, openValuePath(path)),
              ])),
      ];
    }
    default:
      node satisfies never;
      return panic("Unhandled schema node");
  }
};

/** Where `value` holds a list or a record without an entry: it shows nothing. */
export const emptyParts = (value: unknown, path = ""): string[] => {
  if (Array.isArray(value)) {
    return value.length === 0
      ? [path]
      : value.flatMap((item) => emptyParts(item, `${path}[]`));
  }
  if (!isRecord(value)) {
    return [];
  }
  const members = Object.entries(value);
  return members.length === 0
    ? [path]
    : members.flatMap(([key, member]) =>
        emptyParts(member, memberPath(path, key)),
      );
};

const segmentsOf = (path: string): string[] => path.split(/\.|(?=<)/u);

/**
 * Whether a written path names this place. It may leave out a branch, and
 * then names the field in every branch that has it.
 */
export const namesPlace = (written: string, place: string): boolean => {
  const wanted = segmentsOf(written);
  let next = 0;
  for (const segment of segmentsOf(place)) {
    if (segment === wanted[next]) {
      next += 1;
    } else if (!segment.startsWith("<")) {
      return false;
    }
  }
  return next === wanted.length;
};

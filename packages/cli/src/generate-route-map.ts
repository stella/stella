// THE generator (spec 051 S5.2): JSON-Schema tool listings + the baked-in
// Annotation Table -> a stricli-ready `RouteNode` tree. Pure, deterministic, no
// I/O, no `Date.now()`/`Math.random()`. Called at build time by the codegen
// script and (later, out of scope here) at runtime with a validated
// `tools/list`; both call sites share this one function and the same
// annotations, so the trees are byte-identical.

import { TaggedError, type TaggedErrorClass } from "better-result";

import { RESERVED_FLAGS, RESERVED_TOP_LEVEL_NAMES } from "./annotations.js";
import { flagKey } from "./flag-name.js";
import type {
  FlagSpec,
  JsonSchema,
  LeafCommandSpec,
  RegistryToolListing,
  RouteNode,
  ToolAnnotation,
  ToolScope,
} from "./route-types.js";

/** Argument keys the pagination flags map onto, shared across every list tool. */
const CURSOR_ARG = "cursor";
const LIMIT_ARG = "limit";

/**
 * The destructive-confirm gate arg. A tool that gates a destructive action
 * advertises a boolean `confirm` prop, but the CLI never emits a redundant
 * `--confirm` flag: the reserved `--yes` flow owns the confirmation, and the
 * executor injects `confirm: true` after the human confirms. It is dropped from
 * the generated per-tool flags of EVERY leaf of any tool that declares it
 * and stays reachable through `--input` for scripts that want it.
 */
const CONFIRM_ARG = "confirm";

/** Prefixes that split an unknown tool name into `verb domain` (spec S1 rule 5). */
const VERB_PREFIXES: ReadonlySet<string> = new Set([
  "list",
  "save",
  "delete",
  "read",
  "get",
  "search",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Extract a `{ prop: schema }` map from a schema's `properties`, guarding shapes. */
const propertyMap = (schema: PropSchema): Record<string, PropSchema> => {
  const raw = schema["properties"];
  if (!isRecord(raw)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, PropSchema] =>
      isRecord(entry[1]),
    ),
  );
};

/** Hard codegen failure: a collision or reserved-name violation (spec S1). */
const RouteGenerationErrorBase: TaggedErrorClass<"RouteGenerationError"> =
  TaggedError("RouteGenerationError");

export class RouteGenerationError extends RouteGenerationErrorBase<{
  message: string;
}> {
  constructor(message: string) {
    super({ message });
  }
}

/**
 * The first sentence of a tool's description, the line `--help` shows next to
 * the command; the full text stays on the server's `tools/list`.
 */
const describe = (description: string): { description?: string } => {
  const sentence = description
    .trim()
    .split(/(?<=[.!?])\s+/u)
    .at(0)
    ?.trim();
  return sentence === undefined || sentence.length === 0
    ? {}
    : { description: sentence };
};

/** snake_case or camelCase segment -> kebab-case. */
export const kebabCase = (segment: string): string =>
  segment
    .replace(/_/gu, "-")
    .replace(/(?<lower>[a-z0-9])(?<upper>[A-Z])/gu, "$<lower>-$<upper>")
    .toLowerCase();

const SINGLE_CHARACTER_FLAG_NAMES: Readonly<Record<string, string>> = {
  q: "query",
};

/**
 * Stricli reserves one-character names for aliases and only parses long flag
 * names with at least two characters. Expand known terse schema properties to
 * an authored long name; fail codegen for every unknown one-character property
 * so help can never advertise a flag the parser will reject.
 */
const directFlagName = (prop: string): string => {
  const name = kebabCase(prop);
  if (name.length > 1) {
    return `--${name}`;
  }
  const expanded = SINGLE_CHARACTER_FLAG_NAMES[name];
  if (expanded === undefined) {
    throw new RouteGenerationError(
      `Schema property "${prop}" needs an explicit long CLI flag name`,
    );
  }
  return `--${expanded}`;
};

export type PropSchema = Record<string, unknown>;

type TypeInfo = {
  base: string | undefined;
  nullable: boolean;
};

const schemaTypeList = (rawType: unknown): readonly string[] => {
  if (Array.isArray(rawType)) {
    return rawType.filter((t): t is string => typeof t === "string");
  }
  return typeof rawType === "string" ? [rawType] : [];
};

const isRecordSchema = (value: unknown): value is PropSchema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A nullable scalar can arrive as `type: ["string", "null"]` or, from a
 * validator-derived projection, as `anyOf: [{ type: "string", ... }, { type:
 * "null" }]`. Both mean the same flag (`nullable-string`, or a nullable int),
 * so the union form is folded into the list form before classification; the
 * non-null branch's own keywords (enum, bounds) carry over.
 */
const NULLABLE_SCALAR_TYPES: ReadonlySet<string> = new Set([
  "boolean",
  "integer",
  "number",
  "string",
]);

const unwrapNullableUnion = (schema: PropSchema): PropSchema => {
  const variants = schema["anyOf"];
  if (!Array.isArray(variants) || variants.length !== 2) {
    return schema;
  }
  const branches = variants.filter(isRecordSchema);
  if (branches.length !== 2) {
    return schema;
  }
  const nullBranch = branches.find(
    (branch) => schemaTypeList(branch["type"]).join(",") === "null",
  );
  const valueBranch = branches.find((branch) => branch !== nullBranch);
  if (nullBranch === undefined || valueBranch === undefined) {
    return schema;
  }
  const valueTypes = schemaTypeList(valueBranch["type"]);
  const valueType = valueTypes.at(0);
  // Scalars only: a nullable object or array stays a union, so its members keep
  // going to `--input` instead of sprouting flags for paths the wrapper schema
  // does not expose.
  if (
    valueTypes.length !== 1 ||
    valueType === undefined ||
    !NULLABLE_SCALAR_TYPES.has(valueType)
  ) {
    return schema;
  }
  const { anyOf: _anyOf, ...outer } = schema;
  // An assertion the wrapper states as well (a hoisted `minimum`, an `enum`)
  // would be overwritten by the branch's; such a union stays a union rather
  // than losing the stricter of the two.
  const overridesOuter = Object.keys(valueBranch).some(
    (key) => key !== "type" && Object.hasOwn(outer, key),
  );
  if (overridesOuter) {
    return schema;
  }
  return { ...outer, ...valueBranch, type: [...valueTypes, "null"] };
};

const enumValues = (schema: PropSchema): readonly string[] | undefined => {
  const values = schema["enum"];
  if (values !== undefined) {
    return Array.isArray(values) &&
      values.every((value) => typeof value === "string")
      ? values
      : undefined;
  }
  const branches = schema["anyOf"];
  if (!Array.isArray(branches) || branches.length === 0) {
    return undefined;
  }
  const literals: string[] = [];
  for (const branch of branches) {
    // A string `const` implies its type, so a branch may leave `type` out.
    if (
      !isRecordSchema(branch) ||
      (branch["type"] !== undefined && branch["type"] !== "string") ||
      typeof branch["const"] !== "string"
    ) {
      return undefined;
    }
    literals.push(branch["const"]);
  }
  return [...new Set(literals)];
};

const typeInfo = (schema: PropSchema): TypeInfo => {
  const types = schemaTypeList(schema["type"]);
  const nullable = types.includes("null");
  const base =
    types.find((type) => type !== "null") ??
    (types.length === 0 && enumValues(schema) !== undefined
      ? "string"
      : undefined);
  return { base, nullable };
};

/** Conditionally include `min`/`max` so an absent bound is omitted, not `undefined`. */
const boundFields = (schema: PropSchema): { min?: number; max?: number } => {
  const minimum = schema["minimum"];
  const maximum = schema["maximum"];
  return {
    ...(typeof minimum === "number" ? { min: minimum } : {}),
    ...(typeof maximum === "number" ? { max: maximum } : {}),
  };
};

/** Carry the server-owned numeric range policy onto the generated flag. */
const rangeFields = (schema: PropSchema): { range?: "clamp" } => {
  const agentInput = schema["x-stella-agent-input"];
  if (
    !isRecordSchema(agentInput) ||
    agentInput["kind"] !== "number" ||
    agentInput["range"] !== "clamp"
  ) {
    return {};
  }
  return { range: "clamp" };
};

/** Result of classifying one prop's schema into a CLI surface (spec S3). */
/** A dot-path child, with whether its own object lists it as required. */
type DotPathChild = Omit<FlagSpec, "required"> & {
  requiredInObject: boolean;
};

export type PropClassification =
  | { kind: "flag"; spec: Omit<FlagSpec, "required"> }
  | { kind: "dot-path"; children: readonly DotPathChild[] }
  | { kind: "input-only" };

const scalarFlagKind = (
  base: string,
): "string" | "int" | "number" | "boolean" | undefined => {
  if (base === "string") {
    return "string";
  }
  if (base === "integer") {
    return "int";
  }
  if (base === "number") {
    return "number";
  }
  if (base === "boolean") {
    return "boolean";
  }
  return undefined;
};

const classifyArrayItems = (
  prop: string,
  items: PropSchema,
): PropClassification => {
  const { base } = typeInfo(items);
  const itemEnum = enumValues(items);
  if (itemEnum) {
    return {
      kind: "flag",
      spec: {
        flag: directFlagName(prop),
        prop,
        kind: "enum-array",
        enum: itemEnum,
        repeatable: true,
      },
    };
  }
  if (base === "string") {
    return {
      kind: "flag",
      spec: {
        flag: directFlagName(prop),
        prop,
        kind: "string-array",
        repeatable: true,
      },
    };
  }
  if (base === "integer" || base === "number") {
    return {
      kind: "flag",
      spec: {
        flag: directFlagName(prop),
        prop,
        kind: "int-array",
        repeatable: true,
      },
    };
  }
  // array-of-object (and anything else) -> --input only (spec S3).
  return { kind: "input-only" };
};

const classifyObject = (
  prop: string,
  schema: PropSchema,
): PropClassification => {
  // Free map (additionalProperties: true) -> --input only (spec S3).
  if (schema["additionalProperties"] === true) {
    return { kind: "input-only" };
  }
  if (!isRecord(schema["properties"])) {
    return { kind: "input-only" };
  }

  // Dot-path flags only for a depth-2 object all of whose children are scalars
  // (spec S3). Any non-scalar child (nested object/array/untyped) pushes the
  // whole subtree to --input rather than emitting half-generated flags.
  const requiredChildren = new Set(
    Array.isArray(schema["required"])
      ? schema["required"].filter((r): r is string => typeof r === "string")
      : [],
  );
  const children: DotPathChild[] = [];
  for (const [childName, childSchema] of Object.entries(schema["properties"])) {
    if (!isRecord(childSchema)) {
      return { kind: "input-only" };
    }
    const child = childSchema;
    const childEnum = enumValues(child);
    const { base } = typeInfo(child);
    if (childEnum) {
      children.push({
        flag: `--${kebabCase(prop)}.${kebabCase(childName)}`,
        prop: `${prop}.${childName}`,
        kind: "enum",
        enum: childEnum,
        repeatable: false,
        requiredInObject: requiredChildren.has(childName),
        ...descriptionField(child),
      });
      continue;
    }
    const scalar = scalarFlagKind(base ?? "");
    if (scalar === undefined) {
      return { kind: "input-only" };
    }
    children.push({
      flag: `--${kebabCase(prop)}.${kebabCase(childName)}`,
      prop: `${prop}.${childName}`,
      kind: scalar,
      ...(scalar === "int" || scalar === "number" ? boundFields(child) : {}),
      ...(scalar === "int" || scalar === "number" ? rangeFields(child) : {}),
      repeatable: false,
      requiredInObject: requiredChildren.has(childName),
      ...descriptionField(child),
    });
  }
  return { kind: "dot-path", children };
};

/**
 * The schema's own `description`, as a spreadable field. Present on a curated
 * tool's hand-written property schema and on any handler-config property given
 * a `v.description(...)`; both reach the generator as plain JSON
 * Schema, so one helper covers the tool tree and the capability tree alike.
 */
const descriptionField = (schema: PropSchema): { description?: string } => {
  const description = schema["description"];
  if (typeof description !== "string" || description.trim().length === 0) {
    return {};
  }
  return { description };
};

/**
 * Classify one property into a flag, a dot-path group, or `--input`-only, and
 * carry the property's own prose onto the resulting flag. The shape derivation
 * lives in `classifyPropShape`; attaching the description in one place here
 * keeps every construction site in that function free of the concern.
 */
export const classifyProp = (
  prop: string,
  schema: PropSchema,
): PropClassification => {
  const classified = classifyPropShape(prop, schema);
  if (classified.kind !== "flag") {
    return classified;
  }
  return {
    kind: "flag",
    spec: { ...classified.spec, ...descriptionField(schema) },
  };
};

const classifyPropShape = (
  prop: string,
  rawSchema: PropSchema,
): PropClassification => {
  const schema = unwrapNullableUnion(rawSchema);
  const { base, nullable } = typeInfo(schema);
  const values = enumValues(schema);

  if (values && base === "string") {
    return {
      kind: "flag",
      spec: {
        flag: directFlagName(prop),
        prop,
        kind: "enum",
        enum: values,
        repeatable: false,
      },
    };
  }

  if (base === "string") {
    return {
      kind: "flag",
      spec: {
        flag: directFlagName(prop),
        prop,
        kind: nullable ? "nullable-string" : "string",
        repeatable: false,
      },
    };
  }

  if (base === "integer") {
    return {
      kind: "flag",
      spec: {
        flag: directFlagName(prop),
        prop,
        kind: "int",
        ...boundFields(schema),
        ...rangeFields(schema),
        repeatable: false,
      },
    };
  }

  if (base === "number") {
    return {
      kind: "flag",
      spec: {
        flag: directFlagName(prop),
        prop,
        kind: "number",
        ...boundFields(schema),
        ...rangeFields(schema),
        repeatable: false,
      },
    };
  }

  if (base === "boolean") {
    return {
      kind: "flag",
      spec: {
        flag: directFlagName(prop),
        prop,
        kind: "boolean",
        repeatable: false,
      },
    };
  }

  if (base === "array") {
    const items = schema["items"];
    if (!isRecord(items)) {
      return { kind: "input-only" };
    }
    return classifyArrayItems(prop, items);
  }

  if (base === "object") {
    return classifyObject(prop, schema);
  }

  return { kind: "input-only" };
};

type PaginationMode = "full" | "cursor-only" | "none";

const resolvePaginationMode = (
  properties: Record<string, PropSchema>,
  annotation: ToolAnnotation | undefined,
): PaginationMode => {
  const cursor = properties[CURSOR_ARG];
  const limit = properties[LIMIT_ARG];
  const hasCursor = cursor !== undefined && typeInfo(cursor).base === "string";
  const hasLimit = limit !== undefined && typeInfo(limit).base === "integer";
  if (!hasCursor) {
    return "none";
  }
  // Windowed-text and paginationless tools page a cursor but expose no --limit.
  if (annotation?.windowedText !== undefined || annotation?.paginationless) {
    return "cursor-only";
  }
  return hasLimit ? "full" : "cursor-only";
};

type BuiltFlags = {
  flags: FlagSpec[];
  inputOnly: string[];
};

const buildFlags = ({
  properties,
  required,
  includeProps,
  skipProps,
}: {
  properties: Record<string, PropSchema>;
  required: ReadonlySet<string>;
  includeProps: readonly string[] | undefined;
  skipProps: ReadonlySet<string>;
}): BuiltFlags => {
  const flags: FlagSpec[] = [];
  const inputOnly: string[] = [];
  const seenFlagKeys = new Set<string>();

  const propNames =
    includeProps ?? Object.keys(properties).filter((p) => !skipProps.has(p));

  for (const prop of propNames) {
    if (skipProps.has(prop)) {
      continue;
    }
    const schema = Object.hasOwn(properties, prop)
      ? properties[prop]
      : undefined;
    if (schema === undefined) {
      continue;
    }
    const classification = classifyProp(prop, schema);
    if (classification.kind === "input-only") {
      inputOnly.push(prop);
      continue;
    }
    const isRequired = required.has(prop);
    // A dot-path leaf is required only when the object prop is required and
    // the child is required inside it; either side optional makes it optional.
    const candidates: FlagSpec[] = [];
    if (classification.kind === "flag") {
      candidates.push({ ...classification.spec, required: isRequired });
    } else {
      for (const { requiredInObject, ...spec } of classification.children) {
        candidates.push({ ...spec, required: isRequired && requiredInObject });
      }
    }
    for (const candidate of candidates) {
      if (RESERVED_FLAGS.has(candidate.flag)) {
        throw new RouteGenerationError(
          `Generated flag ${candidate.flag} (from prop ${candidate.prop}) collides with a reserved global flag`,
        );
      }
      const parserKey = flagKey(candidate);
      if (seenFlagKeys.has(parserKey)) {
        throw new RouteGenerationError(
          `Flag ${candidate.flag} normalizes to duplicate parser key ${parserKey}; add a flagRename annotation`,
        );
      }
      seenFlagKeys.add(parserKey);
      flags.push(candidate);
    }
  }

  return { flags, inputOnly };
};

const scopeOf = (annotation: ToolAnnotation): ToolScope | undefined =>
  annotation.scope;

/** Split an unknown tool name into a `[domain, verb]` command path (spec S1 rule 5). */
const heuristicCommandPath = (name: string): readonly string[] => {
  const underscore = name.indexOf("_");
  if (underscore === -1) {
    return [kebabCase(name)];
  }
  const head = name.slice(0, underscore);
  const rest = name.slice(underscore + 1).replace(/^[_-]+/u, "");
  if (rest.length === 0) {
    return [kebabCase(name)];
  }
  if (VERB_PREFIXES.has(head)) {
    return [kebabCase(rest), head];
  }
  return [kebabCase(head), kebabCase(rest)];
};

/**
 * The annotated base64 prop `--file <path>` fills, kept only while the schema
 * still backs it: a capped string this generator can state a ceiling for.
 *
 * Dropping the flag rather than failing is what the runtime call site needs. A
 * live registry that renamed or uncapped the prop would otherwise take the
 * whole rebuilt tree down over one annotation; here the command survives with
 * its plain base64 flag. The build-time invariant — the committed snapshot must
 * back every annotation — is a test over the generated tree
 * (`local-file-flag.test.ts`), which fails loudly and cannot be reached by a
 * server.
 */
const resolveLocalFileProp = ({
  annotation,
  properties,
}: {
  annotation: ToolAnnotation | undefined;
  properties: Record<string, JsonSchema>;
}): string | undefined => {
  const prop = annotation?.localFileBase64Prop;
  if (prop === undefined) {
    return undefined;
  }
  const propSchema = Object.hasOwn(properties, prop)
    ? properties[prop]
    : undefined;
  if (
    propSchema === undefined ||
    propSchema["type"] !== "string" ||
    typeof propSchema["maxLength"] !== "number"
  ) {
    return undefined;
  }
  return prop;
};

const toolMetadata = ({
  listing,
  annotation,
}: {
  listing: RegistryToolListing;
  annotation: ToolAnnotation | undefined;
}) => {
  const feature = annotation?.feature ?? listing.feature;
  const featureId = annotation?.featureId ?? listing.featureId;
  const additionalScopes = annotation?.additionalScopes;
  const requestTimeoutMs = annotation?.requestTimeoutMs;
  const scope = annotation ? scopeOf(annotation) : undefined;
  const readOnlyHint = listing.annotations?.readOnlyHint;
  return {
    ...(feature === undefined ? {} : { feature }),
    ...(featureId === undefined ? {} : { featureId }),
    ...(additionalScopes === undefined ? {} : { additionalScopes }),
    ...(annotation?.downloadable === true
      ? { downloadable: annotation.downloadable }
      : {}),
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    ...(scope === undefined ? {} : { scope }),
    ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
  };
};

const leafSpecsForTool = ({
  listing,
  annotation,
}: {
  listing: RegistryToolListing;
  annotation: ToolAnnotation | undefined;
}): LeafCommandSpec[] => {
  const schema: JsonSchema = listing.inputSchema;
  const properties = propertyMap(schema);
  const requiredList = Array.isArray(schema["required"])
    ? schema["required"].filter((r): r is string => typeof r === "string")
    : [];
  const required = new Set(requiredList);
  const destructiveHint = listing.annotations?.destructiveHint === true;

  const command = annotation?.command ?? heuristicCommandPath(listing.name);
  const metadata = toolMetadata({ listing, annotation });
  const itemsKey = annotation?.itemsKey;
  const textPath = annotation?.windowedText?.textPath;
  const windowedText = textPath !== undefined;
  const followable = annotation?.perEntryCursor !== true;
  const confirmPassthrough = annotation?.confirmPassthrough;
  const composite = annotation?.composite;
  const localFileBase64Prop = resolveLocalFileProp({ annotation, properties });
  const mode = resolvePaginationMode(properties, annotation);
  const paginated = mode !== "none";

  const paginationSkip = new Set<string>();
  if (mode === "full") {
    paginationSkip.add(CURSOR_ARG);
    paginationSkip.add(LIMIT_ARG);
  } else if (mode === "cursor-only") {
    paginationSkip.add(CURSOR_ARG);
  }
  // A tool that declares a boolean `confirm` gate (either the whole tool is
  // destructive, or one discriminated subcommand is) hides it from the generated
  // flags on every leaf: the reserved --yes flow owns it, and the executor
  // injects `confirm: true` only after confirming an actually-destructive op.
  if (destructiveHint || properties[CONFIRM_ARG] !== undefined) {
    paginationSkip.add(CONFIRM_ARG);
  }

  // Discriminator split (spec S2). An ANNOTATED tool splits only when its
  // annotation explicitly marks a `discriminator` (so a plain required-enum
  // filter such as `lookup_business_registry.registry` stays a normal flag). An
  // UNKNOWN tool (runtime, no annotation) falls back to the safe-superset
  // heuristic: split on its first required-enum prop.
  const discriminatorProp = annotation
    ? annotation.discriminator?.prop
    : Object.keys(properties).find((prop) => {
        const values = enumValues(properties[prop] ?? {});
        return values !== undefined && required.has(prop);
      });

  if (discriminatorProp !== undefined) {
    const propSchema = Object.hasOwn(properties, discriminatorProp)
      ? properties[discriminatorProp]
      : undefined;
    const values = enumValues(propSchema ?? {}) ?? [];
    const skipWithDiscriminator = new Set([
      ...paginationSkip,
      discriminatorProp,
    ]);
    const baseRequired = new Set(
      [...required].filter((r) => r !== discriminatorProp),
    );

    const specs: LeafCommandSpec[] = [];
    for (const value of values) {
      const subcommands = annotation?.discriminator?.subcommands;
      const sub =
        subcommands !== undefined && Object.hasOwn(subcommands, value)
          ? subcommands[value]
          : undefined;
      const subCommandName = sub?.command ?? kebabCase(value);
      const subRequired = new Set([...baseRequired, ...(sub?.required ?? [])]);
      const { flags, inputOnly } = buildFlags({
        properties,
        required: subRequired,
        includeProps: sub?.include,
        skipProps: skipWithDiscriminator,
      });
      specs.push({
        commandPath: [...command, subCommandName],
        toolName: listing.name,
        ...describe(listing.description),
        discriminatorInject: { [discriminatorProp]: value },
        flags,
        inputOnly,
        paginated,
        followable,
        windowedText,
        ...(textPath === undefined ? {} : { textPath }),
        ...(itemsKey === undefined ? {} : { itemsKey }),
        ...(composite === undefined ? {} : { composite }),
        destructive: sub?.destructive ?? destructiveHint,
        ...(confirmPassthrough === undefined ? {} : { confirmPassthrough }),
        ...(localFileBase64Prop === undefined ? {} : { localFileBase64Prop }),
        ...metadata,
        inputSchema: schema,
      });
    }
    return specs;
  }

  const { flags, inputOnly } = buildFlags({
    properties,
    required,
    includeProps: undefined,
    skipProps: paginationSkip,
  });

  return [
    {
      commandPath: command,
      toolName: listing.name,
      ...describe(listing.description),
      flags,
      inputOnly,
      paginated,
      followable,
      windowedText,
      ...(textPath === undefined ? {} : { textPath }),
      ...(itemsKey === undefined ? {} : { itemsKey }),
      ...(composite === undefined ? {} : { composite }),
      destructive: confirmPassthrough === true ? false : destructiveHint,
      ...(confirmPassthrough === undefined ? {} : { confirmPassthrough }),
      ...(localFileBase64Prop === undefined ? {} : { localFileBase64Prop }),
      ...metadata,
      inputSchema: schema,
    },
  ];
};

const insertLeaf = (root: RouteNode, spec: LeafCommandSpec): void => {
  if (root.kind !== "route") {
    throw new RouteGenerationError("Cannot insert into a leaf node");
  }
  const path = spec.commandPath;
  const top = path[0];
  if (top !== undefined && RESERVED_TOP_LEVEL_NAMES.has(top)) {
    throw new RouteGenerationError(
      `Command domain '${top}' (tool ${spec.toolName}) collides with a reserved top-level name`,
    );
  }

  let node: RouteNode = root;
  for (let index = 0; index < path.length - 1; index += 1) {
    const segment = path[index];
    if (segment === undefined) {
      continue;
    }
    if (node.kind !== "route") {
      throw new RouteGenerationError(
        `Command path ${path.join(" ")} passes through leaf '${segment}'`,
      );
    }
    const existing: RouteNode | undefined = Object.hasOwn(
      node.children,
      segment,
    )
      ? node.children[segment]
      : undefined;
    if (existing === undefined) {
      const created: RouteNode = { kind: "route", children: {} };
      Object.defineProperty(node.children, segment, {
        value: created,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      node = created;
      continue;
    }
    node = existing;
  }

  const verb = path.at(-1);
  if (verb === undefined) {
    throw new RouteGenerationError(
      `Tool ${spec.toolName} produced an empty command path`,
    );
  }
  if (node.kind !== "route") {
    throw new RouteGenerationError(
      `Command path ${path.join(" ")} cannot attach under a leaf`,
    );
  }
  if (Object.hasOwn(node.children, verb) && node.children[verb] !== undefined) {
    throw new RouteGenerationError(
      `Duplicate command '${path.join(" ")}' (tool ${spec.toolName})`,
    );
  }
  Object.defineProperty(node.children, verb, {
    value: { kind: "leaf", spec },
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

/**
 * THE generator. Deterministic and pure: same inputs -> byte-identical
 * `RouteNode`. Excludes tools annotated `excluded`, splits required-enum
 * discriminators into subcommands, maps every prop to a flag or `inputOnly`
 * per spec S3, and fails hard on any reserved-name or kebab collision.
 */
export const generateRouteMap = (
  listings: readonly RegistryToolListing[],
  annotations: Readonly<Record<string, ToolAnnotation>>,
): RouteNode => {
  const root: RouteNode = { kind: "route", children: {} };

  for (const listing of listings) {
    const annotation = Object.hasOwn(annotations, listing.name)
      ? annotations[listing.name]
      : undefined;
    if (annotation?.excluded === true) {
      continue;
    }
    for (const spec of leafSpecsForTool({ listing, annotation })) {
      insertLeaf(root, spec);
    }
  }

  return root;
};

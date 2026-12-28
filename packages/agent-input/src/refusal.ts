import { panic } from "better-result";

import { distance } from "@stll/fuzzy-search";

import { countrySpellingPhrase } from "./country";
import type { AgentInputRefusalReason } from "./normalized";
import { AGENT_INPUT_REFUSAL_REASON } from "./normalized";
import type { AgentInputNormalizationAnnotation } from "./schema";
import {
  agentInputNormalizationGuidance,
  annotationOf,
  branchesOf,
  childSchemasOf,
  inferredAnnotationOf,
  resolveLocalReference,
  stringEnumOf,
} from "./schema";

/**
 * One refused argument before the tool's served schema has worded it.
 * Carries path and reason only (plus `declaredMessage` exclusively for
 * cross-field `partial_check` or declared cursor checks) so raw validator
 * wording cannot enter the generator.
 */
export type RefusalInputIssue = {
  readonly path: string;
  readonly reason: AgentInputRefusalReason;
  readonly declaredMessage?: string | undefined;
  /**
   * Unsplit key name when `reason === "unknown_parameter"`, so keys containing
   * a dot (e.g. `"a.b"`) are never split as a path.
   */
  readonly unknownKey?: string | undefined;
  /** Parent object path for `unknown_parameter` when `unknownKey` is set. */
  readonly parentPath?: string | undefined;
  /**
   * Optional parent object discriminator key/value pairs along a discriminated
   * union path, used solely to select the active union branch (never echoed).
   */
  readonly activeDiscriminator?: Readonly<Record<string, string>> | undefined;
};

export type RefusalInputIssues = readonly [
  RefusalInputIssue,
  ...RefusalInputIssue[],
];

export type WordedRefusalIssue = {
  readonly path: string;
  readonly message: string;
  readonly reason: AgentInputRefusalReason;
};

export type WordedRefusalIssues = readonly [
  WordedRefusalIssue,
  ...WordedRefusalIssue[],
];

export type WordedRefusal = {
  readonly message: string;
  readonly hint: string;
  readonly issues: WordedRefusalIssues;
};

const REASON_GROUP_LABEL = {
  missing: "Missing",
  unknown_parameter: "Unknown parameter",
  wrong_type: "Wrong type",
  out_of_range: "Out of range",
  too_long: "Too long",
  unrecognized: "Unrecognised",
  conflict: "Conflict",
  ambiguous: "Ambiguous",
  not_admitted: "Not admitted",
  malformed_cursor: "Malformed cursor",
  foreign_cursor: "Foreign cursor",
  expired_cursor: "Expired cursor",
} as const satisfies Record<AgentInputRefusalReason, string>;

const MAX_LISTED_ITEMS = 8;
const MAX_TOTAL_HINT_CHARS = 1200;
const MAX_KEY_DISTANCE_CHARS = 128;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isUnknownArray = (value: unknown): value is unknown[] =>
  Array.isArray(value);

const formatLiteral = (value: unknown): string => JSON.stringify(value);

const formatCappedList = <T>(
  items: readonly T[],
  format: (item: T) => string,
  max = MAX_LISTED_ITEMS,
): string => {
  if (items.length <= max) {
    return items.map(format).join(", ");
  }
  const shown = items.slice(0, max).map(format).join(", ");
  return `${shown} (+${items.length - max} more)`;
};

const singleLiteralOf = (
  node: Record<string, unknown>,
): { has: true; value: unknown } | { has: false } => {
  if (Object.hasOwn(node, "const")) {
    return { has: true, value: node["const"] };
  }
  const enumValues = node["enum"];
  if (isUnknownArray(enumValues) && enumValues.length === 1) {
    return { has: true, value: enumValues[0] };
  }
  return { has: false };
};

/** Filter union branches to those matching a valid discriminator value. */
const filterBranchesByDiscriminator = (
  branches: readonly Record<string, unknown>[],
  discriminator: Readonly<Record<string, string>> | undefined,
): readonly Record<string, unknown>[] => {
  if (discriminator === undefined) {
    return branches;
  }
  const entries = Object.entries(discriminator);
  if (entries.length === 0) {
    return branches;
  }
  const matched = branches.filter((branch) => {
    const props = branch["properties"];
    if (!isRecord(props)) {
      return false;
    }
    return entries.some(([key, value]) => {
      const prop = props[key];
      if (!isRecord(prop)) {
        return false;
      }
      const lit = singleLiteralOf(prop);
      return lit.has && lit.value === value;
    });
  });
  return matched.length > 0 ? matched : branches;
};

/** Expand `$ref`, `anyOf`, `oneOf`, and `allOf` through `schema.ts`'s `branchesOf`. */
export const schemaBranches = (
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  discriminator?: Readonly<Record<string, string>>,
): Record<string, unknown>[] => {
  const expanded = branchesOf(schema, root);
  const all: Record<string, unknown>[] = [];
  for (const node of expanded) {
    const allOf = node["allOf"];
    if (isUnknownArray(allOf)) {
      if (isRecord(node["properties"])) {
        all.push({ ...node, allOf: undefined });
      }
      for (const member of allOf) {
        for (const sub of branchesOf(member, root)) {
          all.push(sub);
        }
      }
    } else {
      all.push(node);
    }
  }
  return [...filterBranchesByDiscriminator(all, discriminator)];
};

/** Resolve the served JSON Schema node(s) at a dotted path. */
const resolveSchemaAtPath = (
  root: Record<string, unknown>,
  path: string,
  discriminator?: Readonly<Record<string, string>>,
): Record<string, unknown>[] => {
  const segments = path
    .split(".")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  let current: Record<string, unknown>[] = [root];
  for (const rawSegment of segments) {
    const isArrayElement = rawSegment === "[]" || /^\d+$/u.test(rawSegment);
    const hasArraySuffix = !isArrayElement && rawSegment.endsWith("[]");
    const stepSegments = hasArraySuffix
      ? [rawSegment.slice(0, -2), "[]"]
      : [rawSegment];

    for (const segment of stepSegments) {
      const next: Record<string, unknown>[] = [];
      const elementStep = segment === "[]" || /^\d+$/u.test(segment);
      for (const node of current) {
        for (const expanded of schemaBranches(node, root, discriminator)) {
          if (elementStep) {
            const items = expanded["items"];
            if (isRecord(items)) {
              next.push(items);
            }
            continue;
          }
          for (const child of childSchemasOf(expanded, segment)) {
            if (isRecord(child)) {
              next.push(child);
            }
          }
        }
      }
      current = next;
      if (current.length === 0) {
        return [];
      }
    }
  }
  return current;
};

/** Every declared property name at the given object schema node(s). */
const declaredPropertiesOf = (
  nodes: readonly Record<string, unknown>[],
  root: Record<string, unknown>,
  discriminator?: Readonly<Record<string, string>>,
): string[] => {
  const names = new Set<string>();
  for (const node of nodes) {
    for (const expanded of schemaBranches(node, root, discriminator)) {
      const properties = expanded["properties"];
      if (isRecord(properties)) {
        for (const key of Object.keys(properties)) {
          names.add(key);
        }
      }
    }
  }
  return [...names];
};

const normalizedKey = (name: string): string =>
  name.toLowerCase().replaceAll(/[-_.]/gu, "");

const keyDistance = (unknownKey: string, candidate: string): number =>
  Math.min(
    distance(unknownKey.toLowerCase(), candidate.toLowerCase()),
    distance(normalizedKey(unknownKey), normalizedKey(candidate)),
  );

/**
 * The single clearly closest declared property name, or undefined when none
 * is close enough or two candidates tie.
 */
const clearNearestName = (
  unknownKey: string,
  declared: readonly string[],
): string | undefined => {
  if (
    unknownKey.length === 0 ||
    unknownKey.length > MAX_KEY_DISTANCE_CHARS ||
    declared.length === 0
  ) {
    return undefined;
  }
  const threshold = Math.max(2, Math.floor(unknownKey.length / 3));
  const scored = declared
    .map((candidate) => ({
      candidate,
      dist: keyDistance(unknownKey, candidate),
    }))
    .filter(({ dist }) => dist <= threshold)
    .toSorted(
      (a, b) => a.dist - b.dist || a.candidate.localeCompare(b.candidate),
    );
  const best = scored.at(0);
  if (best === undefined) {
    return undefined;
  }
  const second = scored.at(1);
  if (second !== undefined && second.dist === best.dist) {
    return undefined;
  }
  return best.candidate;
};

const resolveParentPath = (issue: RefusalInputIssue): string => {
  if (issue.parentPath !== undefined) {
    return issue.parentPath;
  }
  if (issue.unknownKey !== undefined) {
    return "";
  }
  return issue.path
    .split(".")
    .filter((segment) => segment.length > 0)
    .slice(0, -1)
    .join(".");
};

const unknownParameterDetails = (
  root: Record<string, unknown>,
  issue: RefusalInputIssue,
): { unknownKey: string; nearest: string | undefined; declared: string[] } => {
  const segments = issue.path
    .split(".")
    .filter((segment) => segment.length > 0);
  const unknownKey = issue.unknownKey ?? segments.at(-1) ?? issue.path;
  const parentPath = resolveParentPath(issue);
  const parentNodes =
    parentPath.length === 0
      ? [root]
      : resolveSchemaAtPath(root, parentPath, issue.activeDiscriminator);
  const declared = declaredPropertiesOf(
    parentNodes,
    root,
    issue.activeDiscriminator,
  );
  return {
    unknownKey,
    nearest: clearNearestName(unknownKey, declared),
    declared,
  };
};

/** The sentence without the marks that end it. */
const withoutEndMarks = (text: string): string => {
  let end = text.length;
  while (end > 0 && ".!?".includes(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
};

const endSentence = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return "";
  }
  return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
};

const stripAppendedGuidance = (
  description: string,
  annotation: AgentInputNormalizationAnnotation | undefined,
): string => {
  const trimmed = description.trim();
  if (annotation === undefined) {
    return trimmed;
  }
  const guidance = agentInputNormalizationGuidance(annotation);
  if (trimmed === guidance) {
    return "";
  }
  if (trimmed.endsWith(guidance)) {
    return trimmed.slice(0, -guidance.length).trim();
  }
  return trimmed;
};

const isNullOnlyBranch = (node: Record<string, unknown>): boolean =>
  node["type"] === "null";

const formatObjectBranchShape = (node: Record<string, unknown>): string => {
  const properties = isRecord(node["properties"]) ? node["properties"] : {};
  const required = isUnknownArray(node["required"])
    ? node["required"].filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const allKeys = required.length > 0 ? required : Object.keys(properties);
  if (allKeys.length === 0) {
    return "object";
  }
  const formatField = (key: string): string => {
    const prop = properties[key];
    if (isRecord(prop)) {
      const lit = singleLiteralOf(prop);
      if (lit.has) {
        return `${key}: ${formatLiteral(lit.value)}`;
      }
    }
    return key;
  };
  return `{ ${formatCappedList(allKeys, formatField, 6)} }`;
};

const formatNumericBounds = (
  typeLabel: string,
  node: Record<string, unknown>,
): string => {
  const min = typeof node["minimum"] === "number" ? node["minimum"] : undefined;
  const max = typeof node["maximum"] === "number" ? node["maximum"] : undefined;

  if (min !== undefined && max !== undefined) {
    return `${typeLabel}, ${min}..${max}`;
  }
  if (min !== undefined) {
    return `${typeLabel}, min ${min}`;
  }
  if (max !== undefined) {
    return `${typeLabel}, max ${max}`;
  }
  return typeLabel;
};

const STRING_KIND_LABELS: Partial<Record<string, string>> = {
  currency: '3-letter currency code (e.g. "CZK", "EUR")',
  "data-box": "7-character data box ID",
  eli: "statute ELI string",
  email: "email address",
  locale: 'BCP-47 language tag (e.g. "cs" or "en-GB")',
  slug: "slug (a-z, 0-9, hyphens)",
  uuid: "UUID string",
};

const STRING_FORMAT_LABELS: Partial<Record<string, string>> = {
  date: "ISO date YYYY-MM-DD",
  "date-time": "ISO 8601 date-time string",
  email: "email address",
  uri: "URL string",
  url: "URL string",
  uuid: "UUID string",
};

const formatStringBase = (
  format: string | undefined,
  annotation: AgentInputNormalizationAnnotation | undefined,
): string => {
  if (annotation?.kind === "date") {
    return annotation.bound === undefined
      ? "ISO date YYYY-MM-DD"
      : `ISO date YYYY-MM-DD (a bare year or year-month reads as its ${annotation.bound === "start" ? "first" : "last"} day)`;
  }
  if (annotation !== undefined) {
    const kindLabel = STRING_KIND_LABELS[annotation.kind];
    if (kindLabel !== undefined) {
      return kindLabel;
    }
  }
  if (format !== undefined) {
    return STRING_FORMAT_LABELS[format] ?? `${format} string`;
  }
  return "string";
};

const formatStringSpec = (
  node: Record<string, unknown>,
  annotation: AgentInputNormalizationAnnotation | undefined,
): string => {
  const format =
    typeof node["format"] === "string" ? node["format"] : undefined;
  const minLength =
    typeof node["minLength"] === "number" ? node["minLength"] : undefined;
  const maxLength =
    typeof node["maxLength"] === "number" ? node["maxLength"] : undefined;

  let base = formatStringBase(format, annotation);
  if (minLength === 1 && base === "string") {
    base = "non-empty string";
    return maxLength === undefined ? base : `${base}, max ${maxLength} chars`;
  }
  if (minLength !== undefined && maxLength !== undefined) {
    return `${base}, ${minLength}..${maxLength} chars`;
  }
  if (minLength !== undefined && minLength > 1) {
    return `${base}, min ${minLength} chars`;
  }
  if (minLength === 1) {
    return `${base}, non-empty`;
  }
  if (maxLength !== undefined) {
    return `${base}, max ${maxLength} chars`;
  }
  return base;
};

const summarizeItemType = (
  items: unknown,
  root: Record<string, unknown>,
): string => {
  if (!isRecord(items)) {
    return "items";
  }
  const resolved =
    typeof items["$ref"] === "string"
      ? resolveLocalReference(items["$ref"], root)
      : items;
  if (!isRecord(resolved)) {
    return "items";
  }
  const enumValues = stringEnumOf(resolved);
  if (enumValues !== undefined) {
    return `values from: ${formatCappedList(enumValues, formatLiteral)}`;
  }
  const type = resolved["type"];
  if (type === "string") {
    return resolved["format"] === "uuid" ? "UUID strings" : "strings";
  }
  if (type === "integer") {
    return "integers";
  }
  if (type === "number") {
    return "numbers";
  }
  if (type === "boolean") {
    return "booleans";
  }
  if (type === "object") {
    return formatObjectBranchShape(resolved);
  }
  const union = resolved["anyOf"] ?? resolved["oneOf"];
  if (isUnknownArray(union)) {
    const branches = union.filter(isRecord).filter((b) => !isNullOnlyBranch(b));
    if (branches.length > 0 && branches.every((b) => b["type"] === "object")) {
      return formatCappedList(branches, formatObjectBranchShape, 4).replaceAll(
        ", ",
        " | ",
      );
    }
  }
  return "items";
};

const formatArraySpec = (
  node: Record<string, unknown>,
  root: Record<string, unknown>,
): string => {
  const minItems =
    typeof node["minItems"] === "number" ? node["minItems"] : undefined;
  const maxItems =
    typeof node["maxItems"] === "number" ? node["maxItems"] : undefined;
  const itemSummary = summarizeItemType(node["items"], root);
  const base = `array of ${itemSummary}`;

  if (minItems !== undefined && maxItems !== undefined) {
    return `${base}, ${minItems}..${maxItems} items`;
  }
  if (minItems !== undefined) {
    return `${base}, min ${minItems} ${minItems === 1 ? "item" : "items"}`;
  }
  if (maxItems !== undefined) {
    return `${base}, max ${maxItems} ${maxItems === 1 ? "item" : "items"}`;
  }
  return base;
};

const schemaTypeNames = (rawType: unknown): string[] => {
  if (isUnknownArray(rawType)) {
    return rawType.filter(
      (t): t is string => typeof t === "string" && t !== "null",
    );
  }
  return typeof rawType === "string" ? [rawType] : [];
};

const formatObjectTypeSpec = (node: Record<string, unknown>): string => {
  const properties = isRecord(node["properties"])
    ? node["properties"]
    : undefined;
  const required = isUnknownArray(node["required"])
    ? node["required"].filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  if (required.length > 0) {
    return `object with required fields: ${formatCappedList(required, (k) => `\`${k}\``)}`;
  }
  if (properties !== undefined) {
    const keys = Object.keys(properties);
    if (keys.length > 0) {
      return `object with fields: ${formatCappedList(keys, (k) => `\`${k}\``)}`;
    }
  }
  return "object";
};

const formatUnionTypeSpec = (
  union: unknown[],
  root: Record<string, unknown>,
  depth: number,
  discriminator?: Readonly<Record<string, string>>,
): string | undefined => {
  const nonNull = filterBranchesByDiscriminator(
    union.filter(isRecord).filter((b) => !isNullOnlyBranch(b)),
    discriminator,
  );
  if (nonNull.length === 1 && nonNull[0] !== undefined) {
    return formatCompactTypeSpec(nonNull[0], root, depth - 1);
  }
  const literals = nonNull.map(singleLiteralOf);
  if (nonNull.length > 0 && literals.every((l) => l.has)) {
    return `one of: ${formatCappedList(literals, (l) => formatLiteral(l.value))}`;
  }
  if (nonNull.length > 0 && nonNull.every((b) => b["type"] === "object")) {
    const shapes = nonNull.map(formatObjectBranchShape);
    const [first, second, ...others] = shapes;
    if (first !== undefined && second !== undefined && others.length === 0) {
      return `either ${first} or ${second}`;
    }
    return `one of: ${formatCappedList(shapes, (s) => s, 4).replaceAll(", ", " | ")}`;
  }
  const parts = [
    ...new Set(
      nonNull.map((branch) => formatCompactTypeSpec(branch, root, depth - 1)),
    ),
  ];
  return parts.length > 0 ? parts.join(" or ") : undefined;
};

const formatSingleTypeSpec = (
  typeName: string,
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  annotation: AgentInputNormalizationAnnotation | undefined,
): string => {
  switch (typeName) {
    case "string":
      return formatStringSpec(node, annotation);
    case "integer":
      return formatNumericBounds("integer", node);
    case "number":
      return formatNumericBounds("number", node);
    case "boolean":
      return "boolean (true or false)";
    case "array":
      return formatArraySpec(node, root);
    case "object":
      return formatObjectTypeSpec(node);
    case "null":
      return "null";
    default:
      return typeName;
  }
};

const formatCountryExpectation = (
  admitted: readonly string[] | undefined,
  spelling: "alpha-2" | "alpha-3",
): string => {
  const phrase = countrySpellingPhrase({ admitted, spelling, style: "short" });
  const supported =
    admitted !== undefined && admitted.length > 0
      ? ` Supported: ${formatCappedList(admitted, (code) => code, 12)}.`
      : "";
  return `Provide as ${phrase}.${supported}`;
};

const formatCompactTypeSpec = (
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  depth = 4,
  discriminator?: Readonly<Record<string, string>>,
): string => {
  if (depth <= 0) {
    return "valid value";
  }
  if (typeof node["$ref"] === "string") {
    const resolved = resolveLocalReference(node["$ref"], root);
    if (isRecord(resolved) && resolved !== node) {
      return formatCompactTypeSpec(resolved, root, depth - 1, discriminator);
    }
  }
  const explicitAnnotation = annotationOf(node);
  const annotation = explicitAnnotation ?? inferredAnnotationOf(node);

  if (annotation?.kind === "country") {
    return formatCountryExpectation(
      annotation.country.admitted,
      annotation.country.spelling,
    );
  }
  if (annotation?.kind === "date-format") {
    return '{"locale":"en-GB","style":"short"} or "en-GB-short"';
  }

  const single = singleLiteralOf(node);
  if (single.has) {
    return `must be ${formatLiteral(single.value)}`;
  }
  const stringEnum = stringEnumOf(node);
  if (stringEnum !== undefined) {
    return `one of: ${formatCappedList(stringEnum, formatLiteral)}`;
  }
  const enumValues = node["enum"];
  if (isUnknownArray(enumValues) && enumValues.length > 0) {
    return `one of: ${formatCappedList(enumValues, formatLiteral)}`;
  }

  const union = node["anyOf"] ?? node["oneOf"];
  if (isUnknownArray(union)) {
    const unionSpec = formatUnionTypeSpec(union, root, depth, discriminator);
    if (unionSpec !== undefined) {
      return unionSpec;
    }
  }

  const types = schemaTypeNames(node["type"]);
  if (types.length === 1 && types[0] !== undefined) {
    return formatSingleTypeSpec(types[0], node, root, annotation);
  }
  return types.length > 1 ? types.join(" or ") : "valid value";
};

const describeNodeHint = (
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  discriminator?: Readonly<Record<string, string>>,
): string => {
  const explicitAnnotation = annotationOf(node);
  const annotation = explicitAnnotation ?? inferredAnnotationOf(node);
  const description =
    typeof node["description"] === "string"
      ? stripAppendedGuidance(node["description"], explicitAnnotation)
      : "";

  if (annotation?.kind === "country") {
    const countryExpectation = formatCountryExpectation(
      annotation.country.admitted,
      annotation.country.spelling,
    );
    return description.length === 0
      ? countryExpectation
      : `${endSentence(description)} ${countryExpectation}`;
  }

  const spec = formatCompactTypeSpec(node, root, 4, discriminator);
  if (description.length === 0) {
    return `Type: ${endSentence(spec)}`;
  }
  return `${endSentence(description)} Type: ${endSentence(spec)}`;
};

const formatIssueMessage = (
  root: Record<string, unknown>,
  issue: RefusalInputIssue,
): string => {
  if (issue.reason === AGENT_INPUT_REFUSAL_REASON.unknownParameter) {
    const { unknownKey, nearest, declared } = unknownParameterDetails(
      root,
      issue,
    );
    if (nearest !== undefined) {
      return `Unknown parameter \`${unknownKey}\`; did you mean \`${nearest}\`?`;
    }
    if (declared.length > 0) {
      return `Unknown parameter \`${unknownKey}\`. Accepted: ${formatCappedList(declared, (k) => `\`${k}\``)}.`;
    }
    return `Unknown parameter \`${unknownKey}\`; no parameters are accepted here.`;
  }
  if (
    issue.declaredMessage !== undefined &&
    issue.declaredMessage.trim().length > 0
  ) {
    return endSentence(issue.declaredMessage);
  }
  const target = issue.path.length > 0 ? `\`${issue.path}\`` : "input";
  switch (issue.reason) {
    case AGENT_INPUT_REFUSAL_REASON.missing:
      return issue.path.length > 0
        ? `Missing required argument ${target}.`
        : "Missing required input.";
    case AGENT_INPUT_REFUSAL_REASON.wrongType:
      return `Wrong type for ${target}.`;
    case AGENT_INPUT_REFUSAL_REASON.outOfRange:
      return `Value out of range for ${target}.`;
    case AGENT_INPUT_REFUSAL_REASON.tooLong:
      return `Value too long for ${target}.`;
    case AGENT_INPUT_REFUSAL_REASON.unrecognized:
      return `Unrecognised value for ${target}.`;
    case AGENT_INPUT_REFUSAL_REASON.conflict:
      return `Conflicting arguments at ${target}.`;
    case AGENT_INPUT_REFUSAL_REASON.ambiguous:
      return `Ambiguous value for ${target}.`;
    case AGENT_INPUT_REFUSAL_REASON.notAdmitted:
      return `Value not admitted for ${target}.`;
    case AGENT_INPUT_REFUSAL_REASON.malformedCursor:
      return `Malformed cursor for ${target}.`;
    case AGENT_INPUT_REFUSAL_REASON.foreignCursor:
      return `Cursor was issued for another call (${target}).`;
    case AGENT_INPUT_REFUSAL_REASON.expiredCursor:
      return `Cursor has expired (${target}).`;
    default:
      issue.reason satisfies never;
      return panic(`Unhandled refusal reason: ${String(issue.reason)}`);
  }
};

const formatIssueHint = (
  root: Record<string, unknown>,
  issue: RefusalInputIssue,
): string => {
  if (issue.reason === AGENT_INPUT_REFUSAL_REASON.unknownParameter) {
    const { unknownKey, nearest, declared } = unknownParameterDetails(
      root,
      issue,
    );
    const label =
      issue.path.length > 0 ? `\`${issue.path}\`` : `\`${unknownKey}\``;
    if (nearest !== undefined) {
      return `${label}: unknown parameter; did you mean \`${nearest}\`?`;
    }
    if (declared.length > 0) {
      return `${label}: unknown parameter. Accepted: ${formatCappedList(declared, (k) => `\`${k}\``)}.`;
    }
    return `${label}: unknown parameter; no parameters are accepted here.`;
  }

  const declared =
    issue.declaredMessage !== undefined &&
    issue.declaredMessage.trim().length > 0
      ? endSentence(issue.declaredMessage)
      : undefined;

  if (issue.path.length === 0) {
    return declared ?? describeNodeHint(root, root, issue.activeDiscriminator);
  }

  const nodes = resolveSchemaAtPath(
    root,
    issue.path,
    issue.activeDiscriminator,
  );
  const firstNode = nodes.at(0);
  if (firstNode !== undefined) {
    const nodeHint = describeNodeHint(
      firstNode,
      root,
      issue.activeDiscriminator,
    );
    return declared === undefined
      ? `\`${issue.path}\`: ${nodeHint}`
      : `\`${issue.path}\`: ${declared} ${nodeHint}`;
  }
  if (declared !== undefined) {
    return `\`${issue.path}\`: ${declared}`;
  }
  return `\`${issue.path}\`: check the tool input schema for this argument.`;
};

const refusalIssueTarget = (issue: RefusalInputIssue): string => {
  const declared =
    issue.reason !== AGENT_INPUT_REFUSAL_REASON.unknownParameter &&
    issue.declaredMessage !== undefined &&
    issue.declaredMessage.trim().length > 0
      ? withoutEndMarks(issue.declaredMessage.trim())
      : undefined;
  if (issue.path.length > 0) {
    if (declared !== undefined) {
      return `\`${issue.path}\` (${declared})`;
    }
    return `\`${issue.path}\``;
  }
  return declared ?? "input";
};

/**
 * Group every refused argument by its closed reason into one summary sentence:
 * e.g. `Missing: \`country\`, \`source\`. Wrong type: \`limit\`.`
 * Every refused argument is always named in the message (never capped).
 */
export const formatRefusalMessage = (
  issues: readonly RefusalInputIssue[],
): string => {
  const byReason = new Map<AgentInputRefusalReason, string[]>();
  for (const issue of issues) {
    const target = refusalIssueTarget(issue);
    const group = byReason.get(issue.reason);
    if (group === undefined) {
      byReason.set(issue.reason, [target]);
    } else if (!group.includes(target)) {
      group.push(target);
    }
  }
  return [...byReason.entries()]
    .map(
      ([reason, targets]) =>
        `${REASON_GROUP_LABEL[reason]}: ${targets.join(", ")}.`,
    )
    .join(" ");
};

export const capHintParts = (parts: readonly string[]): string => {
  const kept: string[] = [];
  let length = 0;
  for (const [index, part] of parts.entries()) {
    const nextLength = length === 0 ? part.length : length + 1 + part.length;
    if (kept.length > 0 && nextLength > MAX_TOTAL_HINT_CHARS) {
      const remaining = parts.length - index;
      kept.push(
        `(+${remaining} more ${remaining === 1 ? "argument" : "arguments"}; see issues[]).`,
      );
      break;
    }
    kept.push(part);
    length = nextLength;
  }
  return kept.join(" ");
};

const hintDedupeKey = (issue: RefusalInputIssue): string => {
  if (issue.reason === AGENT_INPUT_REFUSAL_REASON.unknownParameter) {
    return `unknown:${issue.path}`;
  }
  return issue.declaredMessage === undefined
    ? issue.path
    : `${issue.path}:${issue.declaredMessage}`;
};

/**
 * Generate the complete refusal (`message`, `hint`, `issues`) for one or more
 * refused arguments from the tool's served JSON Schema alone.
 */
export const wordSchemaRefusal = (
  schema: Record<string, unknown>,
  [first, ...rest]: RefusalInputIssues,
): WordedRefusal => {
  const all = [first, ...rest] as const;
  const toWorded = (issue: RefusalInputIssue): WordedRefusalIssue => ({
    path: issue.path,
    message: formatIssueMessage(schema, issue),
    reason: issue.reason,
  });
  const wordedIssues: WordedRefusalIssues = [
    toWorded(first),
    ...rest.map(toWorded),
  ];

  const seenHintKeys = new Set<string>();
  const hintParts: string[] = [];
  for (const issue of all) {
    const key = hintDedupeKey(issue);
    if (seenHintKeys.has(key)) {
      continue;
    }
    seenHintKeys.add(key);
    hintParts.push(formatIssueHint(schema, issue));
  }

  return {
    message: formatRefusalMessage(all),
    hint: capHintParts(hintParts),
    issues: wordedIssues,
  };
};

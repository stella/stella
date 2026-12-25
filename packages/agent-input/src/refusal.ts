import { panic } from "better-result";

import type { AgentInputRefusalReason } from "./normalized";
import { AGENT_INPUT_REFUSAL_REASON } from "./normalized";
import type { AgentInputNormalizationAnnotation } from "./schema";
import {
  agentInputNormalizationGuidance,
  annotationOf,
  inferredAnnotationOf,
  resolveLocalReference,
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isUnknownArray = (value: unknown): value is unknown[] =>
  Array.isArray(value);

const MAX_EXPAND_DEPTH = 10;

/** Expand `$ref`, `anyOf`, `oneOf`, and `allOf` into concrete schema nodes. */
const expandNodes = (
  schema: unknown,
  root: unknown,
  depth = MAX_EXPAND_DEPTH,
): Record<string, unknown>[] => {
  if (!isRecord(schema) || depth <= 0) {
    return [];
  }
  const ref = schema["$ref"];
  if (typeof ref === "string") {
    const resolved = resolveLocalReference(ref, root);
    return resolved === schema ? [] : expandNodes(resolved, root, depth - 1);
  }
  const result: Record<string, unknown>[] = [schema];
  for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = schema[keyword];
    if (isUnknownArray(branches)) {
      for (const branch of branches) {
        for (const expanded of expandNodes(branch, root, depth - 1)) {
          result.push(expanded);
        }
      }
    }
  }
  return result;
};

/** Resolve the served JSON Schema node(s) at a dotted path. */
const resolveSchemaAtPath = (
  root: Record<string, unknown>,
  path: string,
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
        for (const expanded of expandNodes(node, root)) {
          if (elementStep) {
            const items = expanded["items"];
            if (isRecord(items)) {
              next.push(items);
            }
            continue;
          }
          const properties = expanded["properties"];
          if (isRecord(properties) && Object.hasOwn(properties, segment)) {
            const prop = properties[segment];
            if (isRecord(prop)) {
              next.push(prop);
              continue;
            }
          }
          const patternProperties = expanded["patternProperties"];
          let matchedPattern = false;
          if (isRecord(patternProperties)) {
            for (const [pattern, child] of Object.entries(patternProperties)) {
              if (isRecord(child) && new RegExp(pattern, "u").test(segment)) {
                next.push(child);
                matchedPattern = true;
              }
            }
          }
          if (!matchedPattern) {
            const additional = expanded["additionalProperties"];
            if (isRecord(additional)) {
              next.push(additional);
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
): string[] => {
  const names = new Set<string>();
  for (const node of nodes) {
    for (const expanded of expandNodes(node, root)) {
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

const MAX_KEY_DISTANCE_CHARS = 128;

const editDistance = (left: string, right: string): number => {
  const a = Array.from(left);
  const b = Array.from(right);
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution =
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        substitution,
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
};

const normalizedKey = (name: string): string =>
  name.toLowerCase().replaceAll(/[-_.]/gu, "");

const keyDistance = (unknownKey: string, candidate: string): number => {
  const lowerA = unknownKey.toLowerCase();
  const lowerB = candidate.toLowerCase();
  return Math.min(
    editDistance(lowerA, lowerB),
    editDistance(normalizedKey(unknownKey), normalizedKey(candidate)),
  );
};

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
      distance: keyDistance(unknownKey, candidate),
    }))
    .filter(({ distance }) => distance <= threshold)
    .toSorted(
      (a, b) =>
        a.distance - b.distance || a.candidate.localeCompare(b.candidate),
    );
  const best = scored.at(0);
  if (best === undefined) {
    return undefined;
  }
  const second = scored.at(1);
  if (second !== undefined && second.distance === best.distance) {
    return undefined;
  }
  return best.candidate;
};

const unknownParameterDetails = (
  root: Record<string, unknown>,
  path: string,
): { unknownKey: string; nearest: string | undefined; declared: string[] } => {
  const segments = path.split(".").filter((segment) => segment.length > 0);
  const unknownKey = segments.at(-1) ?? path;
  const parentPath = segments.slice(0, -1).join(".");
  const parentNodes =
    parentPath.length === 0 ? [root] : resolveSchemaAtPath(root, parentPath);
  const declared = declaredPropertiesOf(parentNodes, root);
  return {
    unknownKey,
    nearest: clearNearestName(unknownKey, declared),
    declared,
  };
};

const trimTrailingPunctuation = (text: string): string =>
  text.trim().replace(/[.!?]+$/u, "");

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

const formatLiteral = (value: unknown): string => JSON.stringify(value);

const isNullOnlyBranch = (node: Record<string, unknown>): boolean =>
  node["type"] === "null";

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

const formatObjectBranchShape = (node: Record<string, unknown>): string => {
  const properties = isRecord(node["properties"]) ? node["properties"] : {};
  const required = isUnknownArray(node["required"])
    ? node["required"].filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const keys =
    required.length > 0 ? required : Object.keys(properties).slice(0, 6);
  if (keys.length === 0) {
    return "object";
  }
  const fields = keys.map((key) => {
    const prop = properties[key];
    if (isRecord(prop)) {
      const lit = singleLiteralOf(prop);
      if (lit.has) {
        return `${key}: ${formatLiteral(lit.value)}`;
      }
    }
    return key;
  });
  return `{ ${fields.join(", ")} }`;
};

const formatNumericBounds = (
  typeLabel: string,
  node: Record<string, unknown>,
): string => {
  const min = typeof node["minimum"] === "number" ? node["minimum"] : undefined;
  const max = typeof node["maximum"] === "number" ? node["maximum"] : undefined;
  const exMin =
    typeof node["exclusiveMinimum"] === "number"
      ? node["exclusiveMinimum"]
      : undefined;
  const exMax =
    typeof node["exclusiveMaximum"] === "number"
      ? node["exclusiveMaximum"]
      : undefined;

  const bounds: string[] = [];
  if (min !== undefined && max !== undefined) {
    bounds.push(`${min}..${max}`);
  } else {
    if (min !== undefined) {
      bounds.push(`min ${min}`);
    }
    if (max !== undefined) {
      bounds.push(`max ${max}`);
    }
  }
  if (exMin !== undefined) {
    bounds.push(`> ${exMin}`);
  }
  if (exMax !== undefined) {
    bounds.push(`< ${exMax}`);
  }
  return bounds.length === 0 ? typeLabel : `${typeLabel}, ${bounds.join(", ")}`;
};

const COUNTRY_SPELLING_CLAUSE = (
  admitted: readonly string[] | undefined,
  spelling: "alpha-2" | "alpha-3",
): string => {
  if (admitted?.includes("EU") === true) {
    return 'an ISO 3166-1 code ("CZE" or "CZ"), a name ("Czechia"), or EU';
  }
  if (spelling === "alpha-2") {
    return 'an ISO 3166-1 alpha-2 code ("CZ") or a name ("Czechia")';
  }
  return 'an ISO 3166-1 code ("CZE" or "CZ") or a name ("Czechia")';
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
  const bounds: string[] = [];
  if (minLength === 1 && base === "string") {
    base = "non-empty string";
  } else if (minLength !== undefined && maxLength !== undefined) {
    bounds.push(`${minLength}..${maxLength} chars`);
  } else if (minLength !== undefined && minLength > 1) {
    bounds.push(`min ${minLength} chars`);
  }
  if (maxLength !== undefined && !(minLength !== undefined && minLength > 1)) {
    bounds.push(`max ${maxLength} chars`);
  }
  return bounds.length === 0 ? base : `${base}, ${bounds.join(", ")}`;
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
  const enumValues = resolved["enum"];
  if (isUnknownArray(enumValues) && enumValues.length > 0) {
    return `values from: ${enumValues.map(formatLiteral).join(", ")}`;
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
      return branches.map(formatObjectBranchShape).join(" | ");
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
    return `object with required fields: ${required.map((k) => `\`${k}\``).join(", ")}`;
  }
  if (properties !== undefined) {
    const keys = Object.keys(properties);
    if (keys.length > 0) {
      return `object with fields: ${keys.map((k) => `\`${k}\``).join(", ")}`;
    }
  }
  return "object";
};

const formatUnionTypeSpec = (
  union: unknown[],
  root: Record<string, unknown>,
  depth: number,
): string | undefined => {
  const nonNull = union.filter(isRecord).filter((b) => !isNullOnlyBranch(b));
  if (nonNull.length === 1 && nonNull[0] !== undefined) {
    return formatCompactTypeSpec(nonNull[0], root, depth - 1);
  }
  const literals = nonNull.map(singleLiteralOf);
  if (nonNull.length > 0 && literals.every((l) => l.has)) {
    return `one of: ${literals
      .map((l) => (l.has ? formatLiteral(l.value) : ""))
      .join(", ")}`;
  }
  if (nonNull.length > 0 && nonNull.every((b) => b["type"] === "object")) {
    const shapes = nonNull.map(formatObjectBranchShape);
    return shapes.length === 2
      ? `either ${shapes[0]} or ${shapes[1]}`
      : `one of: ${shapes.join(" | ")}`;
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

const formatCompactTypeSpec = (
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  depth = 4,
): string => {
  if (depth <= 0) {
    return "valid value";
  }
  if (typeof node["$ref"] === "string") {
    const resolved = resolveLocalReference(node["$ref"], root);
    if (isRecord(resolved) && resolved !== node) {
      return formatCompactTypeSpec(resolved, root, depth - 1);
    }
  }
  const explicitAnnotation = annotationOf(node);
  const annotation = explicitAnnotation ?? inferredAnnotationOf(node);

  if (annotation?.kind === "country") {
    const { admitted, spelling } = annotation.country;
    const spellingText = COUNTRY_SPELLING_CLAUSE(admitted, spelling);
    return admitted !== undefined && admitted.length > 0
      ? `${spellingText}. Supported: ${admitted.join(", ")}`
      : spellingText;
  }
  if (annotation?.kind === "date-format") {
    return '{"locale":"en-GB","style":"short"} or "en-GB-short"';
  }

  const single = singleLiteralOf(node);
  if (single.has) {
    return `must be ${formatLiteral(single.value)}`;
  }
  const enumValues = node["enum"];
  if (isUnknownArray(enumValues) && enumValues.length > 0) {
    return `one of: ${enumValues.map(formatLiteral).join(", ")}`;
  }

  const union = node["anyOf"] ?? node["oneOf"];
  if (isUnknownArray(union)) {
    const unionSpec = formatUnionTypeSpec(union, root, depth);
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

/**
 * Strip any raw validator wording that could accidentally appear in a
 * description, keeping the authored text readable.
 */
const sanitizeProse = (text: string): string => text.trim();

const describeNodeHint = (
  node: Record<string, unknown>,
  root: Record<string, unknown>,
): string => {
  const explicitAnnotation = annotationOf(node);
  const annotation = explicitAnnotation ?? inferredAnnotationOf(node);
  const rawDescription =
    typeof node["description"] === "string"
      ? stripAppendedGuidance(node["description"], explicitAnnotation)
      : "";
  const description = sanitizeProse(rawDescription);
  const spec = formatCompactTypeSpec(node, root);

  if (annotation?.kind === "country") {
    const { admitted, spelling } = annotation.country;
    const spellingClause = COUNTRY_SPELLING_CLAUSE(admitted, spelling);
    const supported =
      admitted !== undefined && admitted.length > 0
        ? ` Supported: ${admitted.join(", ")}.`
        : "";
    if (description.length === 0) {
      return `Provide as ${spellingClause}.${supported}`;
    }
    return `${endSentence(description)} Provide as ${spellingClause}.${supported}`;
  }

  if (description.length === 0) {
    return endSentence(spec);
  }
  return `${trimTrailingPunctuation(description)} (${spec}).`;
};

const formatIssueMessage = (
  root: Record<string, unknown>,
  issue: RefusalInputIssue,
): string => {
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
    case AGENT_INPUT_REFUSAL_REASON.unknownParameter: {
      const { unknownKey, nearest, declared } = unknownParameterDetails(
        root,
        issue.path,
      );
      if (nearest !== undefined) {
        return `Unknown parameter \`${unknownKey}\`; did you mean \`${nearest}\`?`;
      }
      if (declared.length > 0) {
        return `Unknown parameter \`${unknownKey}\`. Accepted: ${declared.map((k) => `\`${k}\``).join(", ")}.`;
      }
      return `Unknown parameter \`${unknownKey}\`; no parameters are accepted here.`;
    }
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
      issue.path,
    );
    const label =
      issue.path.length > 0 ? `\`${issue.path}\`` : `\`${unknownKey}\``;
    if (nearest !== undefined) {
      return `${label}: unknown parameter; did you mean \`${nearest}\`?`;
    }
    if (declared.length > 0) {
      return `${label}: unknown parameter. Accepted: ${declared.map((k) => `\`${k}\``).join(", ")}.`;
    }
    return `${label}: unknown parameter; no parameters are accepted here.`;
  }

  if (issue.path.length === 0) {
    if (
      issue.declaredMessage !== undefined &&
      issue.declaredMessage.trim().length > 0
    ) {
      return endSentence(issue.declaredMessage);
    }
    return describeNodeHint(root, root);
  }

  const nodes = resolveSchemaAtPath(root, issue.path);
  const firstNode = nodes.at(0);
  if (firstNode !== undefined) {
    const hintBody = describeNodeHint(firstNode, root);
    return `\`${issue.path}\`: ${hintBody}`;
  }
  if (
    issue.declaredMessage !== undefined &&
    issue.declaredMessage.trim().length > 0
  ) {
    return `\`${issue.path}\`: ${endSentence(issue.declaredMessage)}`;
  }
  return `\`${issue.path}\`: check the tool input schema for this argument.`;
};

/**
 * Group every refused argument by its closed reason into one summary sentence:
 * e.g. `Missing: \`country\`, \`source\`. Wrong type: \`limit\`.`
 */
const refusalIssueTarget = (issue: RefusalInputIssue): string => {
  if (issue.path.length > 0) {
    return `\`${issue.path}\``;
  }
  if (
    issue.declaredMessage !== undefined &&
    issue.declaredMessage.trim().length > 0
  ) {
    return trimTrailingPunctuation(issue.declaredMessage);
  }
  return "input";
};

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

  const seenHintPaths = new Set<string>();
  const hintParts: string[] = [];
  for (const issue of all) {
    const key =
      issue.reason === AGENT_INPUT_REFUSAL_REASON.unknownParameter
        ? `unknown:${issue.path}`
        : issue.path;
    if (seenHintPaths.has(key)) {
      continue;
    }
    seenHintPaths.add(key);
    hintParts.push(formatIssueHint(schema, issue));
  }

  return {
    message: formatRefusalMessage(all),
    hint: hintParts.join(" "),
    issues: wordedIssues,
  };
};

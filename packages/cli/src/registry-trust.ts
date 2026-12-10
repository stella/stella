// Trust boundary for runtime-fetched `tools/list` bodies (spec 051 S5.5). The
// runtime path turns a remote server's JSON into executable command
// definitions, so every fetched body is validated here before it can reach the
// pure `generateRouteMap`. Validation is INTERPRETED (a hand-rolled walker, no
// `Function`/`eval`/dynamic codegen; rule 1) and FAILS CLOSED (any violation is
// returned as a failure so the caller keeps the trusted baked-in tree; rule 6).
//
// The meta-schema (rule 2), the size/depth caps (rule 3), and the
// no-executable-content checks (rule 4) are enforced with the named constants
// below, exactly as the spec pins them.

import { Result } from "better-result";
import * as v from "valibot";

import type { CallerFeatureAccess } from "./feature-command-projection.js";
import {
  MCP_CAPABILITY_CATALOG,
  MCP_TOOL_NAME_PATTERN_FLAGS,
  MCP_TOOL_NAME_PATTERN_SOURCE,
} from "./generated/mcp-contract.js";
import { isCapabilityCatalogDigest } from "./live-capability-catalog.js";
import type { RegistryToolListing } from "./route-types.js";
import { compileSchemaPattern } from "./schema-pattern.js";
import { sha256Hex as hashSha256Hex } from "./sha256.js";

// --- Size / depth caps (spec S5.5 rule 3), named constants, not literals. ---
/** Reject a whole fetched body larger than this (bytes). */
export const MAX_LISTING_BYTES: number = 1024 * 1024; // 1 MiB
/** Reject a body advertising more tools than this. */
export const MAX_TOOLS = 200;
// Depth/enum caps bound recursion and abuse; they must clear the first-party
// registry with headroom (the `registry snapshot validates` test in
// registry-trust.test.ts fails closed if a shipped schema outgrows either cap).
// The deepest baked-in schema is `configure_template_fields` (depth 7); the largest enum is
// `set_practice_jurisdictions` (250). Both were raised from their spec S5.5
// starting values (depth 6, enum 200) once the real registry exceeded them.
/** Reject an `inputSchema` nested deeper than this. */
export const MAX_SCHEMA_DEPTH = 8;
/** Reject a single tool whose serialized `inputSchema` exceeds this (bytes). */
const MAX_TOOL_SCHEMA_BYTES: number = 64 * 1024; // 64 KiB
/** Reject an `enum` with more members than this. */
export const MAX_ENUM = 300;
/** Reject a `properties` object with more keys than this. */
export const MAX_PROPS = 100;

const MCP_TOOL_NAME_PATTERN = new RegExp(
  MCP_TOOL_NAME_PATTERN_SOURCE,
  MCP_TOOL_NAME_PATTERN_FLAGS,
);

/**
 * Longest display title a fetched listing may carry, in UTF-16 code units
 * (spec S5.5 rule 2). Deliberately the same unit `String.length` measures and
 * the server clamps by, and the stricter of the two possible readings: a
 * bound in code points would accept up to twice as many units for
 * astral-heavy strings.
 */
export const MAX_TOOL_TITLE_CHARS = 64;

/** The only annotation keys a fetched listing may carry (spec S5.5 rule 2). */
const ALLOWED_ANNOTATION_KEYS: ReadonlySet<string> = new Set([
  "title",
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
]);

/** The success/failure result of validating a fetched tools/list body. */
export type TrustResult =
  | {
      ok: true;
      listings: RegistryToolListing[];
      toolsListHash: string;
      featureAccess?: CallerFeatureAccess;
      /** The digest of the caller's capability catalog, when the server serves one. */
      capabilityCatalogDigest?: string;
    }
  | { ok: false; violation: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A guard that narrows to `readonly unknown[]` (not `any[]`, which `Array.isArray`
// would introduce), keeping the walker fully typed.
const isUnknownArray = (value: unknown): value is readonly unknown[] =>
  Array.isArray(value);

const SCHEMA_ARRAY_KEYWORDS = ["allOf", "anyOf", "oneOf"] as const;

// This is intentionally an allowlist, not only a list of known-dangerous
// keywords. The fetched registry is executable CLI configuration: a new JSON
// Schema keyword must not become trusted until validation and help implement
// the same semantics.
const SUPPORTED_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "additionalProperties",
  "allOf",
  "anyOf",
  "const",
  "default",
  "description",
  "enum",
  "examples",
  "flags",
  // Annotation-only per JSON Schema; the executor checks the formats it knows
  // (`date`, `date-time`, `uuid`) and ignores the rest, see json-schema-validate.
  "format",
  "items",
  "maxItems",
  "maxLength",
  "maximum",
  "minItems",
  "minLength",
  "minimum",
  "oneOf",
  "pattern",
  "patternProperties",
  "properties",
  "required",
  "source",
  "title",
  "type",
]);

const UNSUPPORTED_SCHEMA_KEYWORDS = [
  "$defs",
  "$ref",
  "contains",
  "definitions",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
  "else",
  "if",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
] as const;

/** Pull the `tools` array from a tools/list body (bare, `{tools}`, or envelope). */
const featureCapabilityNamesSchema = v.pipe(
  v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
  v.maxLength(10_000),
);
const featureToolNamesSchema = v.pipe(
  v.array(v.pipe(v.string(), v.regex(MCP_TOOL_NAME_PATTERN))),
  v.maxLength(MAX_TOOLS),
);
const featureAccessSnapshotSchema = v.object({
  capabilities: featureCapabilityNamesSchema,
  tools: featureToolNamesSchema,
  disabled: v.exactOptional(
    v.object({
      capabilities: featureCapabilityNamesSchema,
      tools: featureToolNamesSchema,
    }),
  ),
});

const extractMeta = (parsed: unknown, key: string) => {
  if (!isRecord(parsed)) {
    return undefined;
  }
  const result = parsed["result"];
  const response = isRecord(result) ? result : parsed;
  const meta = response["_meta"];
  return isRecord(meta) ? meta[key] : undefined;
};

type CatalogDigestRead =
  { ok: true; digest: string | undefined } | { ok: false };

/** The advertised catalog digest: absent, or exactly a sha256 hex digest. */
const readCapabilityCatalogDigest = (parsed: unknown): CatalogDigestRead => {
  const raw = extractMeta(parsed, MCP_CAPABILITY_CATALOG.toolsListMetaKey);
  if (raw === undefined) {
    return { ok: true, digest: undefined };
  }
  const digest = isRecord(raw) ? raw["digest"] : undefined;
  return isCapabilityCatalogDigest(digest)
    ? { ok: true, digest }
    : { ok: false };
};

const extractTools = (parsed: unknown): readonly unknown[] | undefined => {
  if (isUnknownArray(parsed)) {
    return parsed;
  }
  if (isRecord(parsed) && isUnknownArray(parsed["tools"])) {
    return parsed["tools"];
  }
  const result = isRecord(parsed) ? parsed["result"] : undefined;
  if (isRecord(result) && isUnknownArray(result["tools"])) {
    return result["tools"];
  }
  return undefined;
};

// Vendor annotations are opaque data, never schema constraints. Bound their
// nesting too, so ignoring their vocabulary does not bypass the work caps.
const annotationDepthViolation = (
  value: unknown,
  depth: number,
): string | undefined => {
  if (depth > MAX_SCHEMA_DEPTH) {
    return `schema nested deeper than ${MAX_SCHEMA_DEPTH}`;
  }
  if (!isUnknownArray(value) && !isRecord(value)) {
    return undefined;
  }
  const children = isUnknownArray(value) ? value : Object.values(value);
  for (const child of children) {
    const violation = annotationDepthViolation(child, depth + 1);
    if (violation !== undefined) {
      return violation;
    }
  }
  return undefined;
};

/**
 * Walk one `inputSchema` subtree enforcing the depth/enum/props caps and the
 * supported schema-vocabulary rule. Interpreted recursion with an explicit
 * depth counter bounds registry-controlled work.
 * Returns a violation string, or `undefined` when the subtree is within bounds.
 */
const walkSchema = (schema: unknown, depth: number): string | undefined => {
  if (depth > MAX_SCHEMA_DEPTH) {
    return `schema nested deeper than ${MAX_SCHEMA_DEPTH}`;
  }
  if (!isRecord(schema)) {
    return undefined;
  }

  if (schema["prefixItems"] !== undefined) {
    return "prefixItems tuple schemas are unsupported";
  }

  for (const keyword of UNSUPPORTED_SCHEMA_KEYWORDS) {
    if (schema[keyword] !== undefined) {
      return `${keyword} schema constraints are unsupported`;
    }
  }

  for (const keyword of Object.keys(schema)) {
    if (keyword.startsWith("x-")) {
      const violation = annotationDepthViolation(schema[keyword], depth);
      if (violation !== undefined) {
        return violation;
      }
      continue;
    }
    if (!SUPPORTED_SCHEMA_KEYWORDS.has(keyword)) {
      return `${keyword} schema constraints are unsupported`;
    }
  }

  const enumValues = schema["enum"];
  if (Array.isArray(enumValues) && enumValues.length > MAX_ENUM) {
    return `enum larger than ${MAX_ENUM}`;
  }

  const pattern = schema["pattern"];
  if (pattern !== undefined) {
    if (typeof pattern !== "string") {
      return "schema pattern must be a string";
    }
    if (compileSchemaPattern(pattern).status === "invalid") {
      return "schema pattern is invalid";
    }
  }

  if (schema["type"] === "RegExp") {
    const source = schema["source"];
    const flags = schema["flags"];
    if (
      typeof source !== "string" ||
      (flags !== undefined && typeof flags !== "string") ||
      compileSchemaPattern(
        source,
        typeof flags === "string" ? flags : undefined,
      ).status === "invalid"
    ) {
      return "RegExp schema source or flags are invalid";
    }
  }

  for (const keyword of SCHEMA_ARRAY_KEYWORDS) {
    const branches = schema[keyword];
    if (branches === undefined) {
      continue;
    }
    if (!isUnknownArray(branches)) {
      return `${keyword} must be an array`;
    }
    for (const branch of branches) {
      if (!isRecord(branch)) {
        return `${keyword} contains an invalid schema`;
      }
      const violation = walkSchema(branch, depth + 1);
      if (violation !== undefined) {
        return violation;
      }
    }
  }

  const properties = schema["properties"];
  if (properties !== undefined && !isRecord(properties)) {
    return "properties must be an object";
  }
  if (isRecord(properties)) {
    if (Object.keys(properties).length > MAX_PROPS) {
      return `properties object larger than ${MAX_PROPS}`;
    }
    for (const child of Object.values(properties)) {
      if (!isRecord(child)) {
        return "properties contains an invalid schema";
      }
      const violation = walkSchema(child, depth + 1);
      if (violation !== undefined) {
        return violation;
      }
    }
  }

  const patternProperties = schema["patternProperties"];
  if (patternProperties !== undefined && !isRecord(patternProperties)) {
    return "patternProperties must be an object";
  }
  if (isRecord(patternProperties)) {
    for (const [childPattern, child] of Object.entries(patternProperties)) {
      if (compileSchemaPattern(childPattern).status === "invalid") {
        return "patternProperties contains an invalid pattern";
      }
      if (!isRecord(child)) {
        return "patternProperties contains an invalid schema";
      }
      const violation = walkSchema(child, depth + 1);
      if (violation !== undefined) {
        return violation;
      }
    }
  }

  const items = schema["items"];
  if (Array.isArray(items)) {
    return "array-valued items tuple schemas are unsupported";
  } else if (items !== undefined && !isRecord(items)) {
    return "items must be a schema";
  } else if (isRecord(items)) {
    const violation = walkSchema(items, depth + 1);
    if (violation !== undefined) {
      return violation;
    }
  }

  const additional = schema["additionalProperties"];
  if (
    additional !== undefined &&
    typeof additional !== "boolean" &&
    !isRecord(additional)
  ) {
    return "additionalProperties must be a boolean or schema";
  }
  if (isRecord(additional)) {
    return walkSchema(additional, depth + 1);
  }

  return undefined;
};

/** Validate the `annotations` field to the known keys (rule 2). */
const annotationsViolation = (annotations: unknown): string | undefined => {
  if (annotations === undefined) {
    return undefined;
  }
  if (!isRecord(annotations)) {
    return "annotations must be an object";
  }
  for (const [key, value] of Object.entries(annotations)) {
    if (!ALLOWED_ANNOTATION_KEYS.has(key)) {
      return `annotations has an unknown key '${key}'`;
    }
    if (key === "title") {
      if (typeof value !== "string") {
        return "annotations.title must be a string";
      }
      if (value.length > MAX_TOOL_TITLE_CHARS) {
        return `annotations.title longer than ${MAX_TOOL_TITLE_CHARS}`;
      }
      continue;
    }
    if (typeof value !== "boolean") {
      return `annotations.${key} must be a boolean`;
    }
  }
  return undefined;
};

/** Project a validated entry to `RegistryToolListing`, keeping only wire fields. */
const projectListing = (
  entry: Record<string, unknown>,
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
): RegistryToolListing => {
  const rawAnnotations = entry["annotations"];
  if (!isRecord(rawAnnotations)) {
    return { name, description, inputSchema };
  }
  const annotations: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  } = {};
  if (typeof rawAnnotations["title"] === "string") {
    annotations.title = rawAnnotations["title"];
  }
  if (typeof rawAnnotations["readOnlyHint"] === "boolean") {
    annotations.readOnlyHint = rawAnnotations["readOnlyHint"];
  }
  if (typeof rawAnnotations["destructiveHint"] === "boolean") {
    annotations.destructiveHint = rawAnnotations["destructiveHint"];
  }
  if (typeof rawAnnotations["idempotentHint"] === "boolean") {
    annotations.idempotentHint = rawAnnotations["idempotentHint"];
  }
  if (typeof rawAnnotations["openWorldHint"] === "boolean") {
    annotations.openWorldHint = rawAnnotations["openWorldHint"];
  }
  return { name, description, inputSchema, annotations };
};

/** Validate one entry against the meta-schema + per-tool caps (rules 2, 3, 4). */
const validateEntry = (
  entry: unknown,
):
  | { ok: true; listing: RegistryToolListing }
  | { ok: false; violation: string } => {
  if (!isRecord(entry)) {
    return { ok: false, violation: "tool entry is not an object" };
  }

  const name = entry["name"];
  if (typeof name !== "string" || !MCP_TOOL_NAME_PATTERN.test(name)) {
    return { ok: false, violation: `tool name is invalid: ${String(name)}` };
  }

  const description = entry["description"];
  if (typeof description !== "string") {
    return {
      ok: false,
      violation: `tool ${name} description must be a string`,
    };
  }

  const inputSchema = entry["inputSchema"];
  if (!isRecord(inputSchema)) {
    return {
      ok: false,
      violation: `tool ${name} inputSchema must be an object`,
    };
  }
  if (inputSchema["type"] !== "object") {
    return {
      ok: false,
      violation: `tool ${name} inputSchema.type must be "object"`,
    };
  }
  if (!isRecord(inputSchema["properties"])) {
    return {
      ok: false,
      violation: `tool ${name} inputSchema.properties must be an object`,
    };
  }

  const schemaBytes = Buffer.byteLength(JSON.stringify(inputSchema));
  if (schemaBytes > MAX_TOOL_SCHEMA_BYTES) {
    return {
      ok: false,
      violation: `tool ${name} inputSchema larger than ${MAX_TOOL_SCHEMA_BYTES} bytes`,
    };
  }

  const annotationViolation = annotationsViolation(entry["annotations"]);
  if (annotationViolation !== undefined) {
    return { ok: false, violation: `tool ${name}: ${annotationViolation}` };
  }

  const schemaViolation = walkSchema(inputSchema, 1);
  if (schemaViolation !== undefined) {
    return { ok: false, violation: `tool ${name}: ${schemaViolation}` };
  }

  const meta = entry["_meta"];
  const featureId = isRecord(meta) ? meta["featureId"] : undefined;
  if (
    featureId !== undefined &&
    (typeof featureId !== "string" ||
      featureId.length === 0 ||
      featureId.length > 128)
  ) {
    return { ok: false, violation: "tool feature identity is invalid" };
  }
  return {
    ok: true,
    listing: {
      ...projectListing(entry, name, description, inputSchema),
      ...(typeof featureId === "string" ? { featureId } : {}),
    },
  };
};

/**
 * Validate a raw fetched `tools/list` body (spec S5.5). On success returns the
 * projected `RegistryToolListing[]` plus the sha256 of the raw body; on any
 * violation returns `{ ok: false }` so the caller falls back to the baked-in
 * tree. Never throws.
 */
export const validateFetchedToolsList = (rawBody: string): TrustResult => {
  if (Buffer.byteLength(rawBody) > MAX_LISTING_BYTES) {
    return {
      ok: false,
      violation: `body larger than ${MAX_LISTING_BYTES} bytes`,
    };
  }

  const parsed = Result.try((): unknown => JSON.parse(rawBody));
  if (Result.isError(parsed)) {
    return { ok: false, violation: "body is not valid JSON" };
  }

  const tools = extractTools(parsed.value);
  if (tools === undefined) {
    return { ok: false, violation: "body has no tools array" };
  }
  if (tools.length > MAX_TOOLS) {
    return { ok: false, violation: `more than ${MAX_TOOLS} tools` };
  }

  const listings: RegistryToolListing[] = [];
  for (const entry of tools) {
    const validated = validateEntry(entry);
    if (!validated.ok) {
      return { ok: false, violation: validated.violation };
    }
    listings.push(validated.listing);
  }

  const toolsListHash = hashSha256Hex(rawBody);
  const catalogDigest = readCapabilityCatalogDigest(parsed.value);
  if (!catalogDigest.ok) {
    return { ok: false, violation: "capability catalog digest is invalid" };
  }
  const capabilityCatalog =
    catalogDigest.digest === undefined
      ? {}
      : { capabilityCatalogDigest: catalogDigest.digest };

  const featureAccessRaw = extractMeta(parsed.value, "featureAccess");
  if (featureAccessRaw === undefined) {
    return { ok: true, listings, toolsListHash, ...capabilityCatalog };
  }
  const featureAccess = v.safeParse(
    featureAccessSnapshotSchema,
    featureAccessRaw,
  );
  if (!featureAccess.success) {
    return { ok: false, violation: "feature access snapshot is invalid" };
  }
  const disabled = featureAccess.output.disabled;
  if (
    disabled !== undefined &&
    (disabled.tools.some((name) => featureAccess.output.tools.includes(name)) ||
      disabled.capabilities.some((id) =>
        featureAccess.output.capabilities.includes(id),
      ))
  ) {
    return {
      ok: false,
      violation: "feature access snapshot contains contradictory decisions",
    };
  }
  return {
    ok: true,
    listings,
    toolsListHash,
    featureAccess: featureAccess.output,
    ...capabilityCatalog,
  };
};

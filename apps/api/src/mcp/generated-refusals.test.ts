import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  AGENT_INPUT_NORMALIZATION_KEY,
  AGENT_INPUT_REFUSAL_REASON,
  wordSchemaRefusal,
} from "@stll/agent-input";

import { createSafeId } from "@/api/lib/branded-types";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { MCP_MODES, type McpMode } from "@/api/mcp/constants";
import type { McpRequestContext } from "@/api/mcp/context";
import {
  agentInputValidationError,
  normalizeObjectInputAtBoundary,
} from "@/api/mcp/input-normalization";
import { boundaryInputSchema } from "@/api/mcp/opaque-cursor-markers";
import { listStaticMcpToolDefinitions } from "@/api/mcp/static-tool-definitions";
import type { McpToolDefinition } from "@/api/mcp/tool-types";
import {
  validationErrorResult,
  wordToolValidationError,
} from "@/api/mcp/tool-utils";
import { findUndeclaredArguments, handleMcpToolCall } from "@/api/mcp/tools";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const FORBIDDEN_VALIDATOR_WORDING = [
  "Invalid key",
  "Invalid type",
  "Expected",
  "received",
  "undefined",
] as const;

type ToolErrorEnvelope = {
  code: string;
  message: string;
  hint?: string;
  issues?: { path: string; message: string; reason: string }[];
};

const readEnvelope = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
): ToolErrorEnvelope => {
  expect(result.isError).toBe(true);
  const first = result.content.at(0);
  if (first === undefined || first.type !== "text") {
    throw new Error("Expected a text error envelope");
  }
  const parsed: unknown = JSON.parse(first.text);
  if (!isRecord(parsed) || !isRecord(parsed["error"])) {
    throw new Error("Expected { error } envelope");
  }
  const error = parsed["error"];
  return {
    code: String(error["code"]),
    message: String(error["message"]),
    ...(typeof error["hint"] === "string" ? { hint: error["hint"] } : {}),
    ...(isUnknownArray(error["issues"])
      ? {
          issues: error["issues"].filter(isRecord).map((issue) => ({
            path: String(issue["path"]),
            message: String(issue["message"]),
            reason: String(issue["reason"]),
          })),
        }
      : {}),
  };
};

const createPublicContext = (): McpRequestContext =>
  asTestRaw<McpRequestContext>({
    organizationId: createSafeId<"organization">(),
    userId: createSafeId<"user">(),
    userEmail: "test@example.com",
    memberRole: "member",
    grantedScopes: [
      "stella:read",
      "stella:law_read",
      "stella:search",
      "stella:matters_write",
      "stella:documents_write",
    ],
    accessibleWorkspaceIds: [],
    workspaceStatusById: new Map(),
    recordAuditEvent: async () => undefined,
    testDependencies: {
      admitPublicRead: async ({
        run,
      }: {
        run: (
          signal: AbortSignal | undefined,
          waitedMs: number,
        ) => Promise<unknown>;
      }) =>
        Result.ok({
          status: "leased" as const,
          value: await run(undefined, 0),
        }),
    },
  });

/** Synthesize a minimally valid value for a JSON Schema node so single-field mutations isolate one argument. */
const syntheticValidValue = (node: unknown, depth = 5): unknown => {
  if (!isRecord(node) || depth <= 0) {
    return "x";
  }
  if (Object.hasOwn(node, "const")) {
    return node["const"];
  }
  if (isUnknownArray(node["enum"]) && node["enum"].length > 0) {
    return node["enum"][0];
  }
  const union = node["anyOf"] ?? node["oneOf"];
  if (isUnknownArray(union)) {
    const firstNonNull = union.find(
      (branch) => isRecord(branch) && branch["type"] !== "null",
    );
    if (firstNonNull !== undefined) {
      return syntheticValidValue(firstNonNull, depth - 1);
    }
  }
  const annotation = node[AGENT_INPUT_NORMALIZATION_KEY];
  if (isRecord(annotation)) {
    if (annotation["kind"] === "country") {
      const country = annotation["country"];
      if (
        isRecord(country) &&
        isUnknownArray(country["admitted"]) &&
        typeof country["admitted"][0] === "string"
      ) {
        return country["admitted"][0];
      }
      return isRecord(country) && country["spelling"] === "alpha-2"
        ? "CZ"
        : "CZE";
    }
    if (annotation["kind"] === "eli") {
      return "eli/cz/sb/2012/89";
    }
    if (annotation["kind"] === "locale") {
      return "cs";
    }
    if (annotation["kind"] === "currency") {
      return "CZK";
    }
    if (annotation["kind"] === "data-box") {
      return "1234567";
    }
    if (annotation["kind"] === "email") {
      return "user@example.com";
    }
    if (annotation["kind"] === "slug") {
      return "sample-slug";
    }
    if (annotation["kind"] === "date-format") {
      return { locale: "en-GB", style: "short" };
    }
  }
  const rawType = node["type"];
  const type = isUnknownArray(rawType)
    ? rawType.find((t) => t !== "null")
    : rawType;
  switch (type) {
    case "string": {
      if (node["format"] === "uuid") {
        return "01990000-00a4-7000-8000-000000000001";
      }
      if (node["format"] === "date") {
        return "2026-01-15";
      }
      if (node["format"] === "date-time") {
        return "2026-01-15T12:00:00Z";
      }
      if (node["format"] === "email") {
        return "user@example.com";
      }
      const minLen =
        typeof node["minLength"] === "number" ? node["minLength"] : 1;
      return "a".repeat(Math.max(1, minLen));
    }
    case "integer":
    case "number": {
      const min = typeof node["minimum"] === "number" ? node["minimum"] : 1;
      return min;
    }
    case "boolean":
      return true;
    case "array": {
      const minItems =
        typeof node["minItems"] === "number" ? node["minItems"] : 1;
      const count = Math.max(1, minItems);
      return Array.from({ length: count }, () =>
        syntheticValidValue(node["items"], depth - 1),
      );
    }
    case "object": {
      const properties = isRecord(node["properties"]) ? node["properties"] : {};
      const required = isUnknownArray(node["required"])
        ? node["required"].filter(
            (key): key is string => typeof key === "string",
          )
        : [];
      return Object.fromEntries(
        required.map((key) => [
          key,
          syntheticValidValue(properties[key], depth - 1),
        ]),
      );
    }
    default:
      return "x";
  }
};

const schemaTypesOf = (rawType: unknown): unknown[] => {
  if (isUnknownArray(rawType)) {
    return rawType;
  }
  return typeof rawType === "string" ? [rawType] : [];
};

/** Produce a value whose JSON type contradicts the property's schema. */
const wrongTypeValue = (node: unknown): unknown => {
  if (!isRecord(node)) {
    return 12_345;
  }
  const union = node["anyOf"] ?? node["oneOf"];
  if (isUnknownArray(union)) {
    const branchTypes = union
      .filter(isRecord)
      .flatMap((b) => schemaTypesOf(b["type"]));
    if (branchTypes.includes("object")) {
      return 12_345;
    }
    if (branchTypes.includes("number") || branchTypes.includes("integer")) {
      return { notANumber: true };
    }
    return { notMatchingUnion: true };
  }
  const types = schemaTypesOf(node["type"]);
  if (types.includes("number") || types.includes("integer")) {
    return { notANumber: true };
  }
  if (types.includes("boolean")) {
    return { notABoolean: true };
  }
  if (types.includes("object")) {
    return 12_345;
  }
  if (types.includes("array")) {
    return { notAnArray: true };
  }
  return { notAString: true };
};

/** Run the exact argument refusal pipeline for a served tool definition without calling its handler. */
const refuseToolInput = (
  tool: McpToolDefinition & { inputSchemaSource?: v.GenericSchema },
  args: Record<string, unknown>,
): ToolErrorEnvelope | null => {
  const schema = boundaryInputSchema(tool);
  const unknownArgs = findUndeclaredArguments({
    args,
    inputSchema: tool.inputSchema,
  });
  if (unknownArgs !== undefined) {
    const [first, ...rest] = unknownArgs.undeclared;
    if (first !== undefined) {
      const worded = wordSchemaRefusal(schema, [
        {
          path: first.key,
          reason: AGENT_INPUT_REFUSAL_REASON.unknownParameter,
        },
        ...rest.map((entry) => ({
          path: entry.key,
          reason: AGENT_INPUT_REFUSAL_REASON.unknownParameter,
        })),
      ]);
      return {
        code: "validation_error",
        message: worded.message,
        hint: worded.hint,
        issues: [...worded.issues],
      };
    }
  }
  const normalized = normalizeObjectInputAtBoundary({
    access: tool.access,
    exactProperties: ["confirm", "validate_only"],
    tool,
    value: args,
  });
  if (!normalized.ok) {
    const err = agentInputValidationError({ failure: normalized }).error;
    if (err.type !== "structured") {
      throw new Error("Expected structured error");
    }
    return {
      code: err.code,
      message: err.message,
      hint: err.hint,
      issues: [...(err.issues ?? [])],
    };
  }
  if (tool.inputSchemaSource === undefined) {
    return null;
  }
  const parsed = v.safeParse(tool.inputSchemaSource, normalized.value);
  if (parsed.success) {
    return null;
  }
  const worded = wordToolValidationError(
    validationErrorResult(parsed.issues),
    schema,
  );
  if (worded.error.type !== "structured") {
    throw new Error("Expected structured error");
  }
  return {
    code: worded.error.code,
    message: worded.error.message,
    hint: worded.error.hint,
    issues: [...(worded.error.issues ?? [])],
  };
};

const assertCleanRefusal = (
  envelope: ToolErrorEnvelope,
  expectedPaths: readonly string[],
  contextLabel: string,
): void => {
  expect(envelope.code, contextLabel).toBe("validation_error");
  expect(envelope.hint, `${contextLabel} hint`).toBeDefined();
  expect(
    (envelope.hint ?? "").trim().length,
    `${contextLabel} non-empty hint`,
  ).toBeGreaterThan(0);

  for (const issue of envelope.issues ?? []) {
    if (issue.path.length > 0) {
      expect(
        envelope.message,
        `${contextLabel} message names refused issue ${issue.path} (got: ${envelope.message})`,
      ).toContain(`\`${issue.path}\``);
      expect(
        envelope.hint ?? "",
        `${contextLabel} hint names refused issue ${issue.path}`,
      ).toContain(issue.path);
    }
  }
  for (const path of expectedPaths) {
    const namesPath =
      envelope.message.includes(`\`${path}\``) ||
      envelope.message.includes(`\`${path}.`);
    expect(
      namesPath,
      `${contextLabel} message names ${path} (got: ${envelope.message})`,
    ).toBe(true);
    expect(envelope.hint ?? "", `${contextLabel} hint names ${path}`).toContain(
      path,
    );
  }

  for (const forbidden of FORBIDDEN_VALIDATOR_WORDING) {
    expect(
      envelope.message,
      `${contextLabel} message must not contain "${forbidden}"`,
    ).not.toContain(forbidden);
    for (const issue of envelope.issues ?? []) {
      expect(
        issue.message,
        `${contextLabel} issue.message must not contain "${forbidden}"`,
      ).not.toContain(forbidden);
    }
  }
};

describe("generated refusals over every served tool and audience", () => {
  const audiences: readonly McpMode[] = MCP_MODES;

  test("every served tool across all audiences refuses missing, wrong-type, out-of-range, and unknown arguments cleanly", () => {
    let checkedTools = 0;

    for (const mode of audiences) {
      const definitions = listStaticMcpToolDefinitions(mode);
      for (const tool of definitions) {
        checkedTools += 1;
        const schema = boundaryInputSchema(tool);
        const properties = isRecord(schema.properties) ? schema.properties : {};
        const required = isUnknownArray(schema.required)
          ? schema.required.filter(
              (key): key is string => typeof key === "string",
            )
          : [];
        const baseValidArgs = Object.fromEntries(
          required.map((key) => [key, syntheticValidValue(properties[key])]),
        );

        // 1. Leave out all required arguments at once.
        if (required.length > 0) {
          const allMissing = refuseToolInput(tool, {});
          expect(allMissing, `${mode}:${tool.name} {}`).not.toBeNull();
          if (allMissing !== null) {
            assertCleanRefusal(allMissing, required, `${mode}:${tool.name} {}`);
          }
        }

        // 2. Leave out each required argument individually.
        for (const key of required) {
          const { [key]: _omitted, ...rest } = baseValidArgs;
          const missingOne = refuseToolInput(tool, rest);
          expect(missingOne, `${mode}:${tool.name} omit ${key}`).not.toBeNull();
          if (missingOne !== null) {
            assertCleanRefusal(
              missingOne,
              [key],
              `${mode}:${tool.name} omit ${key}`,
            );
          }
        }

        // 3. Wrong type on each declared property.
        for (const [key, propSchema] of Object.entries(properties)) {
          const wrongArgs = {
            ...baseValidArgs,
            [key]: wrongTypeValue(propSchema),
          };
          const wrongType = refuseToolInput(tool, wrongArgs);
          if (wrongType !== null) {
            assertCleanRefusal(
              wrongType,
              [key],
              `${mode}:${tool.name} wrong type ${key}`,
            );
          }
        }

        // 4. Out-of-range or empty value on constrained properties.
        for (const [key, propSchema] of Object.entries(properties)) {
          if (!isRecord(propSchema)) {
            continue;
          }
          const candidates: unknown[] = [];
          if (
            propSchema["type"] === "array" &&
            typeof propSchema["minItems"] === "number" &&
            propSchema["minItems"] >= 1
          ) {
            candidates.push([]);
          }
          if (
            propSchema["type"] === "string" &&
            typeof propSchema["maxLength"] === "number"
          ) {
            candidates.push("x".repeat(propSchema["maxLength"] + 5));
          }
          if (
            (propSchema["type"] === "number" ||
              propSchema["type"] === "integer") &&
            typeof propSchema["minimum"] === "number"
          ) {
            candidates.push(propSchema["minimum"] - 10);
          }
          for (const bad of candidates) {
            const outOfRange = refuseToolInput(tool, {
              ...baseValidArgs,
              [key]: bad,
            });
            if (outOfRange !== null) {
              assertCleanRefusal(
                outOfRange,
                [],
                `${mode}:${tool.name} out of range ${key}`,
              );
            }
          }
        }

        // 5. Unknown key.
        const unknownKey = "__stella_unknown_arg__";
        const unknown = refuseToolInput(tool, {
          ...baseValidArgs,
          [unknownKey]: "x",
        });
        expect(unknown, `${mode}:${tool.name} unknown key`).not.toBeNull();
        if (unknown !== null) {
          assertCleanRefusal(
            unknown,
            [unknownKey],
            `${mode}:${tool.name} unknown key`,
          );
        }
      }
    }

    expect(checkedTools).toBeGreaterThan(0);
  });
});

describe("exact refusal envelopes for the four reference examples", () => {
  test("1. resolve_law_citation with {}", async () => {
    const result = await handleMcpToolCall({
      args: asTestRaw({}),
      context: createPublicContext(),
      toolName: "resolve_law_citation",
    });

    expect(readEnvelope(result)).toEqual({
      code: "validation_error",
      message: "Missing: `country`, `source`.",
      hint:
        '`country`: Country of the cited law; alpha-2, alpha-3 or country name. Unrecognized or unsupported countries return country_unavailable. Provide as an ISO 3166-1 code ("CZE" or "CZ") or a name ("Czechia"). Supported: CZE, SVK. ' +
        '`source`: Choose citation for written text or structured for gazette identity (either { type: "citation", citation } or { type: "structured", collection, year, number }).',
      issues: [
        {
          path: "country",
          message: "Missing required argument `country`.",
          reason: "missing",
        },
        {
          path: "source",
          message: "Missing required argument `source`.",
          reason: "missing",
        },
      ],
    });
  });

  test("2. resolve_law_citation with source { type: 'citation' }", async () => {
    const result = await handleMcpToolCall({
      args: asTestRaw({
        country: "CZE",
        source: { type: "citation" },
      }),
      context: createPublicContext(),
      toolName: "resolve_law_citation",
    });

    expect(readEnvelope(result)).toEqual({
      code: "validation_error",
      message: "Missing: `source.citation`.",
      hint: "`source.citation`: Statute citation as written, e.g. zákon č. 89/2012 Sb (non-empty string, max 256 chars).",
      issues: [
        {
          path: "source.citation",
          message: "Missing required argument `source.citation`.",
          reason: "missing",
        },
      ],
    });
  });

  test("3. read_statute_provisions with { items: [] }", async () => {
    const result = await handleMcpToolCall({
      args: asTestRaw({ items: [] }),
      context: createPublicContext(),
      toolName: "read_statute_provisions",
    });

    expect(readEnvelope(result)).toEqual({
      code: "validation_error",
      message: "Out of range: `items`.",
      hint: "`items`: The provisions to read, at most 20 per call. Each entry is validated and answered on its own, so a malformed or unresolvable entry does not sink the rest: it comes back with its own status (array of { eli, anchor }, 1..20 items).",
      issues: [
        {
          path: "items",
          message: "Value out of range for `items`.",
          reason: "out_of_range",
        },
      ],
    });
  });

  test("4. search_case_law with an unknown country", async () => {
    const result = await handleMcpToolCall({
      args: asTestRaw({
        country: "Narnia",
        queries: ["damages"],
      }),
      context: createPublicContext(),
      toolName: "search_case_law",
    });

    expect(readEnvelope(result)).toEqual({
      code: "validation_error",
      message: "Unrecognised: `country`.",
      hint: 'country: Set `country` on search_case_law to an ISO 3166-1 code, or EU, alpha-3 or alpha-2 ("CZE", "CZ", "EU"); the country\'s name in English or in a language the corpus serves ("Czechia", "Česko", "Česká republika") is read as well. Admitted: CZE, EU, HUN, POL, SVK.',
      issues: [
        {
          path: "country",
          message:
            '"Narnia" is not a country code or EU, one of CZE, EU, HUN, POL, SVK.',
          reason: "unrecognized",
        },
      ],
    });
  });
});

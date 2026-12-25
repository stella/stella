import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import {
  AGENT_INPUT_NORMALIZATION_KEY,
  AGENT_INPUT_NORMALIZATION_KIND,
  AGENT_INPUT_REFUSAL_REASON,
  COUNTRY_INPUT_MAX_CHARS,
  normalizeAgentInput,
  wordSchemaRefusal,
} from "@stll/agent-input";
import { assertProperty } from "@stll/property-testing";

import { runRegistryReadTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { runRegistryWriteTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-write-tool";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import {
  MCP_ADVANCED_RESOURCE_SCOPES,
  MCP_ANONYMIZED_SCOPE_BY_DEFAULT_SCOPE,
  MCP_MODES,
  type McpMode,
} from "@/api/mcp/constants";
import type { McpRequestResources } from "@/api/mcp/context";
import { boundaryInputSchema } from "@/api/mcp/opaque-cursor-markers";
import {
  ALL_MCP_TOOL_DEFINITIONS,
  listStaticMcpToolDefinitions,
} from "@/api/mcp/static-tool-definitions";
import { wordToolValidationError } from "@/api/mcp/tool-utils";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const FORBIDDEN_VALIDATOR_WORDING = [
  "Invalid key",
  "Invalid type",
  "Expected",
  "received",
  "undefined",
] as const;

const ALL_SCOPES = [
  ...MCP_ADVANCED_RESOURCE_SCOPES,
  ...Object.values(MCP_ANONYMIZED_SCOPE_BY_DEFAULT_SCOPE),
];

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

const createDispatchContext = (): McpRequestResources =>
  asTestRaw<McpRequestResources>({
    organizationId: toSafeId<"organization">("org_refusal_test"),
    userId: toSafeId<"user">("user_refusal_test"),
    userEmail: "test@example.com",
    memberRole: "owner",
    grantedScopes: ALL_SCOPES,
    accessibleWorkspaceIds: [createSafeId<"workspace">()],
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
      anonymizeTextFields: async ({ fields }: { fields: readonly string[] }) =>
        Result.ok({ fields: [...fields] }),
      loadAnonymizationAllowlistCanonicalsByWorkspace: async ({
        workspaceIds,
      }: {
        workspaceIds: readonly string[];
      }) => new Map(workspaceIds.map((id) => [id, new Set<string>()])),
      loadAnonymizationGazetteerEntriesByWorkspace: async ({
        workspaceIds,
      }: {
        workspaceIds: readonly string[];
      }) => new Map(workspaceIds.map((id) => [id, []])),
    },
  });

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

const schemaTypesOf = (rawType: unknown): readonly unknown[] => {
  if (isUnknownArray(rawType)) {
    return rawType;
  }
  return typeof rawType === "string" ? [rawType] : [];
};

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
    }
  }
  for (const field of expectedPaths) {
    const namesPath =
      envelope.message.includes(`\`${field}\``) ||
      envelope.message.includes(`\`${field}.`);
    expect(
      namesPath,
      `${contextLabel} message names ${field} (got: ${envelope.message})`,
    ).toBe(true);
    expect(
      envelope.hint ?? "",
      `${contextLabel} hint names ${field}`,
    ).toContain(field);
  }

  for (const forbidden of FORBIDDEN_VALIDATOR_WORDING) {
    expect(
      envelope.message,
      `${contextLabel} message must not contain "${forbidden}"`,
    ).not.toContain(forbidden);
    expect(
      envelope.hint ?? "",
      `${contextLabel} hint must not contain "${forbidden}"`,
    ).not.toContain(forbidden);
    for (const issue of envelope.issues ?? []) {
      expect(
        issue.message,
        `${contextLabel} issue.message must not contain "${forbidden}"`,
      ).not.toContain(forbidden);
    }
  }
};

const dispatchRaw = async (
  mode: McpMode,
  toolName: string,
  args: Record<string, unknown>,
) =>
  await handleMcpToolCall({
    args,
    context: createDispatchContext(),
    mode,
    toolName: uncheckedMcpToolName(
      toolName,
      "generated-refusals registry sweep exercises invalid inputs through real dispatch",
    ),
  });

describe("generated refusals through real dispatch over every served tool and audience", () => {
  const audiences: readonly McpMode[] = MCP_MODES;

  test("every served tool across all audiences refuses missing, wrong-type, empty-string, out-of-range, and unknown arguments cleanly", async () => {
    const counts = {
      tools: 0,
      missingAll: 0,
      missingOne: 0,
      wrongType: 0,
      emptyString: 0,
      outOfRange: 0,
      unknownKey: 0,
      dottedUnknownKey: 0,
    };

    for (const mode of audiences) {
      const definitions = listStaticMcpToolDefinitions(mode);
      for (const tool of definitions) {
        counts.tools += 1;
        const schema = boundaryInputSchema(tool);
        const properties = isRecord(schema.properties) ? schema.properties : {};
        const required = isUnknownArray(schema["required"])
          ? schema["required"].filter(
              (key): key is string => typeof key === "string",
            )
          : [];
        const baseValidArgs = Object.fromEntries(
          required.map((key) => [key, syntheticValidValue(properties[key])]),
        );

        // 1. Unknown key (always caught at dispatch before any DB/feature check that depends on input).
        const unknownKey = "__stella_unknown_arg__";
        const unknownRes = await dispatchRaw(mode, tool.name, {
          ...baseValidArgs,
          [unknownKey]: "x",
        });
        const unknownEnv = readEnvelope(unknownRes);
        if (unknownEnv.code === "validation_error") {
          assertCleanRefusal(
            unknownEnv,
            [unknownKey],
            `${mode}:${tool.name} unknown key`,
          );
          counts.unknownKey += 1;
        }

        // 2. Dotted unknown key (must be named whole, never split).
        const dottedKey = "foo.bar";
        const dottedRes = await dispatchRaw(mode, tool.name, {
          ...baseValidArgs,
          [dottedKey]: "x",
        });
        const dottedEnv = readEnvelope(dottedRes);
        if (dottedEnv.code === "validation_error") {
          assertCleanRefusal(
            dottedEnv,
            [dottedKey],
            `${mode}:${tool.name} dotted unknown key`,
          );
          expect(dottedEnv.message).toBe("Unknown parameter: `foo.bar`.");
          counts.dottedUnknownKey += 1;
        }

        // Skip tools whose feature flag is off in this test environment (dispatch refuses with feature_disabled).
        if (unknownEnv.code !== "validation_error") {
          continue;
        }

        // 3. Leave out all required arguments at once.
        if (required.length > 0) {
          const res = await dispatchRaw(mode, tool.name, {});
          const env = readEnvelope(res);
          if (env.code === "validation_error") {
            assertCleanRefusal(env, required, `${mode}:${tool.name} {}`);
            counts.missingAll += 1;
          }
        }

        // 4. Leave out each required argument individually.
        for (const key of required) {
          const { [key]: _omitted, ...rest } = baseValidArgs;
          const res = await dispatchRaw(mode, tool.name, rest);
          const env = readEnvelope(res);
          if (env.code === "validation_error") {
            assertCleanRefusal(env, [key], `${mode}:${tool.name} omit ${key}`);
            counts.missingOne += 1;
          }
        }

        // 5. Wrong type on each required property (guaranteed to fail validation before handler I/O).
        for (const key of required) {
          const propSchema = properties[key];
          const res = await dispatchRaw(mode, tool.name, {
            ...baseValidArgs,
            [key]: wrongTypeValue(propSchema),
          });
          const env = readEnvelope(res);
          if (env.code === "validation_error") {
            assertCleanRefusal(
              env,
              [key],
              `${mode}:${tool.name} wrong type ${key}`,
            );
            counts.wrongType += 1;
          }
        }

        // 6. Empty string on required minLength >= 1 strings & out-of-range on required arrays/strings/numbers.
        for (const key of required) {
          const propSchema = properties[key];
          if (!isRecord(propSchema)) {
            continue;
          }
          if (
            propSchema["type"] === "string" &&
            typeof propSchema["minLength"] === "number" &&
            propSchema["minLength"] >= 1
          ) {
            const res = await dispatchRaw(mode, tool.name, {
              ...baseValidArgs,
              [key]: "",
            });
            const env = readEnvelope(res);
            if (env.code === "validation_error") {
              assertCleanRefusal(
                env,
                [key],
                `${mode}:${tool.name} empty string ${key}`,
              );
              counts.emptyString += 1;
            }
          }
          const badValues: unknown[] = [];
          if (
            propSchema["type"] === "array" &&
            typeof propSchema["minItems"] === "number" &&
            propSchema["minItems"] >= 1
          ) {
            badValues.push([]);
          }
          if (
            propSchema["type"] === "string" &&
            typeof propSchema["maxLength"] === "number"
          ) {
            badValues.push("x".repeat(propSchema["maxLength"] + 5));
          }
          if (
            (propSchema["type"] === "number" ||
              propSchema["type"] === "integer") &&
            typeof propSchema["minimum"] === "number"
          ) {
            badValues.push(propSchema["minimum"] - 10);
          }
          for (const bad of badValues) {
            const res = await dispatchRaw(mode, tool.name, {
              ...baseValidArgs,
              [key]: bad,
            });
            const env = readEnvelope(res);
            if (env.code === "validation_error") {
              assertCleanRefusal(
                env,
                [key],
                `${mode}:${tool.name} out of range ${key}`,
              );
              counts.outOfRange += 1;
            }
          }
        }
      }
    }

    expect(counts.tools).toBeGreaterThan(100);
    expect(counts.unknownKey).toBeGreaterThan(50);
    expect(counts.dottedUnknownKey).toBeGreaterThan(50);
    expect(counts.missingAll).toBeGreaterThan(30);
    expect(counts.missingOne).toBeGreaterThan(50);
    expect(counts.wrongType).toBeGreaterThan(50);
    expect(counts.emptyString).toBeGreaterThan(20);
    expect(counts.outOfRange).toBeGreaterThan(20);
  });

  test("both chat adapters (runRegistryReadTool and runRegistryWriteTool) word validation refusals cleanly", async () => {
    const context = createDispatchContext();
    const refRegistry = createChatRefRegistry();

    const readResult = await runRegistryReadTool({
      toolName: "resolve_law_citation",
      args: {},
      context,
      refRegistry,
    });
    expect(readResult.isErr()).toBe(true);
    if (readResult.isErr()) {
      expect(readResult.error.message).toContain("Missing:");
      expect(readResult.error.message).toContain("`country`");
      for (const forbidden of FORBIDDEN_VALIDATOR_WORDING) {
        expect(readResult.error.message).not.toContain(forbidden);
      }
    }

    const writeResult = await runRegistryWriteTool({
      toolName: "save_matter",
      args: { title: 12_345 },
      context,
      refRegistry,
    });
    expect(writeResult.isErr()).toBe(true);
    if (writeResult.isErr()) {
      expect(writeResult.error.message).toContain("`title`");
      for (const forbidden of FORBIDDEN_VALIDATOR_WORDING) {
        expect(writeResult.error.message).not.toContain(forbidden);
      }
    }
  });

  test("every partialCheck declared on served tools surfaces its declared sentence in message or hint", () => {
    const partialCheckMessages: {
      toolName: string;
      schema: Record<string, unknown>;
      message: string;
      path: string;
    }[] = [];

    const collectPartialChecks = (
      toolName: string,
      jsonSchema: Record<string, unknown>,
      valibotNode: unknown,
    ): void => {
      if (!isRecord(valibotNode)) {
        return;
      }
      if (
        valibotNode["type"] === "partial_check" &&
        typeof valibotNode["message"] === "string"
      ) {
        const rawPath = valibotNode["path"];
        const firstPath =
          isUnknownArray(rawPath) && isUnknownArray(rawPath[0])
            ? rawPath[0].map(String).join(".")
            : "";
        partialCheckMessages.push({
          toolName,
          schema: jsonSchema,
          message: valibotNode["message"],
          path: firstPath,
        });
      }
      if (isUnknownArray(valibotNode["pipe"])) {
        for (const item of valibotNode["pipe"]) {
          collectPartialChecks(toolName, jsonSchema, item);
        }
      }
      if (isRecord(valibotNode["advertisedSchema"])) {
        collectPartialChecks(
          toolName,
          jsonSchema,
          valibotNode["advertisedSchema"],
        );
      }
    };

    for (const tool of ALL_MCP_TOOL_DEFINITIONS) {
      if ("inputSchemaSource" in tool) {
        collectPartialChecks(
          tool.name,
          boundaryInputSchema(tool),
          tool.inputSchemaSource,
        );
      }
    }

    expect(partialCheckMessages.length).toBeGreaterThan(20);

    for (const entry of partialCheckMessages) {
      const worded = wordToolValidationError(
        {
          status: "error",
          error: {
            type: "unworded_validation",
            issues: [
              {
                path: entry.path,
                reason: AGENT_INPUT_REFUSAL_REASON.conflict,
                declaredMessage: entry.message,
              },
            ],
          },
        },
        entry.schema,
      );
      if (worded.error.type !== "structured") {
        throw new Error("Expected structured error");
      }
      const inMessageOrHint =
        worded.error.message.includes(entry.message) ||
        (worded.error.hint ?? "").includes(entry.message);
      expect(
        inMessageOrHint,
        `${entry.toolName} partialCheck sentence must stand in message or hint`,
      ).toBe(true);
      expect(worded.error.issues?.[0]?.message).toContain(entry.message);
    }
  });

  test("discriminated union unknown key narrows accepted properties to the active branch", async () => {
    const result = await dispatchRaw("default", "resolve_law_citation", {
      country: "CZE",
      source: {
        type: "citation",
        citation: "zákon č. 89/2012 Sb.",
        bogus: 1,
      },
    });
    const env = readEnvelope(result);
    expect(env.code).toBe("validation_error");
    expect(env.message).toBe("Unknown parameter: `source.bogus`.");
    expect(env.hint).toContain("`type`");
    expect(env.hint).toContain("`citation`");
    expect(env.hint).not.toContain("`collection`");
    expect(env.hint).not.toContain("`year`");
    expect(env.hint).not.toContain("`number`");
  });

  test("no MCP or chat tool refusal reads raw Valibot issue.message outside extractValibotIssues", () => {
    const dirs = [
      path.resolve(import.meta.dir),
      path.resolve(import.meta.dir, "../handlers/chat/tools"),
    ];
    const violations: string[] = [];
    for (const dir of dirs) {
      for (const file of readdirSync(dir)) {
        if (
          !file.endsWith(".ts") ||
          file.endsWith(".test.ts") ||
          file === "tool-utils.ts" ||
          file === "surface-vocabulary.ts"
        ) {
          continue;
        }
        const full = path.join(dir, file);
        const content = readFileSync(full, "utf-8");
        if (
          /parsed\.issues\s*\.\s*(?:map|slice|at)\([^)]*\.message\b/u.test(
            content,
          ) ||
          /v\.BaseIssue[\s\S]{0,300}\bissue\.message\b/u.test(content)
        ) {
          violations.push(full.slice(process.cwd().length + 1));
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("property test: hinted values pass normalizeAgentInput and real Valibot validators", () => {
  test("enum, admitted country, and numeric bound hints are accepted by Valibot", () => {
    assertProperty(
      "mcp.generated-refusals.valibot-acceptance",
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9_-]{0,10}$/u), {
          minLength: 1,
          maxLength: 5,
        }),
        fc.uniqueArray(fc.constantFrom("CZE", "SVK", "POL", "HUN", "EU"), {
          minLength: 1,
          maxLength: 5,
        }),
        fc
          .tuple(
            fc.integer({ min: 1, max: 50 }),
            fc.integer({ min: 0, max: 50 }),
          )
          .map(([min, span]) => ({ min, max: min + span })),
        (enums, countries, bounds) => {
          const jsonSchema = {
            type: "object",
            properties: {
              kind: { type: "string", enum: enums, description: "Kind" },
              country: {
                type: "string",
                maxLength: COUNTRY_INPUT_MAX_CHARS,
                description: "Country",
                [AGENT_INPUT_NORMALIZATION_KEY]: {
                  kind: AGENT_INPUT_NORMALIZATION_KIND.country,
                  country: { spelling: "alpha-3", admitted: countries },
                },
              },
              limit: {
                type: "integer",
                minimum: bounds.min,
                maximum: bounds.max,
                description: "Limit",
              },
            },
            required: ["kind", "country", "limit"],
          };
          const validator = v.strictObject({
            kind: v.picklist(enums),
            country: v.pipe(
              v.string(),
              v.maxLength(COUNTRY_INPUT_MAX_CHARS),
              v.picklist(countries),
            ),
            limit: v.pipe(
              v.number(),
              v.integer(),
              v.minValue(bounds.min),
              v.maxValue(bounds.max),
            ),
          });
          const refusal = wordSchemaRefusal(jsonSchema, [
            { path: "kind", reason: AGENT_INPUT_REFUSAL_REASON.missing },
            { path: "country", reason: AGENT_INPUT_REFUSAL_REASON.missing },
            { path: "limit", reason: AGENT_INPUT_REFUSAL_REASON.missing },
          ]);

          const supportedMatch = /Supported:\s*([A-Z, ]+)\./u.exec(
            refusal.hint,
          );
          const country = (supportedMatch?.[1] ?? "").split(",")[0]?.trim();
          const rangeMatch = /(\d+)\.\.(\d+)/u.exec(refusal.hint);
          const limit = Number(rangeMatch?.[1]);
          const enumSection = /`kind`:[\s\S]*?(?=`country`:)/u.exec(
            refusal.hint,
          )?.[0];
          const kind = /"([^"]+)"/u.exec(enumSection ?? "")?.[1];

          const normalized = normalizeAgentInput({
            schema: jsonSchema,
            value: { kind, country, limit },
          });
          expect(normalized.ok).toBe(true);
          if (normalized.ok) {
            expect(v.safeParse(validator, normalized.value).success).toBe(true);
          }
        },
      ),
    );
  });
});

describe("exact refusal envelopes for the four reference examples", () => {
  test("1. resolve_law_citation with {}", async () => {
    const result = await dispatchRaw("default", "resolve_law_citation", {});

    expect(readEnvelope(result)).toEqual({
      code: "validation_error",
      message: "Missing: `country`, `source`.",
      hint:
        '`country`: Country of the cited law; alpha-2, alpha-3 or country name. Unrecognized or unsupported countries return country_unavailable. Provide as an ISO 3166-1 code ("CZE" or "CZ") or a name ("Czechia"). Supported: CZE, SVK. ' +
        '`source`: Choose citation for written text or structured for gazette identity. Type: either { type: "citation", citation } or { type: "structured", collection, year, number }.',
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
    const result = await dispatchRaw("default", "resolve_law_citation", {
      country: "CZE",
      source: { type: "citation" },
    });

    expect(readEnvelope(result)).toEqual({
      code: "validation_error",
      message: "Missing: `source.citation`.",
      hint: "`source.citation`: Statute citation as written, e.g. zákon č. 89/2012 Sb. Type: non-empty string, max 256 chars.",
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
    const result = await dispatchRaw("default", "read_statute_provisions", {
      items: [],
    });

    expect(readEnvelope(result)).toEqual({
      code: "validation_error",
      message: "Out of range: `items`.",
      hint: "`items`: The provisions to read, at most 20 per call. Each entry is validated and answered on its own, so a malformed or unresolvable entry does not sink the rest: it comes back with its own status. Type: array of { eli, anchor }, 1..20 items.",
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
    const result = await dispatchRaw("default", "search_case_law", {
      country: "Narnia",
      queries: ["damages"],
    });

    expect(readEnvelope(result)).toEqual({
      code: "validation_error",
      message: "Unrecognised: `country`.",
      hint: 'country: Set `country` on search_case_law to an ISO 3166-1 code, or EU, alpha-3 or alpha-2 ("CZE", "CZ", "EU"); the country\'s name in English or in a language the corpus serves ("Czechia") is read as well. Admitted: CZE, EU, HUN, POL, SVK.',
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

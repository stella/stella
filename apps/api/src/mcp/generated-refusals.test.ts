import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";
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
import {
  valibotDefaultMessage,
  wordToolValidationError,
} from "@/api/mcp/tool-utils";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const FORBIDDEN_VALIDATOR_WORDING = [
  "Invalid key:",
  "Invalid type:",
  "Invalid length:",
  "Invalid input:",
  "but received",
  "Received ",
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

const createDispatchContext = (): McpRequestResources => {
  const workspaceId = createSafeId<"workspace">();
  return asTestRaw<McpRequestResources>({
    organizationId: toSafeId<"organization">("org_refusal_test"),
    userId: toSafeId<"user">("user_refusal_test"),
    userEmail: "test@example.com",
    memberRole: "owner",
    grantedScopes: ALL_SCOPES,
    accessibleWorkspaceIds: [workspaceId],
    accessibleWorkspaceIdSet: new Set([workspaceId]),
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
};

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
    // Explicit per-tool exemptions for non-validation dispatch gates in this
    // test environment. Every other (mode, tool, kind) MUST return
    // `validation_error` and pass `assertCleanRefusal`; no silent skips.
    const EXEMPT_TOOL_GATES: Readonly<
      Record<string, { code: string; reason: string }>
    > = {
      search_memory: {
        code: "unknown_tool",
        reason: "FEATURE_MEMORY disabled in default test env",
      },
      list_time_entries: {
        code: "unknown_tool",
        reason: "FEATURE_TIME_BILLING disabled in default test env",
      },
      save_time_entry: {
        code: "unknown_tool",
        reason: "FEATURE_TIME_BILLING disabled in default test env",
      },
      delete_time_entry: {
        code: "unknown_tool",
        reason: "FEATURE_TIME_BILLING disabled in default test env",
      },
      resolve_rate: {
        code: "unknown_tool",
        reason: "FEATURE_TIME_BILLING disabled in default test env",
      },
      list_invoices: {
        code: "unknown_tool",
        reason: "FEATURE_TIME_BILLING disabled in default test env",
      },
      create_organization: {
        code: "not_found",
        reason: "organizations.create capability unavailable in test env",
      },
      prepare_file_comparison_from_links: {
        code: "permission_denied",
        reason: "third-party egress gate runs before handler validation",
      },
      lookup_business_registry: {
        code: "permission_denied",
        reason: "third-party egress gate runs before handler validation",
      },
      check_counterparty: {
        code: "permission_denied",
        reason: "third-party egress gate runs before handler validation",
      },
      lookup_court_proceeding: {
        code: "permission_denied",
        reason: "third-party egress gate runs before handler validation",
      },
      delete_document: {
        code: "confirmation_required",
        reason: "confirm:true gate runs before handler validation",
      },
      delete_matter: {
        code: "confirmation_required",
        reason: "confirm:true gate runs before handler validation",
      },
      delete_contact: {
        code: "confirmation_required",
        reason: "confirm:true gate runs before handler validation",
      },
      delete_task: {
        code: "confirmation_required",
        reason: "confirm:true gate runs before handler validation",
      },
      delete_clause: {
        code: "confirmation_required",
        reason: "confirm:true gate runs before handler validation",
      },
      delete_reader_annotation: {
        code: "confirmation_required",
        reason: "confirm:true gate runs before handler validation",
      },
      remove_matter_member: {
        code: "confirmation_required",
        reason: "confirm:true gate runs before handler validation",
      },
      submit_feedback: {
        code: "confirmation_required",
        reason: "confirm:true gate runs before handler validation",
      },
    };
    const FEATURE_DISABLED_CODES = new Set(["feature_disabled", "not_found"]);

    const unexpectedNonValidation: string[] = [];
    const assertRefusalOrExempt = ({
      caseKey,
      envelope,
      expectedPaths,
      toolName,
    }: {
      caseKey: string;
      envelope: ToolErrorEnvelope;
      expectedPaths: readonly string[];
      toolName: string;
    }): boolean => {
      if (envelope.code === "validation_error") {
        assertCleanRefusal(envelope, expectedPaths, caseKey);
        return true;
      }
      const gate = EXEMPT_TOOL_GATES[toolName];
      if (gate !== undefined && gate.code === envelope.code) {
        return false;
      }
      unexpectedNonValidation.push(
        `${caseKey} => ${envelope.code}: ${envelope.message}`,
      );
      return false;
    };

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

        // Tools behind a disabled feature flag refuse with feature_disabled / not_found at gate.
        if (FEATURE_DISABLED_CODES.has(unknownEnv.code)) {
          continue;
        }

        if (
          assertRefusalOrExempt({
            caseKey: `${mode}:${tool.name}:unknownKey`,
            envelope: unknownEnv,
            expectedPaths: [unknownKey],
            toolName: tool.name,
          })
        ) {
          counts.unknownKey += 1;
        }

        // 2. Dotted unknown key (must be named whole, never split).
        const dottedKey = "foo.bar";
        const dottedRes = await dispatchRaw(mode, tool.name, {
          ...baseValidArgs,
          [dottedKey]: "x",
        });
        const dottedEnv = readEnvelope(dottedRes);
        if (
          assertRefusalOrExempt({
            caseKey: `${mode}:${tool.name}:dottedUnknownKey`,
            envelope: dottedEnv,
            expectedPaths: [dottedKey],
            toolName: tool.name,
          })
        ) {
          expect(dottedEnv.message).toBe("Unknown parameter: `foo.bar`.");
          counts.dottedUnknownKey += 1;
        }

        // 3. Leave out all required arguments at once.
        if (required.length > 0) {
          const res = await dispatchRaw(mode, tool.name, {});
          const env = readEnvelope(res);
          if (
            assertRefusalOrExempt({
              caseKey: `${mode}:${tool.name}:missingAll`,
              envelope: env,
              expectedPaths: required,
              toolName: tool.name,
            })
          ) {
            counts.missingAll += 1;
          }
        }

        // 4. Leave out each required argument individually.
        for (const key of required) {
          const { [key]: _omitted, ...rest } = baseValidArgs;
          const res = await dispatchRaw(mode, tool.name, rest);
          const env = readEnvelope(res);
          if (
            assertRefusalOrExempt({
              caseKey: `${mode}:${tool.name}:missing:${key}`,
              envelope: env,
              expectedPaths: [key],
              toolName: tool.name,
            })
          ) {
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
          if (
            assertRefusalOrExempt({
              caseKey: `${mode}:${tool.name}:wrongType:${key}`,
              envelope: env,
              expectedPaths: [key],
              toolName: tool.name,
            })
          ) {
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
            if (
              assertRefusalOrExempt({
                caseKey: `${mode}:${tool.name}:emptyString:${key}`,
                envelope: env,
                expectedPaths: [key],
                toolName: tool.name,
              })
            ) {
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
            if (
              assertRefusalOrExempt({
                caseKey: `${mode}:${tool.name}:outOfRange:${key}`,
                envelope: env,
                expectedPaths: [key],
                toolName: tool.name,
              })
            ) {
              counts.outOfRange += 1;
            }
          }
        }
      }
    }

    expect(unexpectedNonValidation).toEqual([]);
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

  test("every partialCheck declared on served tools (including nested schemas) surfaces its declared sentence in message or hint", () => {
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
      prefix: string,
      seen: Set<unknown>,
    ): void => {
      if (!isRecord(valibotNode) || seen.has(valibotNode)) {
        return;
      }
      seen.add(valibotNode);
      if (
        valibotNode["type"] === "partial_check" &&
        typeof valibotNode["message"] === "string"
      ) {
        const rawPath = valibotNode["path"];
        const localPath =
          isUnknownArray(rawPath) && isUnknownArray(rawPath[0])
            ? rawPath[0].map(String).join(".")
            : "";
        let fullPath = localPath;
        if (prefix.length > 0) {
          fullPath = localPath.length === 0 ? prefix : `${prefix}.${localPath}`;
        }
        partialCheckMessages.push({
          toolName,
          schema: jsonSchema,
          message: valibotNode["message"],
          path: fullPath,
        });
      }
      if (isUnknownArray(valibotNode["pipe"])) {
        for (const item of valibotNode["pipe"]) {
          collectPartialChecks(toolName, jsonSchema, item, prefix, seen);
        }
      }
      if (isRecord(valibotNode["advertisedSchema"])) {
        collectPartialChecks(
          toolName,
          jsonSchema,
          valibotNode["advertisedSchema"],
          prefix,
          seen,
        );
      }
      if (isRecord(valibotNode["wrapped"])) {
        collectPartialChecks(
          toolName,
          jsonSchema,
          valibotNode["wrapped"],
          prefix,
          seen,
        );
      }
      if (isRecord(valibotNode["entries"])) {
        for (const [key, entry] of Object.entries(valibotNode["entries"])) {
          const nextPrefix = prefix.length === 0 ? key : `${prefix}.${key}`;
          collectPartialChecks(toolName, jsonSchema, entry, nextPrefix, seen);
        }
      }
      if (isUnknownArray(valibotNode["options"])) {
        for (const option of valibotNode["options"]) {
          collectPartialChecks(toolName, jsonSchema, option, prefix, seen);
        }
      }
      if (isRecord(valibotNode["item"])) {
        collectPartialChecks(
          toolName,
          jsonSchema,
          valibotNode["item"],
          prefix,
          seen,
        );
      }
    };

    for (const tool of ALL_MCP_TOOL_DEFINITIONS) {
      if ("inputSchemaSource" in tool) {
        collectPartialChecks(
          tool.name,
          boundaryInputSchema(tool),
          tool.inputSchemaSource,
          "",
          new Set(),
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

  test("valibotDefaultMessage matches the exact default wording of every action used in served schemas", () => {
    const discoveredActionTypes = new Set<string>();
    const collectActions = (node: unknown, seen: Set<unknown>): void => {
      if (!isRecord(node) || seen.has(node)) {
        return;
      }
      seen.add(node);
      if (
        (node["kind"] === "validation" || node["kind"] === "transformation") &&
        typeof node["type"] === "string"
      ) {
        discoveredActionTypes.add(node["type"]);
      }
      if (isUnknownArray(node["pipe"])) {
        for (const item of node["pipe"]) {
          collectActions(item, seen);
        }
      }
      for (const field of ["advertisedSchema", "wrapped", "item", "value"]) {
        if (isRecord(node[field])) {
          collectActions(node[field], seen);
        }
      }
      if (isRecord(node["entries"])) {
        for (const entry of Object.values(node["entries"])) {
          collectActions(entry, seen);
        }
      }
      if (isUnknownArray(node["options"])) {
        for (const option of node["options"]) {
          collectActions(option, seen);
        }
      }
    };
    for (const tool of ALL_MCP_TOOL_DEFINITIONS) {
      if ("inputSchemaSource" in tool) {
        collectActions(tool.inputSchemaSource, new Set());
      }
    }

    const probeMinLen = 3;
    const probeMaxLen = 2;
    const probeBound = 5;
    // Real default Valibot issues for every schema & validation action used across served schemas.
    const defaultTriggers: Readonly<
      Record<string, () => v.SafeParseResult<v.GenericSchema>>
    > = {
      string: () => v.safeParse(v.string(), 1),
      number: () => v.safeParse(v.number(), "x"),
      boolean: () => v.safeParse(v.boolean(), "x"),
      array: () => v.safeParse(v.array(v.string()), "x"),
      object: () => v.safeParse(v.object({ a: v.string() }), "x"),
      object_missing_key: () => v.safeParse(v.object({ a: v.string() }), {}),
      strict_object_extra_key: () =>
        v.safeParse(v.strictObject({ a: v.string() }), { a: "x", extra: 1 }),
      picklist: () => v.safeParse(v.picklist(["a", "b"]), "c"),
      literal: () => v.safeParse(v.literal("a"), "b"),
      union: () => v.safeParse(v.union([v.string(), v.number()]), true),
      variant: () =>
        v.safeParse(v.variant("type", [v.object({ type: v.literal("a") })]), {
          type: "b",
        }),
      record: () => v.safeParse(v.record(v.string(), v.string()), 1),
      check: () =>
        v.safeParse(
          v.pipe(
            v.string(),
            v.check(() => false),
          ),
          "x",
        ),
      partial_check: () =>
        v.safeParse(
          v.pipe(
            v.object({ a: v.string() }),
            v.partialCheck([["a"]], () => false),
          ),
          { a: "x" },
        ),
      regex: () => v.safeParse(v.pipe(v.string(), v.regex(/^\d+$/u)), "abc"),
      non_empty: () => v.safeParse(v.pipe(v.string(), v.nonEmpty()), ""),
      min_length: () =>
        v.safeParse(v.pipe(v.string(), v.minLength(probeMinLen)), "a"),
      max_length: () =>
        v.safeParse(v.pipe(v.string(), v.maxLength(probeMaxLen)), "abc"),
      length: () =>
        v.safeParse(v.pipe(v.string(), v.length(probeMaxLen)), "abc"),
      min_value: () =>
        v.safeParse(v.pipe(v.number(), v.minValue(probeBound)), 1),
      max_value: () =>
        v.safeParse(v.pipe(v.number(), v.maxValue(probeBound)), 10),
      integer: () => v.safeParse(v.pipe(v.number(), v.integer()), 1.5),
      safe_integer: () =>
        v.safeParse(
          v.pipe(v.number(), v.safeInteger()),
          Number.MAX_SAFE_INTEGER + 1,
        ),
      finite: () =>
        v.safeParse(v.pipe(v.number(), v.finite()), Number.POSITIVE_INFINITY),
      uuid: () => v.safeParse(v.pipe(v.string(), v.uuid()), "not-a-uuid"),
      url: () => v.safeParse(v.pipe(v.string(), v.url()), "not-a-url"),
      email: () => v.safeParse(v.pipe(v.string(), v.email()), "not-an-email"),
      iso_date: () => v.safeParse(v.pipe(v.string(), v.isoDate()), "bad"),
      iso_date_time: () =>
        v.safeParse(v.pipe(v.string(), v.isoDateTime()), "bad"),
      iso_timestamp: () =>
        v.safeParse(v.pipe(v.string(), v.isoTimestamp()), "bad"),
      starts_with: () =>
        v.safeParse(v.pipe(v.string(), v.startsWith("a")), "b"),
      ends_with: () => v.safeParse(v.pipe(v.string(), v.endsWith("a")), "b"),
      trimmed: () => v.safeParse(v.pipe(v.string(), v.trimmed()), " a "),
      min_bytes: () => v.safeParse(v.pipe(v.string(), v.minBytes(5)), "a"),
      max_bytes: () => v.safeParse(v.pipe(v.string(), v.maxBytes(1)), "abc"),
      max_entries: () =>
        v.safeParse(v.pipe(v.record(v.string(), v.string()), v.maxEntries(1)), {
          a: "1",
          b: "2",
        }),
      min_entries: () =>
        v.safeParse(v.pipe(v.record(v.string(), v.string()), v.minEntries(2)), {
          a: "1",
        }),
    };

    // Every validation action actually used on served schemas must be covered above.
    const nonFailingTransforms = new Set([
      "transform",
      "trim",
      "to_lower_case",
      "to_upper_case",
      "normalize",
      "raw_transform",
      "strip_directional_controls",
    ]);
    for (const actionType of discoveredActionTypes) {
      if (nonFailingTransforms.has(actionType)) {
        continue;
      }
      expect(
        defaultTriggers[actionType],
        `Served schema action "${actionType}" must have a default-message test case`,
      ).toBeDefined();
    }

    for (const [name, run] of Object.entries(defaultTriggers)) {
      const parsed = run();
      expect(parsed.success, `${name} should fail`).toBe(false);
      if (!parsed.success) {
        const issue = parsed.issues[0];
        expect(valibotDefaultMessage(issue), `${name} default wording`).toBe(
          issue.message,
        );
      }
    }

    // Custom messages must differ from valibotDefaultMessage.
    const customCheck = v.safeParse(
      v.pipe(
        v.string(),
        v.check(
          () => false,
          "Expected a valid birth date from 1900 through today",
        ),
      ),
      "x",
    );
    expect(customCheck.success).toBe(false);
    if (!customCheck.success) {
      expect(valibotDefaultMessage(customCheck.issues[0])).not.toBe(
        customCheck.issues[0].message,
      );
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

  test("no MCP or chat tool refusal reads raw Valibot issue.message or v.summarize outside extractValibotIssues (recursive AST scan)", () => {
    const walkTsFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...walkTsFiles(full));
        } else if (
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts") &&
          entry.name !== "tool-utils.ts" &&
          entry.name !== "surface-vocabulary.ts"
        ) {
          out.push(full);
        }
      }
      return out;
    };

    const isValibotSafeParse = (node: unknown): boolean => {
      if (!isRecord(node) || node["type"] !== "CallExpression") {
        return false;
      }
      const callee = node["callee"];
      if (!isRecord(callee)) {
        return false;
      }
      if (callee["type"] === "Identifier") {
        return (
          callee["name"] === "safeParse" || callee["name"] === "safeParseAsync"
        );
      }
      return (
        callee["type"] === "MemberExpression" &&
        isRecord(callee["property"]) &&
        (callee["property"]["name"] === "safeParse" ||
          callee["property"]["name"] === "safeParseAsync")
      );
    };

    const isValibotSummarize = (node: unknown): boolean => {
      if (!isRecord(node) || node["type"] !== "CallExpression") {
        return false;
      }
      const callee = node["callee"];
      if (!isRecord(callee)) {
        return false;
      }
      if (callee["type"] === "Identifier") {
        return callee["name"] === "summarize";
      }
      return (
        callee["type"] === "MemberExpression" &&
        isRecord(callee["property"]) &&
        callee["property"]["name"] === "summarize"
      );
    };

    const readsMessageOnIdentifier = (
      node: unknown,
      identName: string,
    ): boolean => {
      if (!isRecord(node)) {
        return false;
      }
      if (
        node["type"] === "MemberExpression" &&
        isRecord(node["object"]) &&
        node["object"]["type"] === "Identifier" &&
        node["object"]["name"] === identName &&
        isRecord(node["property"]) &&
        node["property"]["name"] === "message"
      ) {
        return true;
      }
      for (const value of Object.values(node)) {
        if (isUnknownArray(value)) {
          if (value.some((item) => readsMessageOnIdentifier(item, identName))) {
            return true;
          }
        } else if (readsMessageOnIdentifier(value, identName)) {
          return true;
        }
      }
      return false;
    };

    const destructuresMessage = (param: unknown): boolean => {
      if (!isRecord(param) || param["type"] !== "ObjectPattern") {
        return false;
      }
      const props = param["properties"];
      return (
        isUnknownArray(props) &&
        props.some(
          (prop) =>
            isRecord(prop) &&
            isRecord(prop["key"]) &&
            prop["key"]["name"] === "message",
        )
      );
    };

    const isBaseIssueAnnotation = (param: unknown): boolean => {
      if (!isRecord(param) || !isRecord(param["typeAnnotation"])) {
        return false;
      }
      return JSON.stringify(param["typeAnnotation"]).includes('"BaseIssue"');
    };

    const dirs = [
      path.resolve(import.meta.dir),
      path.resolve(import.meta.dir, "../handlers/chat/tools"),
    ];
    const violations: string[] = [];

    for (const dir of dirs) {
      for (const full of walkTsFiles(dir)) {
        const content = readFileSync(full, "utf-8");
        const parsed = parseSync(full, content);
        const safeParseVars = new Set<string>();
        const rel = full.slice(process.cwd().length + 1);

        const paramReadsMessage = (param: unknown, body: unknown): boolean =>
          destructuresMessage(param) ||
          (isRecord(param) &&
            param["type"] === "Identifier" &&
            typeof param["name"] === "string" &&
            readsMessageOnIdentifier(body, param["name"]));

        const touchesIssuesOf = (
          node: unknown,
          vars: ReadonlySet<string>,
        ): string | undefined => {
          const serialized = JSON.stringify(node);
          if (!serialized.includes('"issues"')) {
            return undefined;
          }
          return [...vars].find((varName) =>
            serialized.includes(`"${varName}"`),
          );
        };

        const checkNode = (node: Record<string, unknown>): void => {
          if (
            node["type"] === "VariableDeclarator" &&
            isRecord(node["id"]) &&
            node["id"]["type"] === "Identifier" &&
            typeof node["id"]["name"] === "string"
          ) {
            const init = node["init"];
            const unwrapped =
              isRecord(init) && init["type"] === "AwaitExpression"
                ? init["argument"]
                : init;
            if (isValibotSafeParse(unwrapped)) {
              safeParseVars.add(node["id"]["name"]);
            }
          }
          if (isValibotSummarize(node)) {
            violations.push(`${rel}: v.summarize(...)`);
          }
          if (
            (node["type"] === "ArrowFunctionExpression" ||
              node["type"] === "FunctionExpression" ||
              node["type"] === "FunctionDeclaration") &&
            isUnknownArray(node["params"])
          ) {
            for (const param of node["params"]) {
              if (
                isBaseIssueAnnotation(param) &&
                paramReadsMessage(param, node["body"])
              ) {
                violations.push(`${rel}: BaseIssue.message`);
              }
            }
          }
          if (
            node["type"] === "MemberExpression" &&
            isRecord(node["property"]) &&
            node["property"]["name"] === "message"
          ) {
            const varName = touchesIssuesOf(node["object"], safeParseVars);
            if (varName !== undefined) {
              violations.push(`${rel}: ${varName}.issues[].message`);
            }
          }
          if (
            node["type"] === "CallExpression" &&
            isRecord(node["callee"]) &&
            node["callee"]["type"] === "MemberExpression" &&
            isUnknownArray(node["arguments"]) &&
            touchesIssuesOf(node["callee"]["object"], safeParseVars) !==
              undefined
          ) {
            const fn = node["arguments"][0];
            if (
              isRecord(fn) &&
              (fn["type"] === "ArrowFunctionExpression" ||
                fn["type"] === "FunctionExpression") &&
              isUnknownArray(fn["params"]) &&
              paramReadsMessage(fn["params"][0], fn["body"])
            ) {
              violations.push(`${rel}: safeParse.issues callback .message`);
            }
          }
          if (
            node["type"] === "ForOfStatement" &&
            isRecord(node["left"]) &&
            touchesIssuesOf(node["right"], safeParseVars) !== undefined
          ) {
            const decl =
              node["left"]["type"] === "VariableDeclaration" &&
              isUnknownArray(node["left"]["declarations"])
                ? node["left"]["declarations"][0]
                : node["left"];
            if (
              paramReadsMessage(
                isRecord(decl) ? decl["id"] : undefined,
                node["body"],
              )
            ) {
              violations.push(`${rel}: for-of safeParse.issues .message`);
            }
          }
        };

        const visit = (node: unknown): void => {
          if (!isRecord(node)) {
            return;
          }
          checkNode(node);
          for (const value of Object.values(node)) {
            if (isUnknownArray(value)) {
              for (const item of value) {
                visit(item);
              }
            } else {
              visit(value);
            }
          }
        };

        visit(parsed.program);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("property test: hinted values pass normalizeAgentInput and real Valibot validators", () => {
  test("every listed enum value, every admitted country, and both numeric bounds are accepted by Valibot", () => {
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
          const listedCountries = (supportedMatch?.[1] ?? "")
            .split(",")
            .map((code) => code.trim())
            .filter((code) => code.length > 0);
          expect(listedCountries.length).toBe(countries.length);

          const rangeMatch = /(\d+)\.\.(\d+)/u.exec(refusal.hint);
          const listedLimits = [
            Number(rangeMatch?.[1]),
            Number(rangeMatch?.[2]),
          ];

          const enumSection = /`kind`:[\s\S]*?(?=`country`:)/u.exec(
            refusal.hint,
          )?.[0];
          const listedKinds = [
            ...(enumSection ?? "").matchAll(/"([^"]+)"/gu),
          ].map((match) => match[1]);
          expect(listedKinds.length).toBe(enums.length);

          for (const kind of listedKinds) {
            for (const country of listedCountries) {
              for (const limit of listedLimits) {
                const normalized = normalizeAgentInput({
                  schema: jsonSchema,
                  value: { kind, country, limit },
                });
                expect(normalized.ok).toBe(true);
                if (normalized.ok) {
                  expect(v.safeParse(validator, normalized.value).success).toBe(
                    true,
                  );
                }
              }
            }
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
      hint: 'country: Set `country` on search_case_law to an ISO 3166-1 code, or EU, alpha-3 or alpha-2 ("CZE", "CZ", "EU"); the country\'s name in English or in a language the corpus serves ("Czechia", "Česko") is read as well. Admitted: CZE, EU, HUN, POL, SVK.',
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

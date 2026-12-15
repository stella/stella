import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  AGENT_INPUT_NORMALIZATION_KEY,
  isAbsentPlaceholder,
} from "@stll/agent-input";

import { isRecord } from "@/api/lib/type-guards";
import { normalizeObjectInputAtBoundary } from "@/api/mcp/input-normalization";
import { ALL_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";

/** One optional closed property of a read tool, wherever it sits. */
type OptionalEnum = {
  tool: string;
  path: readonly string[];
  allowed: readonly string[];
  declaresDefault: boolean;
  description: string;
};

const stringEnumOf = (schema: unknown): readonly string[] | undefined => {
  if (!isRecord(schema)) {
    return undefined;
  }
  const values = schema["enum"];
  if (
    Array.isArray(values) &&
    values.every((value): value is string => typeof value === "string")
  ) {
    return values;
  }
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        const found = stringEnumOf(branch);
        if (found !== undefined) {
          return found;
        }
      }
    }
  }
  return undefined;
};

const optionalEnumsOf = (
  tool: string,
  schema: unknown,
  path: readonly string[] = [],
): OptionalEnum[] => {
  if (!isRecord(schema) || !isRecord(schema["properties"])) {
    return [];
  }
  const required = Array.isArray(schema["required"]) ? schema["required"] : [];
  return Object.entries(schema["properties"]).flatMap(([key, property]) => {
    const allowed = stringEnumOf(property);
    const own =
      allowed === undefined || required.includes(key) || !isRecord(property)
        ? []
        : [
            {
              tool,
              path: [...path, key],
              allowed,
              declaresDefault:
                Object.hasOwn(property, "default") ||
                (isRecord(property[AGENT_INPUT_NORMALIZATION_KEY]) &&
                  property[AGENT_INPUT_NORMALIZATION_KEY]["absence"] ===
                    "derived"),
              description:
                typeof property["description"] === "string"
                  ? property["description"]
                  : "",
            },
          ];
    return [...own, ...optionalEnumsOf(tool, property, [...path, key])];
  });
};

const READ_TOOL_ENUMS = ALL_MCP_TOOL_DEFINITIONS.filter(
  (definition) => definition.access === "read",
).flatMap((definition) =>
  optionalEnumsOf(definition.name, definition.inputSchema),
);

const toolSchema = (tool: string) =>
  ALL_MCP_TOOL_DEFINITIONS.find((definition) => definition.name === tool)
    ?.inputSchema;

/** `{ a: { b: leaf } }` for the path `a.b`. */
const nested = (
  [head, ...rest]: readonly string[],
  leaf: unknown,
): Record<string, unknown> =>
  head === undefined
    ? panic("An optional property has a path")
    : { [head]: rest.length === 0 ? leaf : nested(rest, leaf) };

const readPlaceholder = (property: OptionalEnum, placeholder: string) =>
  normalizeObjectInputAtBoundary({
    access: "read",
    schema: toolSchema(property.tool),
    value: nested(property.path, placeholder),
  });

const PLACEHOLDERS = ["any", "all", "none", "-", ""] as const;

describe("a placeholder in a read tool's optional closed property", () => {
  test("the inventory finds the properties the rule is about", () => {
    const names = READ_TOOL_ENUMS.map(
      ({ tool, path }) => `${tool}.${path.join(".")}`,
    );
    for (const expected of [
      "list_matters.status",
      "list_matters.detail",
      "list_tasks.assignee",
      "read_case_law_decision.section",
      "search_guidance.kind",
    ]) {
      expect(names).toContain(expected);
    }
  });

  test("reads as left out only where leaving it out means no filter", () => {
    for (const property of READ_TOOL_ENUMS) {
      const narrows =
        property.declaresDefault ||
        property.allowed.some((value) => isAbsentPlaceholder(value));
      for (const placeholder of PLACEHOLDERS) {
        if (property.allowed.includes(placeholder)) {
          continue;
        }
        const read = readPlaceholder(property, placeholder);
        const where = `${property.tool}.${property.path.join(".")} = ${JSON.stringify(placeholder)}`;
        if (narrows) {
          expect({ where, read }).toMatchObject({
            where,
            read: {
              ok: false,
              issues: [{ path: property.path.join("."), reason: "ambiguous" }],
            },
          });
        } else {
          expect({ where, ok: read.ok }).toEqual({ where, ok: true });
        }
      }
    }
  });

  test("a default a description states is one the schema declares, or a placeholder value stands for", () => {
    const undeclared = READ_TOOL_ENUMS.filter(
      (property) =>
        /\bdefault/iu.test(property.description) &&
        !property.declaresDefault &&
        !property.allowed.some((value) => isAbsentPlaceholder(value)),
    ).map(({ tool, path }) => `${tool}.${path.join(".")}`);
    expect(undeclared).toEqual([]);
  });

  test.each([
    ["list_matters", "status", "any"],
    ["list_matters", "detail", "all"],
    ["list_tasks", "assignee", "none"],
    ["list_documents", "mode", "all"],
  ])("%s %s asks about %j", (tool, key, placeholder) => {
    expect(
      normalizeObjectInputAtBoundary({
        access: "read",
        schema: toolSchema(tool),
        value: { [key]: placeholder },
      }),
    ).toMatchObject({
      ok: false,
      issues: [{ path: key, reason: "ambiguous" }],
    });
  });

  test.each([
    ["search_guidance", "kind", "any"],
    ["read_case_law_decision", "section", "none"],
    ["list_contacts", "type", "all"],
  ])("%s %s reads %j as left out", (tool, key, placeholder) => {
    const read = normalizeObjectInputAtBoundary({
      access: "read",
      schema: toolSchema(tool),
      value: { [key]: placeholder },
    });
    expect(read).toMatchObject({ ok: true });
    expect(read.ok && read.value).not.toHaveProperty(key);
  });
});

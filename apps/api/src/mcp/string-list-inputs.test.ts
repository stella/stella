import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  AGENT_INPUT_REFUSAL_REASON,
  normalizeAgentInput,
} from "@stll/agent-input";

import { LIMITS } from "@/api/lib/limits";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { normalizeObjectInputAtBoundary } from "@/api/mcp/input-normalization";
import { boundaryInputSchema } from "@/api/mcp/opaque-cursor-markers";
import { ALL_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import { extractValibotIssues } from "@/api/mcp/tool-utils";
import {
  inputPathName,
  inputPropertiesOf,
  schemaNodesOf,
} from "@/api/tests/mcp/input-schema-walk";

/**
 * Census: a list of strings reads one string as its one item.
 *
 * A model with one court, one id or one phrase sends it bare. Every array of
 * strings on every tool, read or write and at any depth, must take it. The
 * reading is checked rather than an annotation: the list reader goes by the
 * schema's own `type` and `items`, so what would break a list is a schema
 * shape it does not recognise.
 */

const holdsStrings = (items: unknown, root: unknown): boolean =>
  schemaNodesOf(items, root).some(
    ({ type, enum: values }) =>
      type === "string" ||
      (isUnknownArray(values) &&
        values.every((value) => typeof value === "string")),
  );

const STRING_LISTS = ALL_MCP_TOOL_DEFINITIONS.flatMap((tool) => {
  const root = boundaryInputSchema(tool);
  return inputPropertiesOf({ schema: root, root }).flatMap(({ path, nodes }) =>
    nodes
      .filter(
        (node) => node["type"] === "array" && holdsStrings(node["items"], root),
      )
      .map((node) => ({
        name: `${tool.name}.${inputPathName(path)}`,
        node,
        root,
      })),
  );
});

/**
 * Whether the boundary took a bare string as a list: it handed on an array, or
 * its only question is about the item (a word that is no uuid, say).
 */
const readsAsList = (node: Record<string, unknown>, root: unknown) => {
  const read = normalizeAgentInput({
    schema: {
      ...node,
      ...(isRecord(root) && isRecord(root["$defs"])
        ? { $defs: root["$defs"] }
        : {}),
    },
    value: "Smith",
  });
  return read.ok
    ? isUnknownArray(read.value)
    : read.issues.every(({ path }) => path === "0" || path.startsWith("0."));
};

describe("MCP lists of strings", () => {
  test("every list of strings on every tool reads one string as its one item", () => {
    const refused = STRING_LISTS.filter(
      ({ node, root }) => !readsAsList(node, root),
    ).map(({ name }) => name);

    expect(STRING_LISTS.length).toBeGreaterThan(0);
    expect(
      refused,
      `These lists refuse a bare string: ${refused.join(", ")}. Give the array's items a string type the list reader in @stll/agent-input recognises.`,
    ).toEqual([]);
  });

  const searchCaseLaw =
    ALL_MCP_TOOL_DEFINITIONS.find(({ name }) => name === "search_case_law") ??
    panic("search_case_law is not registered");

  /** What the tool reads `queries` as, or the reason it refuses them. */
  const readQueries = (queries: unknown): unknown => {
    const read = normalizeObjectInputAtBoundary({
      access: searchCaseLaw.access,
      tool: searchCaseLaw,
      value: { country: "CZE", queries },
    });
    if (!read.ok) {
      return "asked at the boundary";
    }
    if (!("inputSchemaSource" in searchCaseLaw)) {
      return panic("search_case_law declares no input schema source");
    }
    const parsed = v.safeParse(searchCaseLaw.inputSchemaSource, read.value);
    return parsed.issues === undefined
      ? read.value["queries"]
      : extractValibotIssues(parsed.issues).map(({ path, reason }) => ({
          path,
          reason,
        }));
  };

  test("search_case_law reads one phrase as a list of one and never splits it", () => {
    expect(readQueries("náhrada škody, promlčení")).toEqual([
      "náhrada škody, promlčení",
    ]);
  });

  test("search_case_law still refuses too many phrases and an empty one", () => {
    expect(
      readQueries(
        Array.from(
          { length: LIMITS.caseLawSearchQueriesMax + 1 },
          (_, index) => `phrase ${String(index)}`,
        ),
      ),
    ).toEqual([
      { path: "queries", reason: AGENT_INPUT_REFUSAL_REASON.tooLong },
    ]);
    expect(readQueries(["promlčení", ""])).toEqual([
      { path: "queries.1", reason: AGENT_INPUT_REFUSAL_REASON.outOfRange },
    ]);
  });
});

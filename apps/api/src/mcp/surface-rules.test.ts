/**
 * Each rule of `surface-rules.ts`, run over a tool that breaks it. The census
 * proves the catalogue meets the rules; these prove a rule still finds what it
 * is there to find.
 */

import { describe, expect, test } from "bun:test";

import {
  supersededInputs,
  surfaceProperties,
  type SurfaceTool,
} from "@/api/mcp/surface-rules";

const object = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
});
const text = { type: "string" };

const inputsOf = (...tools: SurfaceTool[]) =>
  surfaceProperties(tools, "inputSchema");

describe("filter and paging names", () => {
  test("a replaced name is found inside a nested object and an array item", () => {
    const tool: SurfaceTool = {
      name: "list_things",
      inputSchema: object({
        query: text,
        filters: object({ page_size: { type: "integer" }, since: text }),
        sort: { type: "array", items: object({ lang: text }) },
      }),
    };
    expect(supersededInputs(inputsOf(tool), {})).toEqual([
      "list_things.filters.page_size (use limit)",
      "list_things.filters.since (use date_from)",
      "list_things.sort.lang (use language)",
    ]);
  });

  test("a stated exception keeps its name and nothing else does", () => {
    const tool: SurfaceTool = {
      name: "read_things",
      inputSchema: object({ page: { type: "integer" }, offset: text }),
    };
    expect(
      supersededInputs(inputsOf(tool), {
        "read_things.page": "a page number is random access here",
      }),
    ).toEqual(["read_things.offset (use cursor)"]);
  });

  test("a property named like an object member is not a replaced name", () => {
    const tool: SurfaceTool = {
      name: "save_thing",
      inputSchema: object({ constructor: text, toString: text }),
    };
    expect(supersededInputs(inputsOf(tool), {})).toEqual([]);
  });
});

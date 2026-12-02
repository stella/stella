/**
 * Each rule of `surface-rules.ts`, run over a tool that breaks it. The census
 * proves the catalogue meets the rules; these prove a rule still finds what it
 * is there to find.
 */

import { describe, expect, test } from "bun:test";

import {
  misnamedOutputIds,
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
const outputsOf = (...tools: SurfaceTool[]) =>
  surfaceProperties(tools, "outputSchema");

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

describe("output id names", () => {
  const idInputNames = { matter_id: "a matter", document_id: "a document" };
  const misnamed = (
    tool: SurfaceTool,
    publicReadTools: readonly string[] = [],
  ) =>
    misnamedOutputIds({
      outputs: outputsOf(tool),
      idInputNames,
      outputOnlyIdNames: { anchorId: "a place inside a law" },
      publicReadTools: new Set(publicReadTools),
    });

  test("an id is named as its input, or from the output-only list", () => {
    const tool: SurfaceTool = {
      name: "list_things",
      outputSchema: object({
        items: {
          type: "array",
          items: object({ id: text, matterId: text, anchorId: text }),
        },
        paid: { type: "boolean" },
      }),
    };
    expect(misnamed(tool)).toEqual([]);
  });

  test("a storage name the inputs replaced is found", () => {
    const tool: SurfaceTool = {
      name: "save_thing",
      outputSchema: object({ entityId: text }),
    };
    expect(misnamed(tool)).toEqual(["save_thing.entityId"]);
  });

  test("a name neither list holds is found, at any depth", () => {
    const tool: SurfaceTool = {
      name: "list_things",
      outputSchema: object({
        items: {
          type: "array",
          items: object({ workspaceId: text, engagementIds: text }),
        },
      }),
    };
    expect(misnamed(tool)).toEqual([
      "list_things.items.engagementIds",
      "list_things.items.workspaceId",
    ]);
  });

  test("a workspace record's name on a public read is found", () => {
    const tool: SurfaceTool = {
      name: "read_law",
      outputSchema: object({ documentId: text }),
    };
    expect(misnamed(tool)).toEqual([]);
    expect(misnamed(tool, ["read_law"])).toEqual(["read_law.documentId"]);
  });
});

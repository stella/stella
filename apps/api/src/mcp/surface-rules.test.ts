/**
 * Each rule of `surface-rules.ts`, run over a tool that breaks it. The census
 * proves the catalogue meets the rules; these prove a rule still finds what it
 * is there to find.
 */

import { describe, expect, test } from "bun:test";

import {
  capabilityInputProperties,
  echoedSubtreeGaps,
  misnamedCapabilityInputs,
  misnamedOutputIds,
  misnamedPagingInputs,
  misnamedPagingOutputs,
  nonCalendarDateInputs,
  nonIsoDateDescriptions,
  supersededInputs,
  surfaceProperties,
  type SurfaceTool,
  toolNameGaps,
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

describe("tool names", () => {
  const verbs = {
    list: "pages through records",
    lookup: "finds a record",
    read: "returns one record",
    save: "creates or updates",
    search: "finds by text",
  };

  test("a listed verb and what it acts on passes", () => {
    expect(
      toolNameGaps(
        ["list_things", "read_case_law_decision", "save_thing"],
        verbs,
      ),
    ).toEqual([]);
  });

  test("a name that carries its source is found", () => {
    expect(
      toolNameGaps(["search_boe_legislation", "lookup_ares_company"], verbs),
    ).toEqual([
      "lookup_ares_company (ares names a source, not what the tool returns)",
      "search_boe_legislation (boe names a source, not what the tool returns)",
    ]);
  });

  test("a verb outside the list, a bare verb and a noun-first name are found", () => {
    expect(
      toolNameGaps(
        ["browse_things", "search", "thing_coverage", "listThings"],
        verbs,
      ),
    ).toEqual([
      "browse_things (browse is not a verb this surface uses)",
      "listThings (a name is a verb and what it acts on: verb_noun)",
      "search (a name is a verb and what it acts on: verb_noun)",
      "thing_coverage (thing is not a verb this surface uses)",
    ]);
  });
});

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

describe("date inputs", () => {
  const date = { type: "string", format: "date" };
  const tool = (schema: unknown): SurfaceTool => ({
    name: "list_things",
    inputSchema: object({ date_from: schema }),
  });
  const found = (schema: unknown) =>
    nonCalendarDateInputs(inputsOf(tool(schema)));

  test("a calendar date, alone or nullable, passes", () => {
    expect(found(date)).toEqual([]);
    expect(found({ anyOf: [date, { type: "null" }] })).toEqual([]);
    expect(found({ allOf: [{ type: "string" }, date] })).toEqual([]);
  });

  test("a plain string is found", () => {
    expect(found(text)).toEqual(["list_things.date_from"]);
    expect(found({ type: "string", format: "date-time" })).toEqual([
      "list_things.date_from",
    ]);
  });

  test("a union with one alternative that takes any string is found", () => {
    expect(found({ anyOf: [date, text] })).toEqual(["list_things.date_from"]);
    expect(found({ oneOf: [date, { type: "string", minLength: 4 }] })).toEqual([
      "list_things.date_from",
    ]);
    expect(
      found({ anyOf: [{ anyOf: [date, text] }, { type: "null" }] }),
    ).toEqual(["list_things.date_from"]);
    // Null alone is no date at all.
    expect(found({ anyOf: [{ type: "null" }] })).toEqual([
      "list_things.date_from",
    ]);
  });

  test("every name that reads as a date is held, at any depth", () => {
    const named: SurfaceTool = {
      name: "save_thing",
      inputSchema: object({
        as_of: text,
        due_date: text,
        update: text,
        subject: object({ date_of_birth: text }),
      }),
    };
    expect(nonCalendarDateInputs(inputsOf(named))).toEqual([
      "save_thing.as_of",
      "save_thing.due_date",
      "save_thing.subject.date_of_birth",
    ]);
  });

  test("a description that asks for another format is found", () => {
    const described: SurfaceTool = {
      name: "search_things",
      inputSchema: object({
        date_from: { ...date, description: "Start date, YYYYMMDD" },
        date_to: { ...date, description: "End date, YYYY-MM-DD" },
        signed: { type: "string", description: "Signed on, DD.MM.YYYY" },
      }),
    };
    expect(nonIsoDateDescriptions(inputsOf(described))).toEqual([
      "search_things.date_from",
      "search_things.signed",
    ]);
  });
});

describe("paging names", () => {
  test("cursor and <stream>_cursor continue a page; tokens that do not page pass", () => {
    const tool: SurfaceTool = {
      name: "list_things",
      inputSchema: object({
        cursor: text,
        text_cursor: text,
        approval_token: text,
        continuation_token: text,
        token_count: { type: "integer" },
      }),
    };
    expect(misnamedPagingInputs(inputsOf(tool))).toEqual([]);
  });

  test("another spelling of a paging input is found, at any depth", () => {
    const tool: SurfaceTool = {
      name: "list_things",
      inputSchema: object({
        page_token: text,
        cursorAfter: text,
        items: { type: "array", items: object({ next_cursor_id: text }) },
      }),
    };
    expect(misnamedPagingInputs(inputsOf(tool))).toEqual([
      "list_things.cursorAfter",
      "list_things.items.next_cursor_id",
      "list_things.page_token",
    ]);
  });

  test("an output continues as nextCursor or next<Stream>Cursor", () => {
    const tool: SurfaceTool = {
      name: "list_things",
      outputSchema: object({
        nextCursor: text,
        nextTextCursor: text,
        cursor: text,
        next_cursor: text,
        items: { type: "array", items: object({ textCursor: text }) },
        next: object({ cursor: text }),
      }),
    };
    expect(
      misnamedPagingOutputs(outputsOf(tool), (path) =>
        path.startsWith("list_things.next."),
      ),
    ).toEqual([
      "list_things.cursor",
      "list_things.items.textCursor",
      "list_things.next_cursor",
    ]);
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

describe("capability inputs", () => {
  const catalog = [
    {
      id: "things.list",
      inputSchema: {
        params: object({ thingId: text }),
        query: object({ q: text, cursor: text, limit: { type: "integer" } }),
        body: object({
          filter: object({ startDate: text, dateTo: text, owner_id: text }),
          sort: { $ref: "#/$defs/Sort" },
        }),
        $defs: { Sort: object({ pageSize: { type: "integer" } }) },
      },
    },
    { id: "things.export", inputSchema: {} },
    { id: "things.count" },
  ];

  test("every part of an entry is read, shared definitions included", () => {
    expect(capabilityInputProperties(catalog).map(({ path }) => path)).toEqual([
      "things.list.params.thingId",
      "things.list.query.q",
      "things.list.query.cursor",
      "things.list.query.limit",
      "things.list.body.filter",
      "things.list.body.filter.startDate",
      "things.list.body.filter.dateTo",
      "things.list.body.filter.owner_id",
      "things.list.body.sort",
      "things.list.$defs.Sort.pageSize",
    ]);
  });

  test("a replaced or snake_case name is found in every part", () => {
    expect(
      misnamedCapabilityInputs(capabilityInputProperties(catalog)),
    ).toEqual([
      "things.list.$defs.Sort.pageSize",
      "things.list.body.filter.owner_id",
      "things.list.body.filter.startDate",
      "things.list.query.q",
    ]);
  });
});

describe("echoed inputs", () => {
  const receiver: SurfaceTool = {
    name: "save_thing",
    inputSchema: object({
      thing_id: text,
      fields: {
        type: "array",
        items: object({ path: text, input_type: text }),
      },
    }),
  };
  const gaps = (
    sender: SurfaceTool,
    echoes: Parameters<typeof echoedSubtreeGaps>[0]["echoes"],
  ) =>
    echoedSubtreeGaps({
      outputs: outputsOf(sender),
      inputs: inputsOf(receiver),
      echoes,
    });

  test("an echo of the whole arguments and of one input both pass", () => {
    const sender: SurfaceTool = {
      name: "make_thing",
      outputSchema: object({
        next: object({ thing_id: text, fields: { type: "array" } }),
        fields: {
          type: "array",
          items: object({ path: text, input_type: text }),
        },
      }),
    };
    expect(
      gaps(sender, {
        "make_thing.next": { tool: "save_thing" },
        "make_thing.fields": { tool: "save_thing", at: "fields" },
      }),
    ).toEqual([]);
  });

  test("a key the receiving call does not take is found", () => {
    const sender: SurfaceTool = {
      name: "make_thing",
      outputSchema: object({
        next: object({ thingId: text, fields: { type: "array" } }),
        fields: {
          type: "array",
          items: object({ path: text, inputType: text, visibleWhen: text }),
        },
      }),
    };
    expect(
      gaps(sender, {
        "make_thing.next": { tool: "save_thing" },
        "make_thing.fields": {
          tool: "save_thing",
          at: "fields",
          readOnly: ["visibleWhen"],
        },
      }),
    ).toEqual([
      "make_thing.next.thingId (save_thing takes no thingId)",
      "make_thing.fields.inputType (save_thing.fields takes no inputType)",
    ]);
  });

  test("an echo for a tool or an input that is not there is found", () => {
    const sender: SurfaceTool = {
      name: "make_thing",
      outputSchema: object({ next: object({ thing_id: text }) }),
    };
    expect(gaps(sender, { "make_thing.next": { tool: "keep_thing" } })).toEqual(
      ["make_thing.next (no input keep_thing takes it)"],
    );
    expect(
      gaps(sender, {
        "make_thing.next": { tool: "save_thing", at: "values" },
      }),
    ).toEqual(["make_thing.next (no input save_thing.values takes it)"]);
  });

  test("a read-only key the receiver takes, or the echo dropped, is found", () => {
    const sender: SurfaceTool = {
      name: "make_thing",
      outputSchema: object({ next: object({ thing_id: text }) }),
    };
    expect(
      gaps(sender, {
        "make_thing.next": {
          tool: "save_thing",
          readOnly: ["thing_id", "label"],
        },
      }),
    ).toEqual([
      "make_thing.next.thing_id (listed read-only without need)",
      "make_thing.next.label (listed read-only without need)",
    ]);
  });
});

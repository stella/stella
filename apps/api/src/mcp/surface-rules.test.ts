/**
 * Each rule of `surface-rules.ts`, run over a tool that breaks it. The census
 * proves the catalogue meets the rules; these prove a rule still finds what it
 * is there to find.
 */

import { describe, expect, test } from "bun:test";

import {
  callsAnOutputNames,
  CANNOT_COMPARE,
  capabilityInputProperties,
  ECHO_ANNOTATION_KEYWORDS,
  ECHO_COMPARED_KEYWORDS,
  type EchoedSubtree,
  echoedSubtreeGaps,
  idsAnEchoedCallTakes,
  inspectCapabilityInputs,
  inspectSchema,
  misnamedCapabilityInputs,
  misnamedCapabilityPagingInputs,
  misnamedOutputIds,
  misnamedPagingInputs,
  misnamedPagingOutputs,
  nonCalendarDateCapabilityInputs,
  nonCalendarDateInputs,
  nonIsoDateDescriptions,
  openCapabilityInputObjects,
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
const number = { type: "number" };
/** An object that takes its declared keys and no others. */
const closed = (
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({ ...object(properties), required, additionalProperties: false });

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
  const vocabulary = {
    dateNames: { deadline: "the day something is due", "*_from": "a start" },
    semanticNames: { "list_things.options_from": "a field path" },
  };
  const found = (schema: unknown) =>
    nonCalendarDateInputs(inputsOf(tool(schema)), vocabulary);

  test("a calendar date, alone or nullable, passes", () => {
    expect(found(date)).toEqual([]);
    expect(found({ anyOf: [date, { type: "null" }] })).toEqual([]);
    expect(found({ allOf: [{ type: "string" }, date] })).toEqual([]);
  });

  test("a date held by a reference is read where it points", () => {
    const referring = (properties: Record<string, unknown>): SurfaceTool => ({
      name: "list_things",
      inputSchema: {
        ...object(properties),
        $defs: {
          day: date,
          moment: { type: "string", format: "date-time" },
          word: text,
        },
      },
    });
    expect(
      nonCalendarDateInputs(
        inputsOf(
          referring({
            date_from: { $ref: "#/$defs/day", description: "From" },
            date_to: { anyOf: [{ $ref: "#/$defs/day" }, { type: "null" }] },
            // A format beside a reference holds with it.
            as_of: { $ref: "#/$defs/word", format: "date" },
          }),
        ),
        vocabulary,
      ),
    ).toEqual([]);
    expect(
      nonCalendarDateInputs(
        inputsOf(
          referring({
            date_from: { $ref: "#/$defs/word" },
            reminder: { $ref: "#/$defs/moment" },
            date_to: { $ref: "#/$defs/gone" },
          }),
        ),
        vocabulary,
      ),
    ).toEqual([
      "list_things.date_from",
      "list_things.date_to",
      "list_things.reminder",
    ]);
  });

  test("a format holds only strings, so a date admits nothing else", () => {
    expect(found({ type: ["string", "null"], format: "date" })).toEqual([]);
    expect(found({ type: ["string", "number"], format: "date" })).toEqual([
      "list_things.date_from",
    ]);
    expect(found({ format: "date" })).toEqual(["list_things.date_from"]);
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
    expect(nonCalendarDateInputs(inputsOf(named), vocabulary)).toEqual([
      "save_thing.as_of",
      "save_thing.due_date",
      "save_thing.subject.date_of_birth",
    ]);
  });

  test("a name the vocabulary states is a date, or a schema shaped like one, is held", () => {
    const named: SurfaceTool = {
      name: "list_things",
      inputSchema: object({
        deadline: text,
        valid_from: text,
        // A name that means something else there is not read as a date.
        options_from: text,
        from: text,
        reminder: { type: "string", format: "date-time" },
        opened: { anyOf: [date, text] },
        closed_on: date,
      }),
    };
    expect(nonCalendarDateInputs(inputsOf(named), vocabulary)).toEqual([
      "list_things.deadline",
      "list_things.opened",
      "list_things.reminder",
      "list_things.valid_from",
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
        // An output's spelling sent back as an input.
        nextCursor: text,
        pageToken: text,
        items: { type: "array", items: object({ next_cursor_id: text }) },
      }),
    };
    expect(misnamedPagingInputs(inputsOf(tool))).toEqual([
      "list_things.cursorAfter",
      "list_things.items.next_cursor_id",
      "list_things.nextCursor",
      "list_things.pageToken",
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
  const runThing: SurfaceTool = {
    name: "run_thing",
    inputSchema: object({
      capability: text,
      entityId: text,
      input: { type: "object" },
      params: object({ entityId: text }),
    }),
  };
  const capabilityInputs = inspectCapabilityInputs([
    {
      id: "things.scan",
      inputSchema: { params: object({ entityId: text }) },
    },
  ]).properties;
  const misnamed = (
    tool: SurfaceTool,
    publicReadTools: readonly string[] = [],
  ) =>
    misnamedOutputIds({
      outputs: outputsOf(tool),
      idInputNames,
      takenByEchoedCall: idsAnEchoedCallTakes({
        capabilityInputs,
        echoes: { "read_thing.next": { tool: "run_thing" } },
        inputs: inputsOf(runThing),
        outputs: outputsOf(tool),
      }),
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

  test("an id inside an echoed call keeps only the name that call takes", () => {
    const tool: SurfaceTool = {
      name: "read_thing",
      outputSchema: object({
        entityId: text,
        next: object({ entityId: text, workspaceId: text }),
      }),
    };
    expect(misnamed(tool)).toEqual([
      "read_thing.entityId",
      "read_thing.next.workspaceId",
    ]);
  });

  test("a call a payload names itself is an echo of that call", () => {
    const handing = (tool: unknown): SurfaceTool => ({
      name: "read_thing",
      outputSchema: object({
        next: object({ tool, arguments: object({ entityId: text }) }),
      }),
    });
    expect(
      callsAnOutputNames(
        outputsOf(handing({ type: "string", enum: ["run_thing"] })),
      ),
    ).toEqual({
      "read_thing.next.arguments": { tool: "run_thing", looserThanInput: [] },
    });
    for (const tool of [
      text,
      { type: "string", enum: ["run_thing", "save_thing"] },
    ]) {
      expect(callsAnOutputNames(outputsOf(handing(tool)))).toEqual({});
    }
  });

  test("a call is an echo only when every branch at its place names that call", () => {
    const branches = (...tools: unknown[]): SurfaceTool => ({
      name: "read_thing",
      outputSchema: object({
        next: {
          anyOf: tools.map((tool) =>
            object({
              ...(tool === undefined ? {} : { tool }),
              arguments: object({ entityId: text }),
            }),
          ),
        },
      }),
    });
    const run = { enum: ["run_thing"] };
    expect(
      Object.keys(callsAnOutputNames(outputsOf(branches(run, run)))),
    ).toEqual(["read_thing.next.arguments"]);
    for (const other of [{ enum: ["save_thing"] }, text, undefined]) {
      expect(callsAnOutputNames(outputsOf(branches(run, other)))).toEqual({});
      expect(callsAnOutputNames(outputsOf(branches(other, run)))).toEqual({});
    }
  });

  test("an id inside an echoed capability is held to that capability", () => {
    const echoing = (capability: unknown): SurfaceTool => ({
      name: "read_thing",
      outputSchema: object({
        next: object({
          capability,
          input: object({
            params: object({ entityId: text, workspaceId: text }),
          }),
        }),
      }),
    });
    for (const capability of [
      { const: "things.scan" },
      { type: "string", enum: ["things.scan"] },
    ]) {
      expect(misnamed(echoing(capability))).toEqual([
        "read_thing.next.input.params.workspaceId",
      ]);
    }
    for (const capability of [
      { const: "things.other" },
      { type: "string", enum: ["things.scan", "things.other"] },
      text,
      // A tool's own input is no input of a capability of that name.
      { const: "run_thing" },
    ]) {
      expect(misnamed(echoing(capability))).toEqual([
        "read_thing.next.input.params.entityId",
        "read_thing.next.input.params.workspaceId",
      ]);
    }
  });

  test("an id is held to the capability of every branch at its place", () => {
    const branches = (...capabilities: unknown[]): SurfaceTool => ({
      name: "read_thing",
      outputSchema: object({
        next: {
          anyOf: capabilities.map((capability) =>
            object({
              ...(capability === undefined ? {} : { capability }),
              input: object({ params: object({ entityId: text }) }),
            }),
          ),
        },
      }),
    });
    const scan = { const: "things.scan" };
    expect(misnamed(branches(scan, scan))).toEqual([]);
    for (const other of [{ const: "things.other" }, text, undefined]) {
      for (const tool of [branches(scan, other), branches(other, scan)]) {
        expect(misnamed(tool)).toEqual([
          "read_thing.next.input.params.entityId",
        ]);
      }
    }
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
        params: closed({ thingId: text }),
        query: closed({ q: text, cursor: text, limit: { type: "integer" } }),
        body: closed({
          filter: closed({ startDate: text, dateTo: text, owner_id: text }),
          sort: { $ref: "#/$defs/Sort" },
        }),
        $defs: { Sort: closed({ pageSize: { type: "integer" } }) },
      },
    },
    { id: "things.export", inputSchema: {} },
  ];

  test("every part of an entry is read, a shared definition where it is used", () => {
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
      "things.list.body.sort.pageSize",
    ]);
    expect(inspectCapabilityInputs(catalog).blind).toEqual([]);
  });

  test("a replaced or snake_case name is found in every part", () => {
    expect(
      misnamedCapabilityInputs(capabilityInputProperties(catalog)),
    ).toEqual([
      "things.list.body.filter.owner_id",
      "things.list.body.filter.startDate",
      "things.list.body.sort.pageSize",
      "things.list.query.q",
    ]);
  });

  test("a date or paging input is held to the tools' rules, in camelCase", () => {
    const day = { type: "string", format: "date" };
    const inputs = capabilityInputProperties([
      {
        id: "things.search",
        inputSchema: {
          query: closed({
            dateFrom: text,
            dateTo: day,
            asOf: { anyOf: [day, { type: "null" }] },
            dueDate: { anyOf: [day, text] },
            dateOfBirth: { ...text, description: "DD.MM.YYYY" },
            // Not named like a date.
            updated: text,
            candidate: text,
            cursor: text,
            eventsCursor: text,
            resumeToken: text,
            next_cursor: text,
            Cursor: text,
            approvalToken: text,
          }),
          body: {
            ...closed({ window: { $ref: "#/$defs/Window" } }),
            $defs: { Window: closed({ startDate: text, pageToken: text }) },
          },
        },
      },
    ]);
    expect(
      nonCalendarDateCapabilityInputs(inputs, {
        dateNames: {},
        semanticNames: {},
      }),
    ).toEqual([
      "things.search.body.window.startDate",
      "things.search.query.dateFrom",
      "things.search.query.dateOfBirth",
      "things.search.query.dueDate",
    ]);
    expect(nonIsoDateDescriptions(inputs)).toEqual([
      "things.search.query.dateOfBirth",
    ]);
    expect(misnamedCapabilityPagingInputs(inputs)).toEqual([
      "things.search.body.window.pageToken",
      "things.search.query.Cursor",
      "things.search.query.next_cursor",
      "things.search.query.resumeToken",
    ]);
  });

  test("a definition inside a request part is read through its reference", () => {
    const nested = [
      {
        id: "things.sort",
        inputSchema: {
          body: {
            ...object({ sort: { $ref: "#/$defs/Sort" } }),
            $defs: { Sort: object({ page_size: { type: "integer" } }) },
          },
        },
      },
    ];
    expect(misnamedCapabilityInputs(capabilityInputProperties(nested))).toEqual(
      ["things.sort.body.sort.page_size"],
    );
  });

  test("an entry with no schema to read is found", () => {
    expect(
      inspectCapabilityInputs([{ id: "things.count" }, "things.gone"]).blind,
    ).toEqual(["catalog[1] (no entry)", "things.count (no schema)"]);
  });

  test("each open object counts once at each place it is met", () => {
    const counted = (body: unknown, defs: Record<string, unknown> = {}) =>
      openCapabilityInputObjects([
        { id: "things.create", inputSchema: { body, $defs: defs } },
      ]);
    const open = (key: string) => object({ [key]: text });
    // Two open alternatives at one place are two, though the place is
    // named once.
    expect(counted(closed({ value: open("one") }))).toEqual({
      "things.create": 1,
    });
    expect(
      counted(closed({ value: { anyOf: [open("one"), open("other")] } })),
    ).toEqual({ "things.create": 2 });
    // One definition met there again through a reference is one.
    expect(
      counted(
        closed({
          value: {
            anyOf: [{ $ref: "#/$defs/open" }, { $ref: "#/$defs/open" }],
          },
        }),
        { open: open("one") },
      ),
    ).toEqual({ "things.create": 1 });
    // A typed union is open through its open alternative alone; a map of
    // its own opens it once more.
    const union = (...alternatives: unknown[]) => ({
      type: "object",
      anyOf: alternatives,
    });
    expect(
      counted(closed({ value: union(closed({ one: text }), open("other")) })),
    ).toEqual({ "things.create": 1 });
    expect(
      counted(closed({ value: union(open("one"), open("other")) })),
    ).toEqual({ "things.create": 2 });
    expect(
      counted(
        closed({
          value: {
            ...union(closed({ one: text }), open("other")),
            additionalProperties: true,
          },
        }),
      ),
    ).toEqual({ "things.create": 2 });
    // A tree written out level by level is one schema at every depth.
    const level = (depth: number): Record<string, unknown> =>
      object({
        kind: text,
        children: {
          type: "array",
          items: depth === 0 ? closed({ leaf: text }) : level(depth - 1),
        },
      });
    expect(
      counted(closed({ children: { type: "array", items: level(3) } })),
    ).toEqual({
      "things.create": 1,
    });
    expect(counted(closed({ value: closed({ one: text }) }))).toEqual({});
  });
});

describe("reading a schema", () => {
  const read = (schema: unknown) => inspectSchema(schema, "thing");
  const paths = (schema: unknown) =>
    read(schema).properties.map(({ path }) => path);

  test("a key is found wherever a schema can put one", () => {
    expect(
      paths({
        ...object({ own: text }),
        patternProperties: { "^x-": object({ patterned: text }) },
        additionalProperties: object({ mapped: text }),
        allOf: [object({ merged: text })],
        anyOf: [object({ either: text })],
        oneOf: [object({ one: text })],
      }),
    ).toEqual([
      "thing.own",
      "thing.patterned",
      "thing.mapped",
      "thing.merged",
      "thing.either",
      "thing.one",
    ]);
    expect(
      paths({
        type: "array",
        items: object({ item: text }),
        prefixItems: [object({ first: text })],
      }),
    ).toEqual(["thing.item", "thing.first"]);
  });

  test("a reference is followed, and a recursive one once", () => {
    const tree = {
      ...closed({ root: { $ref: "#/$defs/Node" } }),
      $defs: {
        Node: closed({
          label: text,
          children: { type: "array", items: { $ref: "#/$defs/Node" } },
        }),
      },
    };
    expect(paths(tree)).toEqual([
      "thing.root",
      "thing.root.label",
      "thing.root.children",
    ]);
    expect(read(tree).blind).toEqual([]);
  });

  test("what stands beside a reference is read with it, or found unread", () => {
    const defs = { $defs: { Base: closed({ label: text }) } };
    const beside = {
      ...closed({
        widened: {
          $ref: "#/$defs/Base",
          description: "the base, and one more key",
          properties: { extra_id: text },
        },
        narrowed: { $ref: "#/$defs/Base", allOf: [closed({ kind: text })] },
        // The date rules read a format beside a reference.
        dated: { $ref: "#/$defs/Word", format: "date" },
      }),
      $defs: { ...defs.$defs, Word: text },
    };
    expect(paths(beside)).toEqual(
      expect.arrayContaining(["thing.widened.label", "thing.widened.extra_id"]),
    );
    expect(read(beside).blind).toEqual([
      "thing.narrowed (unread allOf beside $ref)",
    ]);
  });

  test("a place that cannot be read is found, never passed over", () => {
    expect(
      read(
        closed({
          gone: { $ref: "#/$defs/Gone" },
          elsewhere: { $ref: "https://example.com/schema" },
          bag: { type: "object" },
          anyKeys: { ...object({ known: text }), additionalProperties: true },
          anything: {},
          list: { type: "array" },
          missing: null,
        }),
      ).blind,
    ).toEqual([
      "thing.anyKeys (open object)",
      "thing.anything (any value)",
      "thing.bag (open object)",
      "thing.elsewhere (unresolved https://example.com/schema)",
      "thing.gone (unresolved #/$defs/Gone)",
      "thing.list (array of anything)",
      "thing.missing (no schema)",
    ]);
    expect(read(undefined).blind).toEqual(["thing (no schema)"]);
  });

  test("an object that does not refuse other keys is unread, whatever it names", () => {
    expect(
      read(
        closed({
          // One named key says nothing about the rest.
          named: object({ key: text }),
          // Keys matched by pattern are keys no rule sees.
          patterned: {
            ...closed({ key: text }),
            patternProperties: { "^x-": text },
          },
          // A pattern map that names no pattern matches no key.
          noPattern: { ...closed({ key: text }), patternProperties: {} },
          // A map's keys are whatever the caller sends.
          mapped: { type: "object", additionalProperties: text },
          refusing: closed({ key: text }),
          // Each alternative refuses the rest, so the union does.
          either: {
            type: "object",
            anyOf: [closed({ one: text }), closed({ other: text })],
          },
          oneOpen: {
            type: "object",
            anyOf: [closed({ one: text }), object({ other: text })],
          },
          choice: { enum: ["a", "b"] },
        }),
      ).blind,
    ).toEqual([
      "thing.mapped (open object)",
      "thing.named (open object)",
      "thing.oneOpen (open object)",
      "thing.patterned (open object)",
    ]);
  });

  test("items an array does not spell out are unread", () => {
    const list = (rest: Record<string, unknown>) =>
      read(closed({ list: { type: "array", ...rest } })).blind;
    expect(list({ prefixItems: [text] })).toEqual([
      "thing.list (array of anything)",
    ]);
    expect(list({ prefixItems: [text], items: true })).toEqual([
      "thing.list (array of anything)",
    ]);
    expect(list({ prefixItems: [text], items: false })).toEqual([]);
    expect(list({ prefixItems: [text], items: text })).toEqual([]);
  });

  test("a key named under a condition is held to the naming rules", () => {
    const conditional: SurfaceTool = {
      name: "list_things",
      inputSchema: {
        ...closed({ kind: text }),
        // The consequent's keyword, spelled so no object here is a thenable.
        ...Object.fromEntries([
          ["if", closed({ kind: { const: "paged" } })],
          [["th", "en"].join(""), closed({ page_token: text })],
          ["else", closed({ offset: { type: "integer" } })],
        ]),
        dependentSchemas: { kind: closed({ start_date: text }) },
        not: closed({ q: text }),
      },
    };
    const inputs = inputsOf(conditional);
    expect(inputs.map(({ path }) => path)).toEqual([
      "list_things.kind",
      "list_things.kind",
      "list_things.page_token",
      "list_things.offset",
      "list_things.q",
      "list_things.start_date",
    ]);
    expect(supersededInputs(inputs, {})).toEqual([
      "list_things.offset (use cursor)",
      "list_things.page_token (use cursor)",
      "list_things.q (use query)",
      "list_things.start_date (use date_from)",
    ]);
  });

  test("a schema held by a keyword that is not followed is unread", () => {
    expect(
      read({
        ...closed({ list: { type: "array", items: text } }),
        propertyNames: { pattern: "^[a-z]+$" },
        unevaluatedProperties: false,
        dependentRequired: { list: ["page_token"] },
      }).blind,
    ).toEqual([
      "thing (unread dependentRequired)",
      "thing (unread propertyNames)",
      "thing (unread unevaluatedProperties)",
    ]);
  });

  test("a tree written out level by level is one place", () => {
    const level = (children: unknown) =>
      closed({ value: {}, children: { type: "array", items: children } });
    expect(read(closed({ filter: level(level(level(text))) })).blind).toEqual([
      "thing.filter.children.value (any value)",
      "thing.filter.value (any value)",
    ]);
  });
});

describe("echoed inputs", () => {
  const field = (properties: Record<string, unknown>, required = ["path"]) =>
    closed(properties, required);
  const fileSource = closed({ type: { const: "file" }, file_id: text }, [
    "type",
    "file_id",
  ]);
  const linkSource = closed({ type: { const: "link" }, url: text }, [
    "type",
    "url",
  ]);
  const receiver: SurfaceTool = {
    name: "save_thing",
    inputSchema: closed(
      {
        thing_id: text,
        kind: { type: "string", enum: ["plain", "rich"] },
        source: { anyOf: [fileSource, linkSource] },
        fields: {
          type: "array",
          items: field({ path: text, input_type: text, size: number }),
        },
      },
      ["thing_id"],
    ),
  };
  /** Echoes that state no looser place are as tight as their input. */
  const gaps = (
    output: Record<string, unknown>,
    echoes: Record<
      string,
      Omit<EchoedSubtree, "looserThanInput"> &
        Partial<Pick<EchoedSubtree, "looserThanInput">>
    >,
    required: string[] = [],
  ) =>
    echoedSubtreeGaps({
      senders: [
        { name: "make_thing", outputSchema: { ...object(output), required } },
      ],
      receivers: [receiver],
      echoes: Object.fromEntries(
        Object.entries(echoes).map(([subtree, echo]) => [
          subtree,
          { looserThanInput: [], ...echo },
        ]),
      ),
    });
  const whole = { "make_thing.next": { tool: "save_thing" } };
  const asFields = {
    "make_thing.fields": { tool: "save_thing", at: "fields" },
  };
  const fieldsOf = (items: unknown) => ({ fields: { type: "array", items } });

  test("an echo typed as the input takes it passes, whole or as one input", () => {
    expect(
      gaps(
        {
          next: closed({ thing_id: text, kind: { const: "rich" } }, [
            "thing_id",
          ]),
          // A whole number is a number, and a null where the input may be
          // left out is the omission.
          ...fieldsOf(
            field({ path: text, size: { type: ["integer", "null"] } }),
          ),
        },
        { ...whole, ...asFields },
      ),
    ).toEqual([]);
  });

  test("a key the input refuses is found", () => {
    expect(
      gaps(
        { next: closed({ thing_id: text, thingName: text }, ["thing_id"]) },
        whole,
      ),
    ).toEqual(["make_thing.next.thingName (the input takes no thingName)"]);
  });

  test("a type the input does not take is found", () => {
    expect(gaps(fieldsOf(field({ path: number })), asFields)).toEqual([
      "make_thing.fields.path (echoed as number; the input takes string)",
    ]);
    // Required, so a null is not an omission there.
    expect(
      gaps(
        {
          next: closed({ thing_id: { type: ["string", "null"] } }, [
            "thing_id",
          ]),
        },
        whole,
      ),
    ).toEqual([
      "make_thing.next.thing_id (echoed as null; the input takes string)",
    ]);
    expect(gaps(fieldsOf({}), asFields)).toEqual([
      "make_thing.fields (echoed as any value; the input takes object)",
    ]);
    // Keys an object may hold say nothing about a value that is no object.
    expect(
      gaps(
        fieldsOf({
          properties: { path: text },
          required: ["path"],
          additionalProperties: false,
        }),
        asFields,
      ),
    ).toEqual([
      "make_thing.fields (echoed as any value; the input takes object)",
    ]);
  });

  test("a required key the echo may leave out is found", () => {
    expect(gaps(fieldsOf(field({ path: text }, [])), asFields)).toEqual([
      "make_thing.fields.path (the input requires it; the echo may leave it out)",
    ]);
    expect(gaps({ next: closed({ kind: { const: "plain" } }) }, whole)).toEqual(
      [
        "make_thing.next.thing_id (the input requires it; the echo may leave it out)",
      ],
    );
  });

  test("a value the input does not name is found", () => {
    const ofKind = (kind: unknown) => ({
      next: closed({ thing_id: text, kind }, ["thing_id"]),
    });
    expect(
      gaps(ofKind({ anyOf: [{ const: "plain" }, { const: "bold" }] }), whole),
    ).toEqual(['make_thing.next.kind (the input does not take "bold")']);
    expect(gaps(ofKind(text), whole)).toEqual([
      "make_thing.next.kind (echoed as any string; the input names its values)",
    ]);
  });

  /** What `echoed` sent as the `value` input, which is `taken`, is refused for. */
  const sent = (
    echoed: unknown,
    taken: unknown,
    {
      defs = {},
      looserThanInput = [],
    }: {
      defs?: Record<string, unknown>;
      looserThanInput?: { at: string; keyword: string }[];
    } = {},
  ) =>
    echoedSubtreeGaps({
      senders: [
        { name: "make_thing", outputSchema: closed({ value: echoed }) },
      ],
      receivers: [
        {
          name: "save_thing",
          inputSchema: { ...closed({ value: taken }), $defs: defs },
        },
      ],
      echoes: {
        "make_thing.value": {
          tool: "save_thing",
          at: "value",
          looserThanInput,
        },
      },
    });
  const list = (items: unknown) => ({ type: "array", items });
  /** A schema of `base` with one more keyword, spelled out of reach of lint. */
  const withKeyword = (base: object, keyword: string, value: unknown) => ({
    ...base,
    ...Object.fromEntries([[keyword, value]]),
  });

  test("a named value is one value whatever order its keys were written in", () => {
    const written = { kind: "a", size: 2 };
    const reordered = { size: 2, kind: "a" };
    expect(sent({ enum: [written] }, { enum: [reordered] })).toEqual([]);
    // Where two members of an `allOf` name it, it stays named, so an input
    // that takes only strings is found refusing it.
    expect(
      sent(
        { allOf: [{ enum: [written, "ok"] }, { enum: [reordered, "ok"] }] },
        text,
      ),
    ).not.toEqual([]);
  });

  describe("what the comparison does not decide", () => {
    test("keywords beside a reference hold with what it points at", () => {
      const defs = { value: text };
      expect(
        sent(
          { const: "wrong" },
          { $ref: "#/$defs/value", enum: ["right"] },
          { defs },
        ),
      ).toEqual(['make_thing.value (the input does not take "wrong")']);
      expect(
        sent(
          { const: "right" },
          { $ref: "#/$defs/value", enum: ["right"], description: "one" },
          { defs },
        ),
      ).toEqual([]);
      expect(
        sent(text, { $ref: "#/$defs/value", minLength: 1 }, { defs }),
      ).toEqual([
        "make_thing.value (the input takes minLength 1; the echo is not held to it)",
      ]);
      expect(
        sent(text, { $ref: "#/$defs/value", minProperties: 1 }, { defs }),
      ).toEqual([
        "make_thing.value (cannot compare minProperties on the input)",
      ]);
    });

    test("a tuple on the input is not taken to fit", () => {
      expect(
        sent(list(text), {
          type: "array",
          prefixItems: [number],
          items: false,
        }),
      ).toEqual([
        "make_thing.value (cannot compare prefixItems on the input)",
        "make_thing.value (the input takes no items)",
      ]);
      expect(
        sent({ type: "array", prefixItems: [text], items: false }, list(text)),
      ).toEqual(["make_thing.value (cannot compare prefixItems on the echo)"]);
    });

    test("a bound is kept to by an echo that states it or a tighter one", () => {
      const integer = { type: "integer" };
      for (const [base, keyword, loose, same, tight] of [
        [number, "minimum", 0, 1, 2],
        [number, "exclusiveMinimum", 0, 1, 2],
        [number, "maximum", 9, 5, 4],
        [number, "exclusiveMaximum", 9, 5, 4],
        [number, "multipleOf", 3, 2, 4],
        [text, "minLength", 0, 1, 2],
        [text, "maxLength", 9, 5, 4],
        [list(text), "minItems", 0, 1, 2],
        [list(text), "maxItems", 9, 5, 4],
      ] as const) {
        const taking = withKeyword(base, keyword, same);
        const refused = [
          `make_thing.value (the input takes ${keyword} ${String(same)}; the echo is not held to it)`,
        ];
        expect(sent(taking, taking), keyword).toEqual([]);
        expect(
          sent(withKeyword(base, keyword, tight), taking),
          keyword,
        ).toEqual([]);
        // Looser, or not stated at all, is a value the input refuses.
        expect(
          sent(withKeyword(base, keyword, loose), taking),
          keyword,
        ).toEqual(refused);
        expect(sent(base, taking), keyword).toEqual(refused);
        // A bound only the echo states narrows it and nothing else.
        expect(sent(taking, base), keyword).toEqual([]);
        // A bound that is not a number is not one to compare with.
        expect(sent(taking, withKeyword(base, keyword, "1")), keyword).toEqual([
          `make_thing.value (cannot compare ${keyword} on the input)`,
        ]);
      }
      // Either spelling of a limit keeps to the other where it is as tight.
      expect(
        sent({ ...number, exclusiveMinimum: 1 }, { ...number, minimum: 1 }),
      ).toEqual([]);
      expect(
        sent({ ...number, minimum: 1 }, { ...number, exclusiveMinimum: 1 }),
      ).toEqual([
        "make_thing.value (the input takes exclusiveMinimum 1; the echo is not held to it)",
      ]);
      expect(sent(integer, { ...number, multipleOf: 1 })).toEqual([]);
      // A fraction is not divided in floating point to call it a multiple.
      expect(
        sent(
          { ...number, multipleOf: 1.0000000005 },
          { ...number, multipleOf: 1 },
        ),
      ).toEqual(["make_thing.value (cannot compare multipleOf on the input)"]);
      expect(sent({ const: 0.3 }, { ...number, multipleOf: 0.1 })).toEqual([
        "make_thing.value (cannot compare multipleOf on the input)",
      ]);
      // A bound says nothing about a value of another type.
      expect(
        sent(number, { minLength: 1, type: ["string", "number"] }),
      ).toEqual([]);
    });

    test("a named value is held to the bound itself", () => {
      expect(sent({ const: "ab" }, { ...text, minLength: 2 })).toEqual([]);
      expect(sent({ enum: ["ab", "a"] }, { ...text, minLength: 2 })).toEqual([
        'make_thing.value (the input takes minLength 2; the echo names "a")',
      ]);
      expect(sent({ const: 7 }, { ...number, maximum: 5 })).toEqual([
        "make_thing.value (the input takes maximum 5; the echo names 7)",
      ]);
    });

    test("a format or a pattern holds only where the echo states the same one", () => {
      for (const [keyword, value, other] of [
        ["pattern", "^a", "^a$"],
        ["format", "date", "date-time"],
      ] as const) {
        const taking = withKeyword(text, keyword, value);
        const undecided = [
          `make_thing.value (cannot compare ${keyword} on the input)`,
        ];
        expect(sent(taking, taking), keyword).toEqual([]);
        expect(sent(taking, text), keyword).toEqual([]);
        expect(sent(text, taking), keyword).toEqual(undecided);
        expect(sent(withKeyword(text, keyword, other), taking)).toEqual(
          undecided,
        );
        expect(sent({ const: "a" }, taking), keyword).toEqual(undecided);
      }
      // Inside an alternative, the answer keeps its own place.
      expect(
        sent(closed({ id: text }, ["id"]), {
          anyOf: [closed({ id: { type: "string", format: "uuid" } }, ["id"])],
        }),
      ).toEqual(["make_thing.value.id (cannot compare format on the input)"]);
    });

    test("one pair of schemas is settled apart where the place may be left out", () => {
      // Both keys point at the same two schemas; only `first` may be omitted,
      // so only there is a null read as the omission.
      const both = (schema: unknown) => ({ first: schema, second: schema });
      expect(
        echoedSubtreeGaps({
          senders: [
            {
              name: "make_thing",
              outputSchema: {
                ...closed({
                  value: closed(both({ $ref: "#/$defs/sent" }), [
                    "first",
                    "second",
                  ]),
                }),
                $defs: { sent: { type: ["string", "null"] } },
              },
            },
          ],
          receivers: [
            {
              name: "save_thing",
              inputSchema: {
                ...closed({
                  value: closed(both({ $ref: "#/$defs/taken" }), ["second"]),
                }),
                $defs: { taken: text },
              },
            },
          ],
          echoes: {
            "make_thing.value": {
              tool: "save_thing",
              at: "value",
              looserThanInput: [],
            },
          },
        }),
      ).toEqual([
        "make_thing.value.second (echoed as null; the input takes string)",
      ]);
    });

    describe("schemas met more than once", () => {
      /** `sent` echoed as `value`, which is `taken`, each with its definitions. */
      const shared = (
        { sent: echoed, taken }: { sent: unknown; taken: unknown },
        defs: { sent: unknown; taken: unknown },
        looserThanInput: { at: string; keyword: string }[] = [],
      ) =>
        echoedSubtreeGaps({
          senders: [
            {
              name: "make_thing",
              outputSchema: {
                ...closed({ value: echoed }),
                $defs: { sent: defs.sent },
              },
            },
          ],
          receivers: [
            {
              name: "save_thing",
              inputSchema: {
                ...closed({ value: taken }),
                $defs: { taken: defs.taken },
              },
            },
          ],
          echoes: {
            "make_thing.value": {
              tool: "save_thing",
              at: "value",
              looserThanInput,
            },
          },
        });
      const sentRef = { $ref: "#/$defs/sent" };
      const takenRef = { $ref: "#/$defs/taken" };
      const pair = (schema: unknown) =>
        closed({ first: schema, second: schema }, ["first", "second"]);

      test("what one definition refuses is found at every key that uses it", () => {
        const both = { sent: pair(sentRef), taken: pair(takenRef) };
        const defs = { sent: number, taken: text };
        expect(shared(both, defs)).toEqual([
          "make_thing.value.first (echoed as number; the input takes string)",
          "make_thing.value.second (echoed as number; the input takes string)",
        ]);
        // Each place is excused on its own.
        expect(shared(both, defs, [{ at: "first", keyword: "type" }])).toEqual([
          "make_thing.value.second (echoed as number; the input takes string)",
        ]);
        // A gap inside the definition is found under each key as well.
        expect(
          shared(both, {
            sent: closed({ id: number }, ["id"]),
            taken: closed({ id: text }, ["id"]),
          }),
        ).toEqual([
          "make_thing.value.first.id (echoed as number; the input takes string)",
          "make_thing.value.second.id (echoed as number; the input takes string)",
        ]);
        // So is one inside a union that no alternative takes.
        expect(
          shared(both, {
            sent: closed({ id: number }, ["id"]),
            taken: { anyOf: [closed({ id: text }, ["id"])] },
          }),
        ).toEqual([
          "make_thing.value.first (no alternative of the input takes it; the closest refuses make_thing.value.first.id (echoed as number; the input takes string))",
          "make_thing.value.second (no alternative of the input takes it; the closest refuses make_thing.value.second.id (echoed as number; the input takes string))",
        ]);
      });

      test("a key the echo declares and one it does not, of one definition, are both found", () => {
        expect(
          shared(
            {
              sent: {
                type: "object",
                properties: { first: sentRef },
                additionalProperties: sentRef,
              },
              taken: object({ first: takenRef, second: takenRef }),
            },
            { sent: number, taken: text },
          ),
        ).toEqual([
          "make_thing.value.first (echoed as number; the input takes string)",
          "make_thing.value.second (echoed as number; the input takes string)",
        ]);
      });

      test("a schema that holds itself is compared to an end", () => {
        const tree = (value: unknown, self: unknown) =>
          closed({ value, children: list(self) }, ["value"]);
        expect(
          shared(
            { sent: sentRef, taken: takenRef },
            { sent: tree(text, sentRef), taken: tree(text, takenRef) },
          ),
        ).toEqual([]);
        // What it refuses is found where it is first met, once.
        expect(
          shared(
            { sent: sentRef, taken: takenRef },
            { sent: tree(number, sentRef), taken: tree(text, takenRef) },
          ),
        ).toEqual([
          "make_thing.value.value (echoed as number; the input takes string)",
        ]);
        // Met again beside itself, it is found there too.
        expect(
          shared(
            { sent: pair(sentRef), taken: pair(takenRef) },
            { sent: tree(number, sentRef), taken: tree(text, takenRef) },
          ),
        ).toEqual([
          "make_thing.value.first.value (echoed as number; the input takes string)",
          "make_thing.value.second.value (echoed as number; the input takes string)",
        ]);
      });
    });

    test("a key only the input names is held to what the echo may put there", () => {
      const taking = object({ key: text });
      const mapping = (values: unknown) => ({
        type: "object",
        additionalProperties: values,
      });
      expect(sent(mapping(number), taking)).toEqual([
        "make_thing.value.key (echoed as number; the input takes string)",
      ]);
      expect(sent(mapping(text), taking)).toEqual([]);
      // An echo that says nothing of its other keys may hold any value there.
      expect(sent({ type: "object" }, taking)).toEqual([
        "make_thing.value.key (echoed as any value; the input takes string)",
      ]);
      // One that refuses them never holds the key.
      expect(sent(closed({}), taking)).toEqual([]);
      // A null there is the omission only where the input may omit the key.
      const nullable = mapping({ type: ["string", "null"] });
      expect(sent(nullable, taking)).toEqual([]);
      expect(sent(nullable, { ...taking, required: ["key"] })).toEqual([
        "make_thing.value.key (echoed as null; the input takes string)",
        "make_thing.value.key (the input requires it; the echo may leave it out)",
      ]);
    });

    test("a listed entry excuses one keyword at one place", () => {
      const taking = { type: "string", minLength: 1, format: "date" };
      const length = { at: ".", keyword: "minLength" };
      const format = { at: ".", keyword: "format" };
      expect(sent(text, taking, { looserThanInput: [length, format] })).toEqual(
        [],
      );
      // The other keyword at the same place is still found.
      expect(sent(text, taking, { looserThanInput: [format] })).toEqual([
        "make_thing.value (the input takes minLength 1; the echo is not held to it)",
      ]);
      expect(sent(number, taking, { looserThanInput: [format] })).toEqual([
        "make_thing.value (echoed as number; the input takes string)",
        "make_thing.value (listed as looser than the input for format without need)",
      ]);
      expect(sent(text, text, { looserThanInput: [length] })).toEqual([
        "make_thing.value (listed as looser than the input for minLength without need)",
      ]);
    });

    test("a combination of decided keywords that is not settled is not taken to fit", () => {
      const pair = closed({ key: text });
      expect(
        sent({ const: { key: "a" } }, { ...pair, enum: [{ key: "a" }] }),
      ).toEqual([
        "make_thing.value (cannot compare named values with additionalProperties, properties, required on the input)",
      ]);
      expect(sent({ const: { key: "a" } }, pair)).toEqual([
        "make_thing.value (cannot compare named values on the echo)",
      ]);
      // An object that does not refuse other keys may hold any.
      expect(sent(object({ key: text }), pair)).toEqual([
        "make_thing.value (the echo may hold keys the input refuses)",
      ]);
      expect(
        sent(object({ key: text }), {
          type: "object",
          additionalProperties: text,
        }),
      ).toEqual(["make_thing.value (the echo may hold keys of any value)"]);
    });

    /** Every keyword of the 2020-12 vocabularies. */
    const DRAFT_2020_12_KEYWORDS = [
      // Core
      "$schema",
      "$vocabulary",
      "$id",
      "$anchor",
      "$dynamicAnchor",
      "$ref",
      "$dynamicRef",
      "$defs",
      "$comment",
      // Applicator
      "allOf",
      "anyOf",
      "oneOf",
      "not",
      "if",
      ["th", "en"].join(""),
      "else",
      "dependentSchemas",
      "prefixItems",
      "items",
      "contains",
      "properties",
      "patternProperties",
      "additionalProperties",
      "propertyNames",
      // Unevaluated
      "unevaluatedItems",
      "unevaluatedProperties",
      // Validation
      "type",
      "enum",
      "const",
      "multipleOf",
      "maximum",
      "exclusiveMaximum",
      "minimum",
      "exclusiveMinimum",
      "maxLength",
      "minLength",
      "pattern",
      "maxItems",
      "minItems",
      "uniqueItems",
      "maxContains",
      "minContains",
      "maxProperties",
      "minProperties",
      "required",
      "dependentRequired",
      // Format
      "format",
      // Content
      "contentEncoding",
      "contentMediaType",
      "contentSchema",
      // Meta-data
      "title",
      "description",
      "default",
      "deprecated",
      "readOnly",
      "writeOnly",
      "examples",
    ];

    /** For each decided keyword, an echo the input refuses because of it. */
    const REFUSED_BY: Record<string, () => string[]> = {
      $ref: () =>
        sent(number, { $ref: "#/$defs/value" }, { defs: { value: text } }),
      additionalProperties: () => sent(closed({ key: text }), closed({})),
      allOf: () => sent({ const: "a" }, { allOf: [text, { enum: ["b"] }] }),
      anyOf: () => sent(number, { anyOf: [text] }),
      const: () => sent({ const: "a" }, { const: "b" }),
      enum: () => sent({ enum: ["a", "b"] }, { enum: ["a"] }),
      items: () => sent(list(number), list(text)),
      oneOf: () => sent(text, { oneOf: [text, text] }),
      properties: () => sent(closed({ key: number }), closed({ key: text })),
      required: () =>
        sent(closed({ key: text }), closed({ key: text }, ["key"])),
      type: () => sent(number, text),
      minimum: () => sent(number, { ...number, minimum: 1 }),
      exclusiveMinimum: () => sent(number, { ...number, exclusiveMinimum: 1 }),
      maximum: () => sent(number, { ...number, maximum: 1 }),
      exclusiveMaximum: () => sent(number, { ...number, exclusiveMaximum: 1 }),
      multipleOf: () => sent(number, { ...number, multipleOf: 2 }),
      minLength: () => sent(text, { ...text, minLength: 1 }),
      maxLength: () => sent(text, { ...text, maxLength: 1 }),
      minItems: () => sent(list(text), { ...list(text), minItems: 1 }),
      maxItems: () => sent(list(text), { ...list(text), maxItems: 1 }),
    };

    /**
     * Decided only where both sides state the same text: the pair that is
     * not taken to fit, and the one that is.
     */
    const SAME_TEXT_ONLY: Record<string, string> = {
      format: "date",
      pattern: "^a",
    };

    test("every keyword is decided, says nothing, or is answered with cannot compare", () => {
      expect(
        [...Object.keys(REFUSED_BY), ...Object.keys(SAME_TEXT_ONLY)].toSorted(),
      ).toEqual(ECHO_COMPARED_KEYWORDS.toSorted());
      for (const [keyword, value] of Object.entries(SAME_TEXT_ONLY)) {
        const taking = withKeyword(text, keyword, value);
        expect(sent(taking, taking), keyword).toEqual([]);
        expect(sent(text, taking), keyword).toEqual([
          `make_thing.value (${CANNOT_COMPARE} ${keyword} on the input)`,
        ]);
      }
      const sorted = (keywords: readonly string[]) =>
        keywords.filter((keyword) => DRAFT_2020_12_KEYWORDS.includes(keyword));
      expect(sorted(ECHO_COMPARED_KEYWORDS)).toEqual([
        ...ECHO_COMPARED_KEYWORDS,
      ]);
      expect(sorted(ECHO_ANNOTATION_KEYWORDS)).toEqual([
        ...ECHO_ANNOTATION_KEYWORDS,
      ]);

      // One that is not a keyword at all is answered like any other.
      for (const keyword of [...DRAFT_2020_12_KEYWORDS, "x-anything"]) {
        const stated = withKeyword(text, keyword, true);
        if (Object.hasOwn(SAME_TEXT_ONLY, keyword)) {
          // Held to its two pairs above.
        } else if (ECHO_COMPARED_KEYWORDS.includes(keyword)) {
          const found = REFUSED_BY[keyword]?.() ?? [];
          expect(found, keyword).not.toEqual([]);
          expect(
            found.filter((gap) => gap.includes(CANNOT_COMPARE)),
            keyword,
          ).toEqual([]);
        } else if (ECHO_ANNOTATION_KEYWORDS.includes(keyword)) {
          expect(sent(text, stated), keyword).toEqual([]);
          expect(sent(stated, text), keyword).toEqual([]);
        } else {
          expect(sent(text, stated), keyword).toEqual([
            `make_thing.value (${CANNOT_COMPARE} ${keyword} on the input)`,
          ]);
          expect(sent(stated, text), keyword).toEqual([
            `make_thing.value (${CANNOT_COMPARE} ${keyword} on the echo)`,
          ]);
          // Beside nothing else, it still is not an input that takes anything.
          expect(sent(text, withKeyword({}, keyword, true)), keyword).toEqual([
            `make_thing.value (${CANNOT_COMPARE} ${keyword} on the input)`,
          ]);
        }
      }
    });
  });

  describe("what stands beside a combinator", () => {
    test("the input's own keywords hold beside its allOf and anyOf", () => {
      const wrong = { type: "string", const: "wrong" };
      expect(
        sent(wrong, { type: "string", enum: ["right"], allOf: [text] }),
      ).toEqual(['make_thing.value (the input does not take "wrong")']);
      expect(sent(wrong, { enum: ["right"], anyOf: [text, number] })).toEqual([
        'make_thing.value (the input does not take "wrong")',
      ]);
      expect(
        sent(closed({ key: text }), {
          type: "object",
          required: ["other"],
          anyOf: [closed({ key: text, other: text })],
        }),
      ).toEqual([
        "make_thing.value.other (the input requires it; the echo may leave it out)",
      ]);
      // Every member of an allOf has to take it.
      expect(
        sent({ const: "right" }, { allOf: [text, { enum: ["left"] }] }),
      ).toEqual(['make_thing.value (the input does not take "right")']);
    });

    test("the members of the echo's allOf hold together, in any order", () => {
      const tight = { ...text, maxLength: 2 };
      const loose = { ...text, maxLength: 8 };
      expect(sent({ allOf: [tight, loose] }, tight)).toEqual([]);
      expect(sent({ allOf: [loose, tight] }, tight)).toEqual([]);
      expect(
        sent(
          {
            allOf: [
              { ...number, minimum: 3 },
              { ...number, minimum: 1 },
            ],
          },
          {
            ...number,
            minimum: 3,
          },
        ),
      ).toEqual([]);
      // Types and named values both members admit.
      expect(
        sent(
          { allOf: [{ type: "string" }, { type: ["string", "number"] }] },
          text,
        ),
      ).toEqual([]);
      expect(
        sent(
          { allOf: [{ enum: ["plain", "bold"] }, { enum: ["bold", "rich"] }] },
          { enum: ["bold"] },
        ),
      ).toEqual([]);
      // One key held by both members is held to both.
      expect(
        sent(
          {
            allOf: [
              closed({ key: { ...text, maxLength: 2 } }, ["key"]),
              closed({ key: { ...text, maxLength: 8 } }, ["key"]),
            ],
          },
          closed({ key: { ...text, maxLength: 2 } }, ["key"]),
        ),
      ).toEqual([]);
    });

    test("the echo's own keywords hold for each of its alternatives", () => {
      expect(
        sent(
          { type: "string", anyOf: [{ const: "plain" }, { const: "rich" }] },
          { enum: ["plain", "rich"] },
        ),
      ).toEqual([]);
      expect(
        sent(
          { allOf: [text, { enum: ["plain", "bold"] }] },
          { enum: ["plain"] },
        ),
      ).toEqual(['make_thing.value (the input does not take "bold")']);
    });

    test("exactly one alternative of a oneOf has to take the value", () => {
      const file = closed({ type: { const: "file" }, id: text }, [
        "type",
        "id",
      ]);
      const link = closed({ type: { const: "link" }, id: text }, [
        "type",
        "id",
      ]);
      expect(sent(file, { oneOf: [file, link] })).toEqual([]);
      expect(sent(file, { oneOf: [file, file] })).toEqual([
        "make_thing.value (more than one alternative of the input takes it)",
      ]);
      // Any string meets the first alternative, and nothing here says the
      // echo is never the one string the second takes as well.
      expect(
        sent(text, { oneOf: [text, { type: "string", enum: ["abc"] }] }),
      ).toEqual([
        "make_thing.value (cannot compare which one alternative of the input takes it)",
      ]);
      expect(sent(number, { oneOf: [file, link] })).toEqual([
        "make_thing.value (no alternative of the input takes it; the closest refuses make_thing.value (echoed as number; the input takes object))",
      ]);
      // A required key binds only an object: a non-empty string meets both
      // alternatives whatever the key would have to hold.
      const tagged = (tag: string, base: object) => ({
        ...base,
        properties: { tag: { const: tag } },
        required: ["tag"],
      });
      expect(
        sent(tagged("a", text), {
          oneOf: [text, withKeyword(tagged("b", text), "minLength", 1)],
        }),
      ).toEqual([
        "make_thing.value (cannot compare which one alternative of the input takes it)",
      ]);
    });
  });

  test("every alternative of the echo has to fit one of the input's", () => {
    const from = (source: unknown) => ({
      next: closed({ thing_id: text, source }, ["thing_id"]),
    });
    expect(gaps(from({ anyOf: [fileSource, linkSource] }), whole)).toEqual([]);
    expect(gaps(from(fileSource), whole)).toEqual([]);
    const pageSource = closed({ type: { const: "link" }, page: number }, [
      "type",
      "page",
    ]);
    expect(gaps(from({ anyOf: [fileSource, pageSource] }), whole)).toEqual([
      "make_thing.next.source (no alternative of the input takes it; the closest refuses make_thing.next.source.url (the input requires it; the echo may leave it out), make_thing.next.source.page (the input takes no page))",
    ]);
  });

  test("arguments put together from two echoes are read together", () => {
    const output = {
      next: closed({ kind: { const: "plain" } }),
      thing_id: text,
    };
    const echoes = {
      ...whole,
      "make_thing.thing_id": { tool: "save_thing", at: "thing_id" },
    };
    expect(gaps(output, echoes, ["next", "thing_id"])).toEqual([]);
    // A result that may leave the other echo out supplies nothing beside.
    expect(gaps(output, echoes, ["next"])).toEqual([
      "make_thing.next.thing_id (the input requires it; the echo may leave it out)",
    ]);
    // A key required of a value that may be a string is not always there.
    const ticketed = (ticket: unknown) =>
      gaps(
        { next: output.next, ticket },
        {
          ...whole,
          "make_thing.ticket.id": { tool: "save_thing", at: "thing_id" },
        },
        ["next", "ticket"],
      );
    expect(ticketed(closed({ id: text }, ["id"]))).toEqual([]);
    expect(
      ticketed({ ...closed({ id: text }, ["id"]), type: ["object", "string"] }),
    ).toEqual([
      "make_thing.next.thing_id (the input requires it; the echo may leave it out)",
    ]);
  });

  test("a place listed as looser excuses that place and nothing else", () => {
    const kind = { at: "kind", keyword: "enum" };
    const output = {
      next: closed({ thing_id: text, kind: text, thingName: text }, [
        "thing_id",
      ]),
    };
    expect(
      gaps(output, {
        "make_thing.next": { tool: "save_thing", looserThanInput: [kind] },
      }),
    ).toEqual(["make_thing.next.thingName (the input takes no thingName)"]);
    expect(
      gaps(
        { next: closed({ thing_id: text }, ["thing_id"]) },
        {
          "make_thing.next": { tool: "save_thing", looserThanInput: [kind] },
        },
      ),
    ).toEqual([
      "make_thing.next.kind (listed as looser than the input for enum without need)",
    ]);
  });

  test("a path through a schema that holds itself ends", () => {
    // A node is a value or a list of nodes: looking for `value` meets the
    // node again through the list without taking a name.
    const node = {
      anyOf: [closed({ value: text }), list({ $ref: "#/$defs/node" })],
    };
    expect(
      echoedSubtreeGaps({
        senders: [
          {
            name: "make_thing",
            outputSchema: { ...closed({ value: text }), $defs: { node } },
          },
        ],
        receivers: [
          {
            name: "save_thing",
            inputSchema: {
              ...closed({ tree: { $ref: "#/$defs/node" } }),
              $defs: { node },
            },
          },
        ],
        echoes: {
          "make_thing.value": {
            tool: "save_thing",
            at: "tree.value",
            looserThanInput: [],
          },
        },
      }),
    ).toEqual([]);
  });

  test("an echo for a tool, an input or an output that is not there is found", () => {
    const output = { next: closed({ thing_id: text }, ["thing_id"]) };
    expect(gaps(output, { "make_thing.next": { tool: "keep_thing" } })).toEqual(
      ["make_thing.next (no one input keep_thing takes it)"],
    );
    expect(
      gaps(output, { "make_thing.next": { tool: "save_thing", at: "values" } }),
    ).toEqual(["make_thing.next (no one input save_thing.values takes it)"]);
    expect(
      gaps(output, { "make_thing.later": { tool: "save_thing" } }),
    ).toEqual(["make_thing.later (no output declares it)"]);
  });
});

import { describe, expect, test } from "bun:test";

import { schemaBreaks } from "./mcp-schema-compat";

const stringSchema = { type: "string" };
const numberSchema = { type: "number" };

const objectSchema = (
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({
  type: "object",
  properties,
  required,
});

describe("output compatibility", () => {
  test("keeps existing field names during a rename", () => {
    const previous = objectSchema({ title: stringSchema });
    const renamed = objectSchema({ label: stringSchema });
    const additive = objectSchema({ title: stringSchema, label: stringSchema });

    expect(schemaBreaks("output", previous, renamed)).toEqual([
      { path: "/properties/title", rule: "output-property-removed" },
    ]);
    expect(schemaBreaks("output", previous, additive)).toEqual([]);
  });

  test("preserves the type of an output field", () => {
    const previous = objectSchema({ title: stringSchema });
    const changed = objectSchema({ title: numberSchema });
    const documented = objectSchema({
      title: { ...stringSchema, description: "The title of the record" },
    });

    expect(schemaBreaks("output", previous, changed)).toEqual([
      { path: "/properties/title/type", rule: "output-type-changed" },
    ]);
    expect(schemaBreaks("output", previous, documented)).toEqual([]);
  });

  test("only emits enum values the previous schema allowed", () => {
    const previous = { type: "string", enum: ["draft", "final"] };
    const expanded = { type: "string", enum: ["draft", "final", "archived"] };
    const narrowed = { type: "string", enum: ["final"] };

    expect(schemaBreaks("output", previous, expanded)).toEqual([
      { path: "/enum", rule: "output-enum-expanded" },
    ]);
    expect(schemaBreaks("output", previous, narrowed)).toEqual([]);
  });

  test("allows added fields when the previous output object is open", () => {
    const previous = objectSchema({ title: stringSchema });
    const current = objectSchema({ title: stringSchema, label: stringSchema });

    expect(
      schemaBreaks(
        "output",
        { ...previous, additionalProperties: false },
        current,
      ),
    ).toEqual([
      {
        path: "/properties/label",
        rule: "output-closed-object-property-added",
      },
    ]);
    expect(schemaBreaks("output", previous, current)).toEqual([]);
    expect(
      schemaBreaks(
        "output",
        { ...previous, additionalProperties: true },
        current,
      ),
    ).toEqual([]);
  });

  test("rejects closing a previously open output object", () => {
    const previous = objectSchema({ title: stringSchema });
    const closed = { ...previous, additionalProperties: false };

    expect(schemaBreaks("output", previous, closed)).toEqual([
      { path: "/additionalProperties", rule: "output-object-closed" },
    ]);
    expect(
      schemaBreaks(
        "output",
        { ...previous, additionalProperties: true },
        closed,
      ),
    ).toEqual([
      { path: "/additionalProperties", rule: "output-object-closed" },
    ]);
    expect(schemaBreaks("output", closed, previous)).toEqual([]);
  });

  test("rejects introducing an output enum on a field with examples", () => {
    const previous = { ...stringSchema, examples: ["draft", "final"] };
    const current = { ...stringSchema, enum: ["draft", "final"] };

    expect(schemaBreaks("output", previous, current)).toEqual([
      { path: "/enum", rule: "output-enum-introduced" },
    ]);
  });

  test("allows migrating an output enum to examples drawn from the same values", () => {
    const previous = { ...stringSchema, enum: ["draft", "final"] };
    const same = { ...stringSchema, examples: ["final", "draft"] };
    const expanded = {
      ...stringSchema,
      examples: ["final", "draft", "archived"],
    };

    expect(schemaBreaks("output", previous, same)).toEqual([]);
    expect(schemaBreaks("output", previous, expanded)).toEqual([
      { path: "/examples/2", rule: "output-enum-expanded" },
    ]);
    expect(schemaBreaks("output", previous, stringSchema)).toEqual([
      { path: "/enum", rule: "output-enum-removed" },
    ]);
  });

  test("allows new examples for an output field without an enum", () => {
    const previous = { ...stringSchema, examples: ["draft", "final"] };
    const current = {
      ...stringSchema,
      examples: ["draft", "final", "archived"],
    };

    expect(schemaBreaks("output", previous, current)).toEqual([]);
    expect(schemaBreaks("output", stringSchema, current)).toEqual([]);
  });

  test("preserves output constants when their schemas change", () => {
    const draft = { ...stringSchema, const: "draft" };
    const final = { ...stringSchema, const: "final" };
    const examples = { ...stringSchema, examples: ["draft"] };

    expect(schemaBreaks("output", draft, final)).toEqual([
      { path: "/const", rule: "output-const-expanded" },
    ]);
    expect(schemaBreaks("output", draft, examples)).toEqual([
      { path: "/const", rule: "output-const-expanded" },
    ]);
    expect(
      schemaBreaks("output", draft, { ...stringSchema, enum: ["draft"] }),
    ).toEqual([{ path: "/enum", rule: "output-enum-introduced" }]);
    expect(
      schemaBreaks("output", draft, { ...draft, examples: ["draft"] }),
    ).toEqual([]);
    expect(schemaBreaks("output", stringSchema, draft)).toEqual([]);
  });

  test("keeps required output fields required", () => {
    const properties = { title: stringSchema, label: stringSchema };
    const previous = objectSchema(properties, ["title"]);

    expect(schemaBreaks("output", previous, objectSchema(properties))).toEqual([
      { path: "/properties/title", rule: "output-required-property-relaxed" },
    ]);
    expect(
      schemaBreaks(
        "output",
        previous,
        objectSchema(properties, ["title", "label"]),
      ),
    ).toEqual([]);
  });

  test("reports the added terms field inside a closed case-law search result", () => {
    const resultProperties = { decisionId: stringSchema };
    const result = {
      ...objectSchema(resultProperties, ["decisionId"]),
      additionalProperties: false,
    };
    const terms = objectSchema(
      {
        query: { type: "integer" },
        matched: { type: "array", items: stringSchema },
        missing: { type: "array", items: stringSchema },
      },
      ["query", "matched", "missing"],
    );
    const previous = objectSchema({
      results: { type: "array", items: result },
    });
    const current = objectSchema({
      results: {
        type: "array",
        items: {
          ...result,
          properties: { ...resultProperties, terms },
          required: ["decisionId", "terms"],
        },
      },
    });

    expect(schemaBreaks("output", previous, current)).toEqual([
      {
        path: "/properties/results/items/properties/terms",
        rule: "output-closed-object-property-added",
      },
    ]);
  });
});

describe("input compatibility", () => {
  test("allows added parameters when they are optional", () => {
    const previous = objectSchema({ query: stringSchema }, ["query"]);
    const properties = { query: stringSchema, limit: numberSchema };

    expect(
      schemaBreaks(
        "input",
        previous,
        objectSchema(properties, ["query", "limit"]),
      ),
    ).toEqual([
      { path: "/properties/limit", rule: "input-required-property-added" },
    ]);
    expect(
      schemaBreaks("input", previous, objectSchema(properties, ["query"])),
    ).toEqual([]);
  });

  test("keeps accepting existing optional parameters", () => {
    const properties = { query: stringSchema, limit: numberSchema };
    const previous = objectSchema(properties, ["query"]);

    expect(
      schemaBreaks(
        "input",
        previous,
        objectSchema({ query: stringSchema }, ["query"]),
      ),
    ).toEqual([{ path: "/properties/limit", rule: "input-property-removed" }]);
    expect(schemaBreaks("input", previous, objectSchema(properties))).toEqual(
      [],
    );
  });

  test("keeps accepting every previous enum value", () => {
    const previous = { type: "string", enum: ["draft", "final"] };
    const narrowed = { type: "string", enum: ["final"] };
    const expanded = { type: "string", enum: ["draft", "final", "archived"] };

    expect(schemaBreaks("input", previous, narrowed)).toEqual([
      { path: "/enum", rule: "input-enum-narrowed" },
    ]);
    expect(schemaBreaks("input", previous, expanded)).toEqual([]);
  });

  test.each([
    { keyword: "minimum", previous: 1, tighter: 2, looser: 0 },
    { keyword: "maximum", previous: 10, tighter: 9, looser: 11 },
    { keyword: "minLength", previous: 2, tighter: 3, looser: 1 },
    { keyword: "maxLength", previous: 9, tighter: 8, looser: 10 },
  ])(
    "allows loosening $keyword and rejects tightening it",
    ({ keyword, previous, tighter, looser }) => {
      const schema = keyword.endsWith("Length") ? stringSchema : numberSchema;
      const oldSchema = { ...schema, [keyword]: previous };

      expect(
        schemaBreaks("input", oldSchema, { ...schema, [keyword]: tighter }),
      ).toEqual([{ path: `/${keyword}`, rule: "input-constraint-tightened" }]);
      expect(
        schemaBreaks("input", oldSchema, { ...schema, [keyword]: looser }),
      ).toEqual([]);
    },
  );

  test("allows removing an input pattern and rejects imposing it", () => {
    const constrained = { ...stringSchema, pattern: "^[a-z]+$" };

    expect(schemaBreaks("input", stringSchema, constrained)).toEqual([
      { path: "/pattern", rule: "input-constraint-tightened" },
    ]);
    expect(schemaBreaks("input", constrained, stringSchema)).toEqual([]);
  });

  describe("an input required under either of two names", () => {
    const eitherName = {
      anyOf: [{ required: ["document_id"] }, { required: ["entity_id"] }],
    };
    const released = objectSchema(
      { document_id: stringSchema, name: stringSchema },
      ["document_id", "name"],
    );
    const renamed = {
      ...objectSchema(
        {
          document_id: stringSchema,
          entity_id: stringSchema,
          name: stringSchema,
        },
        ["name"],
      ),
      ...eitherName,
    };

    test("reads the alternatives over unchanged properties as a widening", () => {
      expect(schemaBreaks("input", released, renamed)).toEqual([]);
      expect(schemaBreaks("input", renamed, renamed)).toEqual([]);
    });

    test("still sees a requirement added beside the alternatives", () => {
      const tightened = {
        ...objectSchema(
          {
            document_id: stringSchema,
            entity_id: stringSchema,
            name: stringSchema,
            note: stringSchema,
          },
          ["name", "note"],
        ),
        ...eitherName,
      };

      expect(schemaBreaks("input", released, tightened)).toEqual([
        {
          path: "/anyOf/0/properties/note",
          rule: "input-required-property-added",
        },
      ]);
    });

    test("still sees a requirement the alternatives add to a listing that required neither", () => {
      const neither = objectSchema(
        {
          document_id: stringSchema,
          entity_id: stringSchema,
          name: stringSchema,
        },
        ["name"],
      );

      expect(schemaBreaks("input", neither, renamed)).toEqual([
        {
          path: "/anyOf/0/properties/document_id",
          rule: "input-required-property-added",
        },
      ]);
    });

    test("reads an output's requirement beside its branches as kept", () => {
      const branched = (required: string[]) => ({
        ...objectSchema({ id: stringSchema, kind: stringSchema }, required),
        oneOf: [{ required: ["kind"] }, { required: ["id"] }],
      });

      expect(
        schemaBreaks("output", branched(["id", "kind"]), branched(["kind"])),
      ).toEqual([
        {
          path: "/oneOf/0/properties/id",
          rule: "output-required-property-relaxed",
        },
      ]);
    });

    test("refuses properties stated both beside and inside a branch", () => {
      const restated = {
        ...renamed,
        anyOf: [
          {
            required: ["document_id"],
            properties: { document_id: stringSchema },
          },
          { required: ["entity_id"] },
        ],
      };

      expect(schemaBreaks("input", released, restated)).toEqual([
        {
          path: "/properties",
          rule: "unsupported-schema-keyword-changed",
        },
      ]);
    });

    test("still sees a changed property under the alternatives", () => {
      const retyped = {
        ...renamed,
        properties: { ...renamed.properties, document_id: numberSchema },
      };

      expect(schemaBreaks("input", released, retyped)).toEqual([
        {
          path: "/anyOf/0/properties/document_id/type",
          rule: "input-constraint-tightened",
        },
      ]);
    });
  });
});

describe("an output node that fits one released alternative", () => {
  const nullableObject = {
    type: ["object", "null"],
    additionalProperties: true,
  };
  const released = { anyOf: [nullableObject, { type: "null" }] };

  test("produces only values the released alternative promised", () => {
    expect(schemaBreaks("output", released, nullableObject)).toEqual([]);
  });

  test("still breaks when it adds a type no released alternative had", () => {
    expect(
      schemaBreaks("output", released, {
        ...nullableObject,
        type: ["object", "null", "string"],
      }),
    ).toEqual([{ path: "/anyOf/0/type", rule: "output-type-changed" }]);
  });

  test("still breaks when its properties differ from the alternative", () => {
    const branch = {
      type: ["object", "null"],
      properties: { title: stringSchema },
    };
    expect(
      schemaBreaks(
        "output",
        { anyOf: [branch, { type: "null" }] },
        { ...branch, properties: { title: numberSchema } },
      ),
    ).toEqual([
      { path: "/anyOf/0/type", rule: "output-type-changed" },
      { path: "/anyOf/0/properties/title/type", rule: "output-type-changed" },
    ]);
  });

  test("still breaks when it closes an object the alternative left open", () => {
    expect(
      schemaBreaks("output", released, {
        ...nullableObject,
        additionalProperties: false,
      }),
    ).toEqual([
      { path: "/anyOf/0/type", rule: "output-type-changed" },
      { path: "/anyOf/0/additionalProperties", rule: "output-object-closed" },
      { path: "/anyOf/1/additionalProperties", rule: "output-object-closed" },
    ]);
  });

  // A consumer of `oneOf` refuses a value two branches match, and `null`
  // matches both of these.
  test("still breaks against a released oneOf", () => {
    expect(
      schemaBreaks(
        "output",
        { oneOf: [nullableObject, { type: "null" }] },
        nullableObject,
      ),
    ).toEqual([
      { path: "/oneOf/0/type", rule: "output-type-changed" },
      { path: "", rule: "output-union-changed" },
    ]);
  });

  test("still breaks when it drops a constraint stated beside the alternatives", () => {
    expect(
      schemaBreaks(
        "output",
        {
          properties: { title: stringSchema },
          required: ["title"],
          ...released,
        },
        nullableObject,
      ),
    ).toEqual([
      { path: "/anyOf/0/type", rule: "output-type-changed" },
      { path: "/anyOf/0/properties/title", rule: "output-property-removed" },
      { path: "/anyOf/1/properties/title", rule: "output-property-removed" },
    ]);
  });

  test("an input that drops a released alternative still tightens", () => {
    expect(
      schemaBreaks(
        "input",
        { anyOf: [stringSchema, numberSchema] },
        stringSchema,
      ),
    ).toEqual([{ path: "/anyOf/1/type", rule: "input-constraint-tightened" }]);
  });
});

describe("schema references", () => {
  const treeSchema = (definition: string, label: unknown) => {
    const key = definition.replaceAll("~", "~0").replaceAll("/", "~1");
    const node = { $ref: `#/$defs/${key}` };
    return {
      ...objectSchema({ root: node }),
      $defs: {
        [definition]: objectSchema({
          children: { type: "array", items: node },
          label,
        }),
      },
    };
  };

  test("follows changed recursive definitions through unchanged references", () => {
    const previous = treeSchema("node", stringSchema);
    const current = treeSchema("node", numberSchema);

    expect(schemaBreaks("output", previous, current)).toEqual([
      {
        path: "/$defs/node/properties/label/type",
        rule: "output-type-changed",
      },
    ]);
  });

  test("allows renamed reference targets that still describe the same recursive tree", () => {
    expect(
      schemaBreaks(
        "output",
        treeSchema("a/b~c", stringSchema),
        treeSchema("node", stringSchema),
      ),
    ).toEqual([]);
  });

  test("follows references into draft-07 definitions", () => {
    const previous = {
      definitions: { mixin: stringSchema },
      $ref: "#/definitions/mixin",
    };
    const current = {
      definitions: { mixin: numberSchema },
      $ref: "#/definitions/mixin",
    };

    expect(schemaBreaks("input", previous, current)).toEqual([
      { path: "/definitions/mixin/type", rule: "input-constraint-tightened" },
    ]);
  });
});

describe("schema structure and output constraints", () => {
  test("rejects changes to unsupported structural keywords", () => {
    const previous = { allOf: [stringSchema] };
    const current = { allOf: [stringSchema, { minLength: 2 }] };

    expect(schemaBreaks("input", previous, current)).toEqual([
      { path: "/allOf", rule: "unsupported-schema-keyword-changed" },
    ]);
  });

  test("compares the value schema of a map", () => {
    const previous = { type: "object", additionalProperties: stringSchema };
    const current = { type: "object", additionalProperties: numberSchema };

    expect(schemaBreaks("output", previous, current)).toEqual([
      { path: "/additionalProperties/type", rule: "output-type-changed" },
    ]);
  });

  test("reports output constraints removed or relaxed", () => {
    const previous = { ...stringSchema, pattern: "^s", maxLength: 10 };
    const relaxed = { ...stringSchema, maxLength: 20 };
    const tightened = { ...previous, maxLength: 5 };

    expect(schemaBreaks("output", previous, relaxed)).toEqual([
      { path: "/maxLength", rule: "output-constraint-relaxed" },
      { path: "/pattern", rule: "output-constraint-relaxed" },
    ]);
    expect(schemaBreaks("output", previous, tightened)).toEqual([]);
  });
});

describe("agent input normalization compatibility", () => {
  const keyword = "x-stella-agent-input";
  const extensionPath = `/${keyword}`;
  const admittedPath = `${extensionPath}/country/admitted`;
  const field = (normalization: unknown) => ({
    ...stringSchema,
    [keyword]: normalization,
  });
  const country = (admitted: string[]) => ({
    kind: "country",
    country: { spelling: "alpha-2", tool: "check_counterparty", admitted },
  });
  const released = field(country(["CZ", "SK"]));
  const expanded = field(country(["GB", "SK", "CZ"]));

  test("accepts additive input hints and rejects removing a released country", () => {
    expect(schemaBreaks("input", released, expanded)).toEqual([]);
    expect(schemaBreaks("input", expanded, released)).toEqual([
      { path: admittedPath, rule: "input-constraint-tightened" },
    ]);
    expect(
      schemaBreaks("input", released, field(country(["CZ", "GB"]))),
    ).toEqual([{ path: admittedPath, rule: "input-constraint-tightened" }]);
  });

  test("mirrors the country hint relation for outputs", () => {
    expect(schemaBreaks("output", expanded, released)).toEqual([]);
    expect(schemaBreaks("output", released, expanded)).toEqual([
      { path: admittedPath, rule: "output-constraint-relaxed" },
    ]);
  });

  test("keeps unchanged hint sets compatible regardless of order", () => {
    const reordered = field(country(["SK", "CZ"]));
    expect(schemaBreaks("input", released, reordered)).toEqual([]);
    expect(schemaBreaks("output", released, reordered)).toEqual([]);
  });

  test("rejects unknown keys inside the extension and the country settings", () => {
    const cases = [
      { ...country(["CZ", "SK", "GB"]), futureMode: "convert" },
      {
        ...country(["CZ", "SK", "GB"]),
        country: {
          ...country(["CZ", "SK", "GB"]).country,
          aliasPolicy: "strict",
        },
      },
    ];
    for (const normalization of cases) {
      expect(schemaBreaks("input", released, field(normalization))).toEqual([
        { path: extensionPath, rule: "unsupported-schema-keyword-changed" },
      ]);
      expect(schemaBreaks("output", field(normalization), released)).toEqual([
        { path: extensionPath, rule: "unsupported-schema-keyword-changed" },
      ]);
    }
  });

  test("rejects changes to the interpreter and its options in either direction", () => {
    const cases = [
      [{ kind: "boolean" }, { kind: "enum" }],
      [
        { kind: "date", bound: "start" },
        { kind: "date", bound: "end" },
      ],
      [{ kind: "number", range: "clamp" }, { kind: "number" }],
      [
        { kind: "date", locale: "en-GB" },
        { kind: "date", locale: "cs-CZ" },
      ],
      [
        { kind: "date", invalidValueDisposition: "handler-owned" },
        { kind: "date" },
      ],
      [
        country(["GB"]),
        {
          kind: "country",
          country: {
            spelling: "alpha-3",
            tool: "check_counterparty",
            admitted: ["GBR"],
          },
        },
      ],
      [
        country(["GB"]),
        {
          kind: "country",
          country: {
            spelling: "alpha-2",
            tool: "lookup_business_registry",
            admitted: ["GB"],
          },
        },
      ],
    ];
    for (const [previous, current] of cases) {
      for (const direction of ["input", "output"] as const) {
        expect(
          schemaBreaks(direction, field(previous), field(current)),
        ).toEqual([
          { path: extensionPath, rule: "unsupported-schema-keyword-changed" },
        ]);
      }
    }
  });
});

describe("opaque cursor bounds", () => {
  const marker = "x-stella-opaque-cursor";
  const previous = { type: "string", maxLength: 1000 };

  test("a marked string cursor's shorter bound is its own rule", () => {
    expect(
      schemaBreaks("input", previous, {
        type: "string",
        maxLength: 512,
        [marker]: true,
      }),
    ).toEqual([{ path: "/maxLength", rule: "input-opaque-cursor-shortened" }]);
  });

  test("a marker on a union never reaches its string branch", () => {
    const branched = schemaBreaks("input", previous, {
      [marker]: true,
      anyOf: [{ type: "string", maxLength: 512 }, numberSchema],
    });
    expect(branched.map(({ rule }) => rule)).toContain(
      "input-constraint-tightened",
    );
    expect(branched.map(({ rule }) => rule)).not.toContain(
      "input-opaque-cursor-shortened",
    );
    const nullable = schemaBreaks(
      "input",
      { anyOf: [previous, { type: "null" }] },
      { type: ["string", "null"], maxLength: 512, [marker]: true },
    );
    expect(nullable.map(({ rule }) => rule)).toContain(
      "input-constraint-tightened",
    );
    expect(nullable.map(({ rule }) => rule)).not.toContain(
      "input-opaque-cursor-shortened",
    );
  });
});

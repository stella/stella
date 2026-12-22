import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import {
  MCP_TOOL_NAME_MAX_LENGTH as SHARED_MCP_TOOL_NAME_MAX_LENGTH,
  MCP_TOOL_NAME_PATTERN,
} from "../../api-contract/src/mcp-tool-name.ts";
import { readCapabilityCatalog } from "./capability-catalog-data.js";
import { parseCapabilityCatalog } from "./capability-catalog-load.js";
import { buildCliRouteTree } from "./generate-capability-tree.js";
import { CLI_SUPPORTED_API_PROTOCOLS } from "./generated/api-contract.js";
import {
  MCP_CAPABILITY_EXECUTORS,
  MCP_HTTP_PATH,
  MCP_TOOL_NAME_MAX_LENGTH,
  MCP_TOOL_NAME_PATTERN_FLAGS,
  MCP_TOOL_NAME_PATTERN_SOURCE,
} from "./generated/mcp-contract.js";
import { generatedRouteMap } from "./generated/route-map.js";
import { generatedToolAnnotations } from "./generated/tool-annotations.js";
import { validateAgainstSchema } from "./json-schema-validate.js";
import {
  MAX_ENUM,
  MAX_LISTING_BYTES,
  MAX_PROPS,
  MAX_SCHEMA_DEPTH,
  MAX_TOOL_TITLE_CHARS,
  MAX_TOOLS,
  validateFetchedToolsList,
} from "./registry-trust.js";
import type { RouteNode } from "./route-types.js";

type ToolEntry = Record<string, unknown>;

const validTool = (over: Partial<ToolEntry> = {}): ToolEntry => ({
  name: "list_matters",
  description: "List matters",
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
  ...over,
});

const body = (tools: readonly unknown[]): string =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools } });

describe("validateFetchedToolsList: rule 1 (interpreted, no eval)", () => {
  test("hostile input is walked as data and never throws", () => {
    // A schema carrying keyword-shaped strings is treated as plain data; the
    // interpreted walker neither compiles nor executes any of it.
    const tool = validTool({
      inputSchema: {
        type: "object",
        properties: {
          x: { type: "string", pattern: ".*" },
        },
      },
    });
    const result = validateFetchedToolsList(body([tool]));
    expect(result.ok).toBe(true);
  });
});

describe("validateFetchedToolsList: rule 2 (meta-schema)", () => {
  test("the shipped name rule is derived from the shared contract", () => {
    expect(MCP_TOOL_NAME_MAX_LENGTH).toBe(SHARED_MCP_TOOL_NAME_MAX_LENGTH);
    expect(MCP_TOOL_NAME_PATTERN.source).toBe(MCP_TOOL_NAME_PATTERN_SOURCE);
    expect(MCP_TOOL_NAME_PATTERN.flags).toBe(MCP_TOOL_NAME_PATTERN_FLAGS);
  });

  test("a well-formed body validates and carries a sha256 hash", () => {
    const raw = body([validTool()]);
    const result = validateFetchedToolsList(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.listings).toHaveLength(1);
      expect(result.listings.at(0)?.name).toBe("list_matters");
      expect(result.toolsListHash).toMatch(/^[0-9a-f]{64}$/u);
    }
  });

  test("hyphenated skill names and maximum-length skill slugs remain in the fetched listing", () => {
    const slug = `compare-${"a".repeat(56)}`;
    expect(slug).toHaveLength(64);
    const names = ["list_matters", "skill__compare-default", `skill__${slug}`];
    expect(names.at(-1)).toHaveLength(MCP_TOOL_NAME_MAX_LENGTH);
    const result = validateFetchedToolsList(
      body(names.map((name) => validTool({ name }))),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.listings.map(({ name }) => name)).toEqual(names);
    }
  });

  const invalidNames = [
    "List",
    "skill__compare default",
    "../tool",
    "1tool",
    `a${"b".repeat(MCP_TOOL_NAME_MAX_LENGTH)}`,
  ];

  for (const name of invalidNames) {
    test(`invalid tool name ${name} rejects the whole fetched listing`, () => {
      expect(
        validateFetchedToolsList(body([validTool(), validTool({ name })])),
      ).toEqual({
        ok: false,
        violation: `tool name is invalid: ${name}`,
      });
    });
  }

  test("feature access tool identities accept the same hyphenated maximum-length names", () => {
    const names = [
      "skill__compare-default",
      `skill__compare-${"a".repeat(56)}`,
    ];
    const result = validateFetchedToolsList(
      JSON.stringify({
        tools: [validTool()],
        _meta: { featureAccess: { capabilities: [], tools: names } },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.featureAccess?.tools).toEqual(names);
    }
  });

  for (const name of invalidNames) {
    test(`invalid feature access tool ${name} rejects the whole fetched listing`, () => {
      expect(
        validateFetchedToolsList(
          JSON.stringify({
            tools: [validTool()],
            _meta: {
              featureAccess: {
                capabilities: [],
                tools: ["list_matters", name],
              },
            },
          }),
        ),
      ).toEqual({
        ok: false,
        violation: "feature access snapshot is invalid",
      });
    });
  }

  test("a non-string description is rejected", () => {
    expect(
      validateFetchedToolsList(body([validTool({ description: 7 })])).ok,
    ).toBe(false);
  });

  test("a non-object inputSchema is rejected", () => {
    expect(
      validateFetchedToolsList(body([validTool({ inputSchema: "nope" })])).ok,
    ).toBe(false);
  });

  test("an inputSchema.type other than object is rejected", () => {
    const tool = validTool({
      inputSchema: { type: "array", properties: {} },
    });
    expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
  });

  test("an inputSchema without a properties object is rejected", () => {
    const tool = validTool({ inputSchema: { type: "object" } });
    expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
  });

  test("an unknown annotation key is rejected", () => {
    const tool = validTool({ annotations: { evilHint: true } });
    expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
  });

  test("a non-boolean annotation hint is rejected", () => {
    const tool = validTool({ annotations: { readOnlyHint: "yes" } });
    expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
  });

  test("a string title annotation is accepted and projected", () => {
    const tool = validTool({
      annotations: { title: "List matters", readOnlyHint: true },
    });
    const result = validateFetchedToolsList(body([tool]));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.listings[0]?.annotations?.title).toBe("List matters");
    }
  });

  test("a non-string or over-cap title annotation is rejected", () => {
    const nonString = validTool({ annotations: { title: true } });
    expect(validateFetchedToolsList(body([nonString])).ok).toBe(false);
    const overCap = validTool({
      annotations: { title: "x".repeat(MAX_TOOL_TITLE_CHARS + 1) },
    });
    expect(validateFetchedToolsList(body([overCap])).ok).toBe(false);
  });

  test("invalid schema regex patterns are rejected at the trust boundary", () => {
    const invalidPatterns = [
      { type: "string", pattern: "[" },
      {
        type: "object",
        properties: {},
        patternProperties: { "(?": { type: "string" } },
      },
      { type: "RegExp", source: "[" },
    ];

    for (const child of invalidPatterns) {
      const tool = validTool({
        inputSchema: {
          type: "object",
          properties: { value: child },
        },
      });
      expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
    }
  });

  test("schema constraints cannot hide inside applicator branches", () => {
    const applicators = ["anyOf", "allOf", "oneOf"];
    for (const keyword of applicators) {
      const tool = validTool({
        inputSchema: {
          type: "object",
          properties: {
            value: { [keyword]: [{ type: "string", pattern: "[" }] },
          },
        },
      });
      expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
    }
  });

  test("unsupported tuple array schemas fail closed", () => {
    const unsupportedTuples = [
      {
        schema: { prefixItems: [{ type: "string" }, { type: "integer" }] },
        violation: "prefixItems tuple schemas are unsupported",
      },
      {
        schema: { items: [{ type: "string" }, { type: "integer" }] },
        violation: "array-valued items tuple schemas are unsupported",
      },
    ];

    for (const { schema, violation } of unsupportedTuples) {
      const tool = validTool({
        inputSchema: {
          type: "object",
          properties: { value: { type: "array", ...schema } },
        },
      });

      expect(validateFetchedToolsList(body([tool]))).toEqual({
        ok: false,
        violation: `tool list_matters: ${violation}`,
      });
    }
  });

  test("unimplemented structural schema keywords fail closed", () => {
    const unsupportedKeywords = [
      ["$defs", { child: { type: "string" } }],
      ["$ref", "#/definitions/child"],
      ["contains", { const: "sentinel" }],
      ["definitions", { child: { type: "string" } }],
      ["dependencies", { mode: ["value"] }],
      ["dependentRequired", { mode: ["value"] }],
      ["dependentSchemas", { mode: { required: ["value"] } }],
      ["else", { required: ["fallback"] }],
      ["if", { required: ["mode"] }],
      ["not", { const: "forbidden" }],
      ["propertyNames", { pattern: "^safe-" }],
      ["then", { required: ["value"] }],
      ["unevaluatedItems", { type: "string" }],
      ["unevaluatedProperties", false],
    ] as const;

    for (const [keyword, constraint] of unsupportedKeywords) {
      const tool = validTool({
        inputSchema: {
          type: "object",
          properties: { value: { [keyword]: constraint } },
        },
      });

      expect(validateFetchedToolsList(body([tool]))).toEqual({
        ok: false,
        violation: `tool list_matters: ${keyword} schema constraints are unsupported`,
      });
    }
  });

  test("vendor annotations remain opaque at every schema position", () => {
    for (const keyword of [
      "x-stella-agent-input",
      "x-ai-input",
      "x-vendor-future",
    ]) {
      const inputSchema = {
        type: "object",
        properties: {
          value: {
            type: "string",
            [keyword]: {
              $ref: "https://example.invalid",
              futureConstraint: true,
            },
          },
        },
      };
      const result = validateFetchedToolsList(
        body([validTool({ inputSchema })]),
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.listings.at(0)?.inputSchema).toEqual(inputSchema);
      }
    }
  });

  test("opaque vendor annotations retain the schema size and nesting bounds", () => {
    let annotation: unknown = "value";
    for (let index = 0; index <= MAX_SCHEMA_DEPTH; index += 1) {
      annotation = { child: annotation };
    }
    for (const value of [annotation, "x".repeat(64 * 1024)]) {
      expect(
        validateFetchedToolsList(
          body([
            validTool({
              inputSchema: {
                type: "object",
                properties: {},
                "x-vendor": value,
              },
            }),
          ]),
        ).ok,
      ).toBe(false);
    }
  });

  test("unknown schema vocabulary fails closed by default", () => {
    const tool = validTool({
      inputSchema: {
        type: "object",
        properties: { value: { futureConstraint: true } },
      },
    });

    expect(validateFetchedToolsList(body([tool]))).toEqual({
      ok: false,
      violation:
        "tool list_matters: futureConstraint schema constraints are unsupported",
    });
  });

  test("unsupported subschema shapes fail closed in every traversed container", () => {
    const invalidChildren = [
      { anyOf: [true] },
      { allOf: ["not-a-schema"] },
      { properties: { child: 42 } },
      { properties: [] },
      { patternProperties: { ".*": "not-a-schema" } },
      { patternProperties: [] },
      { additionalProperties: "not-a-schema" },
      { items: null },
      { $defs: { child: false } },
    ];

    for (const child of invalidChildren) {
      const tool = validTool({
        inputSchema: {
          type: "object",
          properties: { value: child },
        },
      });
      expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
    }
  });

  test("serialized RegExp flags are validated with their source", () => {
    const valid = validTool({
      inputSchema: {
        type: "object",
        properties: {
          value: { type: "RegExp", source: "^[a-f]+$", flags: "iu" },
        },
      },
    });
    const invalid = validTool({
      inputSchema: {
        type: "object",
        properties: {
          value: { type: "RegExp", source: "^[a-f]+$", flags: "x" },
        },
      },
    });

    expect(validateFetchedToolsList(body([valid])).ok).toBe(true);
    expect(validateFetchedToolsList(body([invalid])).ok).toBe(false);
  });
});

describe("validateFetchedToolsList: rule 3 (size/depth caps)", () => {
  test("a body larger than MAX_LISTING_BYTES is rejected", () => {
    const huge = validTool({ description: "x".repeat(MAX_LISTING_BYTES + 10) });
    const raw = body([huge]);
    expect(raw.length).toBeGreaterThan(MAX_LISTING_BYTES);
    expect(validateFetchedToolsList(raw).ok).toBe(false);
  });

  test("more than MAX_TOOLS entries is rejected", () => {
    const tools = Array.from({ length: MAX_TOOLS + 1 }, (_unused, index) =>
      validTool({ name: `tool_${index}` }),
    );
    expect(validateFetchedToolsList(body(tools)).ok).toBe(false);
  });

  test("an inputSchema nested beyond MAX_SCHEMA_DEPTH is rejected", () => {
    let nested: Record<string, unknown> = { type: "string" };
    // inputSchema itself is depth 1; wrap MAX_SCHEMA_DEPTH + 1 property levels
    // so the deepest node lands at depth MAX_SCHEMA_DEPTH + 2 (beyond the cap).
    for (let level = 0; level < MAX_SCHEMA_DEPTH + 1; level += 1) {
      nested = { type: "object", properties: { child: nested } };
    }
    expect(
      validateFetchedToolsList(body([validTool({ inputSchema: nested })])).ok,
    ).toBe(false);
  });

  test("a single inputSchema larger than MAX_TOOL_SCHEMA_BYTES is rejected", () => {
    const properties: Record<string, unknown> = {};
    for (let index = 0; index < 90; index += 1) {
      properties[`p_${index}`] = {
        type: "string",
        description: "d".repeat(1000),
      };
    }
    const tool = validTool({ inputSchema: { type: "object", properties } });
    expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
  });

  test("an enum larger than MAX_ENUM is rejected", () => {
    const tool = validTool({
      inputSchema: {
        type: "object",
        properties: {
          choice: {
            type: "string",
            enum: Array.from({ length: MAX_ENUM + 1 }, (_u, i) => `v${i}`),
          },
        },
      },
    });
    expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
  });

  test("a properties object larger than MAX_PROPS is rejected", () => {
    const properties: Record<string, unknown> = {};
    for (let index = 0; index <= MAX_PROPS; index += 1) {
      properties[`p_${index}`] = { type: "string" };
    }
    const tool = validTool({ inputSchema: { type: "object", properties } });
    expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
  });
});

describe("validateFetchedToolsList: rule 4 (no executable content)", () => {
  test("a non-JSON body is rejected", () => {
    expect(validateFetchedToolsList("<html>not json</html>").ok).toBe(false);
  });

  test("a $ref with a URI scheme is rejected", () => {
    const tool = validTool({
      inputSchema: {
        type: "object",
        properties: { x: { $ref: "https://evil.example/schema.json" } },
      },
    });
    expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
  });

  test("a local #/ $ref is rejected until the interpreter resolves it", () => {
    const tool = validTool({
      inputSchema: {
        type: "object",
        properties: { x: { $ref: "#/definitions/y" } },
      },
    });
    expect(validateFetchedToolsList(body([tool])).ok).toBe(false);
  });
});

describe("validateFetchedToolsList: the committed registry clears every cap", () => {
  // The runtime path validates a live `tools/list` before it can drive commands.
  // The baked-in snapshot is what the first-party server serves, so it MUST pass
  // the trust boundary; otherwise the CLI would reject the real registry and fall
  // back to the built-in tree on every refresh. This is the guard that keeps the
  // depth/enum/size caps at or above the shipped registry's actual bounds.
  test("the committed registry snapshot validates through the trust boundary", async () => {
    const snapshotUrl = new URL(
      "generated/registry-snapshot.json",
      import.meta.url,
    );
    const tools = await Bun.file(snapshotUrl).json();
    expect(validateFetchedToolsList(body(tools)).ok).toBe(true);
  });

  test("the installed registry accepts exact playbook version pins and rejects ambiguous ideals", async () => {
    const tools: unknown = await Bun.file(
      new URL("generated/registry-snapshot.json", import.meta.url),
    ).json();
    if (!Array.isArray(tools)) {
      throw new TypeError("Expected the tool registry");
    }
    const result = validateFetchedToolsList(body(tools));
    if (!result.ok) {
      throw new TypeError(result.violation);
    }
    const tool = result.listings.find(({ name }) => name === "save_playbook");
    if (!tool) {
      throw new TypeError("Expected save_playbook");
    }
    const accepts = (ideal: unknown) =>
      validateAgainstSchema(tool.inputSchema, {
        name: "Library terms",
        positions: [
          {
            mode: "graded",
            issue: "Notice",
            severity: "high",
            tiers: { acceptable: [{ text: "Use written notice" }], ideal },
          },
        ],
      }).valid;
    const link = {
      source: "clause",
      clause_id: "0c7a3f52-1b6e-4d8a-b2c4-9e5f7a1d3b68",
    };
    expect(accepts("Ten days")).toBe(true);
    expect(accepts(link)).toBe(true);
    expect(accepts({ ...link, clause_version: 3 })).toBe(true);
    expect(accepts({ source: "clear" })).toBe(true);
    for (const version of [0, 1.25, "3", 2_147_483_648]) {
      expect(accepts({ ...link, clause_version: version })).toBe(false);
    }
    expect(accepts({ ...link, source: "clear" })).toBe(false);
  });
});

// timeout: registry export has a 25-second deadline.
test("every curated command binding matches the current server registry and protocol", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stella-live-registry-"));
  const projectionPath = path.join(directory, "registry.json");
  try {
    const exporter = Bun.spawn(
      [
        process.execPath,
        "scripts/export-mcp-tool-registry.ts",
        `--projection-output=${projectionPath}`,
      ],
      {
        cwd: fileURLToPath(new URL("../../../apps/api/", import.meta.url)),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 25_000,
      },
    );
    const [exitCode, stderr] = await Promise.all([
      exporter.exited,
      new Response(exporter.stderr).text(),
      new Response(exporter.stdout).text(),
    ]);
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({
      exitCode: 0,
      stderr: "",
    });
    const projection: unknown = await Bun.file(projectionPath).json();
    const metadata = v.parse(
      v.object({
        httpPath: v.string(),
        contract: v.object({ protocol: v.number() }),
      }),
      projection,
    );
    const result = validateFetchedToolsList(JSON.stringify(projection));
    expect(result.ok ? { ok: true } : result).toEqual({ ok: true });
    if (!result.ok) {
      throw new TypeError(result.violation);
    }
    expect(metadata.httpPath).toBe(MCP_HTTP_PATH);
    expect(
      CLI_SUPPORTED_API_PROTOCOLS.some(
        (protocol) => protocol === metadata.contract.protocol,
      ),
    ).toBe(true);
    const liveTools = new Map(result.listings.map((tool) => [tool.name, tool]));
    const entries = parseCapabilityCatalog(readCapabilityCatalog());
    if (entries === null) {
      throw new TypeError("Expected capability catalogue");
    }
    const currentTree = buildCliRouteTree({
      listings: result.listings,
      entries,
      annotations: generatedToolAnnotations,
    }).tree;
    const capabilitySchemas = new Map<string, Record<string, unknown>>();
    const collectCapabilities = (node: RouteNode): void => {
      switch (node.kind) {
        case "route":
          for (const child of Object.values(node.children)) {
            collectCapabilities(child);
          }
          return;
        case "capability-leaf":
          capabilitySchemas.set(node.spec.capabilityId, node.spec.inputSchema);
          return;
        case "leaf":
          return;
        default:
          node satisfies never;
          throw new TypeError("Unexpected command node");
      }
    };
    collectCapabilities(currentTree);
    let checked = 0;
    const check = (node: RouteNode): void => {
      switch (node.kind) {
        case "route":
          for (const child of Object.values(node.children)) {
            check(child);
          }
          return;
        case "leaf": {
          const tool = liveTools.get(node.spec.toolName);
          expect(tool, node.spec.commandPath.join(" ")).toBeDefined();
          if (tool === undefined) {
            throw new TypeError(`Missing live tool ${node.spec.toolName}`);
          }
          expect(node.spec.inputSchema, node.spec.toolName).toEqual(
            tool.inputSchema,
          );
          checked += 1;
          return;
        }
        case "capability-leaf": {
          expect(
            liveTools.has(MCP_CAPABILITY_EXECUTORS[node.spec.access]),
            node.spec.capabilityId,
          ).toBe(true);
          const schema = capabilitySchemas.get(node.spec.capabilityId);
          expect(schema, node.spec.capabilityId).toBeDefined();
          if (schema === undefined) {
            throw new TypeError(
              `Missing capability schema ${node.spec.capabilityId}`,
            );
          }
          expect(node.spec.inputSchema, node.spec.capabilityId).toEqual(schema);
          checked += 1;
          return;
        }
        default:
          node satisfies never;
          throw new TypeError("Unexpected command node");
      }
    };
    check(generatedRouteMap);
    expect(checked).toBeGreaterThan(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

test("caller feature denials retain valid decisions and reject malformed or contradictory evidence", () => {
  const featureAccess = {
    tools: ["list_matters"],
    capabilities: ["lists.list"],
    disabled: {
      tools: ["list_time_entries"],
      capabilities: ["lists.verifications.get"],
    },
  };
  const envelope = (snapshot: unknown) =>
    JSON.stringify({
      tools: [validTool()],
      _meta: { featureAccess: snapshot },
    });
  const valid = validateFetchedToolsList(envelope(featureAccess));
  expect(valid.ok).toBe(true);
  if (valid.ok) {
    expect(valid.featureAccess).toEqual(featureAccess);
  }
  for (const disabled of [
    { tools: ["contains spaces"], capabilities: [] },
    { tools: [], capabilities: [""] },
    { tools: [], capabilities: ["x".repeat(257)] },
    {
      tools: Array.from({ length: MAX_TOOLS + 1 }, () => "list_time_entries"),
      capabilities: [],
    },
    {
      tools: [],
      capabilities: Array.from(
        { length: 10_001 },
        () => "lists.verifications.get",
      ),
    },
    { tools: "list_time_entries", capabilities: [] },
    { tools: [] },
    null,
  ]) {
    expect(
      validateFetchedToolsList(envelope({ ...featureAccess, disabled })),
    ).toEqual({ ok: false, violation: "feature access snapshot is invalid" });
  }
  for (const disabled of [
    { tools: ["list_matters"], capabilities: [] },
    { tools: [], capabilities: ["lists.list"] },
  ]) {
    expect(
      validateFetchedToolsList(envelope({ ...featureAccess, disabled })),
    ).toEqual({
      ok: false,
      violation: "feature access snapshot contains contradictory decisions",
    });
  }
});

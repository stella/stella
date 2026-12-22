/**
 * Census: one name per concept across the whole tool catalogue.
 *
 * A client learns this surface from `tools/list` alone and reuses what one
 * tool taught it on the next: the id it was handed, the name of a date range,
 * how a page continues. Each rule below holds one of those habits true for
 * every tool, so a new tool cannot introduce a second spelling of something
 * the surface already named.
 *
 * Where the catalogue does not yet meet a rule, the gap is an exact list in
 * the `exceptions` of `surface-vocabulary.json`: the list can only shrink,
 * and an entry that no longer applies fails until it is removed. The names
 * the rules hold the catalogue to are that file's `vocabulary`, which grows
 * with the surface. The rules themselves are the
 * functions of `surface-rules.ts`, which `surface-rules.test.ts` runs over a
 * tool that breaks each one.
 */

import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import {
  MCP_ALIAS_ARRAY_ITEMS,
  MCP_DEPRECATED_ALIASES,
  MCP_DEPRECATED_SINGLE_READS,
  MCP_RETIRED_KEYS,
  type McpDeprecatedAlias,
  resolveDeprecatedInputAliases,
} from "@stll/api-contract/mcp-deprecated-aliases";
import {
  MCP_LIST_DETAIL_INPUT,
  MCP_LIST_IDS_INPUT,
} from "@stll/api-contract/mcp-list-selection";

import {
  CHECK_COUNTERPARTY_PROJECTION,
  LIST_MATTERS_PROJECTION,
  LIST_TEMPLATES_PROJECTION,
  READ_CASE_LAW_DECISION_PROJECTION,
} from "@/api/lib/chat/projections";
import { fileDeliverySchema } from "@/api/lib/file-delivery/delivery";
import { adHocFileDeliveries } from "@/api/lib/file-delivery/identity";
import { FILE_DELIVERY_LEGACY_SHAPES } from "@/api/lib/file-delivery/output-aliases";
import { isRecord } from "@/api/lib/type-guards";
import { measureConnectTool } from "@/api/mcp/connect-tool-weights";
import { MCP_MODES } from "@/api/mcp/constants";
import { withDeprecatedOutputAliases } from "@/api/mcp/deprecated-aliases";
import { DYNAMIC_TOOL_FAMILY_POLICIES } from "@/api/mcp/gateway/dynamic-tool-policy";
import {
  resolveMcpToolOutputContract,
  toMcpTools,
} from "@/api/mcp/gateway/list-tools";
import { DEFAULT_MCP_CLI_ANNOTATIONS } from "@/api/mcp/static-cli-metadata";
import { listStaticMcpToolDefinitions } from "@/api/mcp/static-tool-definitions";
import {
  type GitRead,
  surfaceBaseRevision,
  surfaceFileAtBase,
} from "@/api/mcp/surface-base-revision";
import {
  echoedSubtreeGaps,
  inspectCapabilityInputs,
  inspectSurface,
  misnamedCapabilityInputs,
  misnamedCapabilityPagingInputs,
  misnamedOutputIds,
  misnamedPagingInputs,
  misnamedPagingOutputs,
  nonCalendarDateCapabilityInputs,
  nonCalendarDateInputs,
  nonIsoDateDescriptions,
  OPEN_OBJECT,
  openCapabilityInputObjects,
  type SchemaProperty,
  supersededInputs,
  type SurfaceTool,
  toolNameGaps,
  uniqueSorted,
} from "@/api/mcp/surface-rules";
import {
  activeVocabularyNames,
  echoLooserKey,
  parseSurfaceVocabulary,
  settledAwaitingFirstUse,
  SURFACE_ECHOES,
  SURFACE_EXCEPTIONS,
  SURFACE_VOCABULARY,
  SURFACE_VOCABULARY_PATH,
  surfaceExceptionGrowth,
  surfaceVocabularyGrowth,
  TOOL_SURFACE_PATHS,
  unusedVocabularyNames,
} from "@/api/mcp/surface-vocabulary";
import { isMcpToolVisibleTo } from "@/api/mcp/tool-visibility";
import {
  deriveMcpOutputSchema,
  mcpOutputSchemaSource,
} from "@/api/mcp/valibot-tool-definition";
import { repositoryCapabilityCatalog } from "@/api/tests/helpers/repository-capability-catalog";

/**
 * The wire, as a client lists it: the advanced audience carries every default
 * tool and the law audience its own `search`/`fetch`.
 */
const AUDIENCES = ["advanced", "law"] as const;

const wireTools = AUDIENCES.flatMap((mode) =>
  toMcpTools(listStaticMcpToolDefinitions(mode), { mode }),
);

/**
 * Each tool's output as its handler states it. The listing widens what lies
 * deep in a payload and publishes a value list as examples, so the keys and
 * values a result really carries are read from here.
 */
const exactOutputTools: SurfaceTool[] = AUDIENCES.flatMap((mode) =>
  listStaticMcpToolDefinitions(mode).flatMap(({ name }) => {
    const contract = resolveMcpToolOutputContract(name, mode);
    const outputSchema =
      contract === undefined
        ? undefined
        : mcpOutputSchemaSource(
            deriveMcpOutputSchema(contract.outputSchemaSource, {
              customSchemaProjection: "chat-string-ids",
            }),
          );
    return outputSchema === undefined ? [] : [{ name, outputSchema }];
  }),
);

const wireInputs = inspectSurface(wireTools, "inputSchema");
const wireOutputs = inspectSurface(wireTools, "outputSchema");
const exactOutputs = inspectSurface(exactOutputTools, "outputSchema");
const capabilities = inspectCapabilityInputs(repositoryCapabilityCatalog);

const exactlyStated = new Set(exactOutputTools.map(({ name }) => name));

/**
 * Where no rule can read. An output is read as its handler states it, and as
 * listed only for a tool whose handler states none.
 */
const unreadPlaces = uniqueSorted([
  ...wireInputs.blind,
  ...exactOutputs.blind,
  ...wireOutputs.blind.filter(
    (place) => !exactlyStated.has(place.split(/[. ]/u)[0] ?? ""),
  ),
  ...wireTools
    .filter(({ outputSchema }) => outputSchema === undefined)
    .map(({ name }) => `${name} (no output schema)`),
  // A capability's open request objects are counted per capability below.
  ...capabilities.blind.filter((place) => !place.endsWith(OPEN_OBJECT)),
]);

const collectWireProperties = (
  side: "inputSchema" | "outputSchema",
): SchemaProperty[] => {
  if (side === "inputSchema") {
    return wireInputs.properties;
  }
  // A key the listing folded away is still a key of the payload.
  const listed = new Set(wireOutputs.properties.map(({ path }) => path));
  return [
    ...wireOutputs.properties,
    ...exactOutputs.properties.filter(({ path }) => !listed.has(path)),
  ];
};

/** Where a deprecated name sits on the wire, in this file's path spelling. */
const aliasPath = ({ tool, within, old }: McpDeprecatedAlias): string =>
  [tool, ...within.filter((segment) => segment !== "[]"), old].join(".");

const deprecatedPaths = (side: McpDeprecatedAlias["side"]): Set<string> =>
  new Set([
    ...MCP_DEPRECATED_ALIASES.filter((alias) => alias.side === side).map(
      aliasPath,
    ),
    // A list tool's earlier id input, and the keys its one-record answer had.
    ...MCP_DEPRECATED_SINGLE_READS.flatMap((row) =>
      side === "input"
        ? [`${row.tool}.${row.old}`]
        : row.legacy.map(({ key }) => `${row.tool}.${key}`),
    ),
    // A key removed with nothing in its place, still declared for one release.
    ...MCP_RETIRED_KEYS.filter((row) => row.side === side).map(
      ({ tool, key }) => `${tool}.${key}`,
    ),
  ]);

const wireInputProperties = collectWireProperties("inputSchema");
const wireOutputProperties = collectWireProperties("outputSchema");
const deprecatedInputPaths = deprecatedPaths("input");
const deprecatedOutputPaths = deprecatedPaths("output");

/**
 * The surface every rule below reads: the wire without the names the alias
 * table keeps alive for one release. That table is the only way a retired
 * name stays listed, so a rule never needs an exception of its own for one.
 */
const isDeprecated = (paths: ReadonlySet<string>, path: string): boolean =>
  paths.has(path) ||
  // Everything under a retired key is retired with it.
  [...paths].some((retired) => path.startsWith(`${retired}.`));

const inputProperties: readonly SchemaProperty[] = wireInputProperties.filter(
  ({ path }) => !isDeprecated(deprecatedInputPaths, path),
);
const outputProperties: readonly SchemaProperty[] = wireOutputProperties.filter(
  ({ path }) => !isDeprecated(deprecatedOutputPaths, path),
);

// --- ids -----------------------------------------------------------------

const ID_INPUT_NAMES = SURFACE_VOCABULARY.idInputNames;

/** What the surface uses of each table a name may wait in for its first use. */
const USED_VOCABULARY = {
  idInputNames: new Set(inputProperties.map(({ name }) => name)),
  outputIdNames: new Set(outputProperties.map(({ name }) => name)),
  toolVerbs: new Set(
    wireTools.flatMap((tool) => tool.name.split("_").slice(0, 1)),
  ),
} as const;

const ID_NAME = /(?:^|_)ids?$/u;

// --- list tools ----------------------------------------------------------

/**
 * `list_*` tools that still read one item when handed its id. A list lists;
 * one item is a `read_*` call. Two intents behind one optional argument is how
 * a caller that fills every property turns a listing into a not-found.
 * Shrink only.
 */
const LIST_TOOLS_WITH_AN_ID_MODE: readonly string[] = [];

/** `list_time_entries` lists time entries, so its own id is `time_entry_id`. */
const ownIdNameOf = (listToolName: string): string => {
  const plural = listToolName.slice("list_".length);
  if (plural.endsWith("ies")) {
    return `${plural.slice(0, -"ies".length)}y_id`;
  }
  return `${plural.endsWith("s") ? plural.slice(0, -1) : plural}_id`;
};

// --- dates ---------------------------------------------------------------

/**
 * Each place a rule reads, by what the vocabulary says it means and by what
 * the exceptions still excuse. A place is listed in one of the two.
 */
const meantAndExcused = (
  meant: Readonly<Record<string, string>>,
  excused: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
  const both = Object.keys(meant).filter((key) => Object.hasOwn(excused, key));
  return both.length === 0
    ? { ...meant, ...excused }
    : panic(
        `${both.join(", ")} is both meant in the vocabulary and excused in the exceptions; keep the one that says why`,
      );
};

const DATE_INPUTS_THAT_ARE_NOT_A_CALENDAR_DATE = meantAndExcused(
  SURFACE_VOCABULARY.nonCalendarDateInputs,
  SURFACE_EXCEPTIONS.dateInputsThatAreNotACalendarDate,
);

// --- filters and paging --------------------------------------------------

const INPUT_NAME_EXCEPTIONS = SURFACE_EXCEPTIONS.inputNameExceptions;
const SEMANTIC_NAMES = SURFACE_VOCABULARY.semanticNames;
const capabilityInputs = capabilities.properties;

// --- output casing -------------------------------------------------------

/**
 * The one snake_case key a payload carries on purpose: the publisher link
 * that has passed the link rule, stated at connect time as the exception.
 */
const SNAKE_CASE_OUTPUT_KEY = "source_url";

/** Other spellings of that publisher link; a payload never carries them. */
const PUBLISHER_LINK_SYNONYMS: ReadonlySet<string> = new Set([
  "sourceUrl",
  "publisherUrl",
]);

const ECHOED_INPUT_SUBTREES = SURFACE_ECHOES;

/** Snake_case keys spelled as a value, and the ones still to be renamed. */
const SNAKE_CASE_OUTPUT_DEBT = Object.keys(
  meantAndExcused(
    SURFACE_VOCABULARY.valueSpelledOutputKeys,
    SURFACE_EXCEPTIONS.snakeCaseOutputDebt,
  ),
).toSorted();

const isInsideEchoedInput = (path: string): boolean =>
  Object.keys(ECHOED_INPUT_SUBTREES).some(
    (subtree) => path === subtree || path.startsWith(`${subtree}.`),
  );

// --- connect budget ------------------------------------------------------

/**
 * What a model is handed when a client connects to the default audience: the
 * tools it can call, at the weight the shared estimator gives them. The
 * ceilings are today's measurements and only move down; the targets are where
 * the surface is headed, so the distance stays visible in one place.
 * The FileDelivery change took the tool count from 77 to 80 and the
 * estimate from 56,550 to 59,670 tokens: its three new tools
 * (compare_documents_download, reformat_into_template_download,
 * read_file_delivery_text) and its new inputs on existing tools. The
 * registry lookup changes merged after it bring the estimate to 59,690
 * tokens. The Czech energy licence register on lookup_business_registry,
 * with its holder and facility filters, adds 563.
 */
const {
  modelVisibleTools: MODEL_VISIBLE_TOOL_CEILING,
  modelVisibleTokens: MODEL_VISIBLE_TOKEN_CEILING,
} = SURFACE_EXCEPTIONS.connectBudgetCeilings;
const MODEL_VISIBLE_TOOL_TARGET = 45;
const MODEL_VISIBLE_TOKEN_TARGET = 25_000;

/**
 * The tools whose listed output schema stops above a renamed key, with the
 * schema their payload is validated against. An alias row for one of them is
 * checked here, so a mistyped `within` fails instead of matching nothing.
 */
const PAYLOAD_SCHEMAS_THE_WIRE_LEAVES_OPEN: Readonly<Record<string, unknown>> =
  {
    check_counterparty: CHECK_COUNTERPARTY_PROJECTION,
    list_matters: LIST_MATTERS_PROJECTION,
    list_templates: LIST_TEMPLATES_PROJECTION,
    read_case_law_decision: READ_CASE_LAW_DECISION_PROJECTION,
  };

/** The entry maps a path reaches inside a payload schema, through wrappers and branches. */
const payloadEntriesAt = (
  schema: unknown,
  path: readonly string[],
): Record<string, unknown>[] => {
  if (!isRecord(schema)) {
    return [];
  }
  if (isRecord(schema["wrapped"])) {
    return payloadEntriesAt(schema["wrapped"], path);
  }
  if (Array.isArray(schema["options"])) {
    return schema["options"].flatMap((option: unknown) =>
      payloadEntriesAt(option, path),
    );
  }
  const [segment, ...rest] = path;
  const entries = schema["entries"];
  if (segment === undefined) {
    return isRecord(entries) ? [entries] : [];
  }
  if (segment === "[]") {
    return payloadEntriesAt(schema["item"], rest);
  }
  return isRecord(entries) ? payloadEntriesAt(entries[segment], rest) : [];
};

/**
 * Where a row's object lies in the payload: an earlier one-record answer's
 * root key copied from a detail field is read at that field.
 */
const payloadPathOf = (alias: McpDeprecatedAlias): readonly string[] => {
  const [root, ...rest] = alias.within;
  const single = MCP_DEPRECATED_SINGLE_READS.find(
    (row) => row.tool === alias.tool,
  );
  if (single === undefined) {
    return alias.within;
  }
  for (const source of single.legacy) {
    if (source.from === "detail-field" && source.key === root) {
      return [single.items, "[]", "detail", source.field, ...rest];
    }
  }
  return alias.within;
};

describe("MCP deprecated aliases", () => {
  test("every alias is listed beside the name that replaced it", () => {
    const listed = {
      input: new Set(wireInputProperties.map(({ path }) => path)),
      // What the listing declares: an alias is declared there and nowhere
      // else, so a key only the handler's own schema states is not counted.
      output: new Set(wireOutputs.properties.map(({ path }) => path)),
    };
    const missing = MCP_DEPRECATED_ALIASES.flatMap((alias) => {
      const old = aliasPath(alias);
      const replacement = aliasPath({ ...alias, old: alias.new });
      const absent = [old, replacement].filter(
        (path) => !listed[alias.side].has(path),
      );
      // A listed output schema may leave a nested object open; a key inside
      // it is then served under both names without either being declared.
      // The row's path is checked against the payload's own schema instead.
      const payloadSchema =
        alias.side === "output" && absent.length === 2
          ? PAYLOAD_SCHEMAS_THE_WIRE_LEAVES_OPEN[alias.tool]
          : undefined;
      const reachesReplacement =
        payloadSchema !== undefined &&
        payloadEntriesAt(payloadSchema, payloadPathOf(alias)).some(
          (entries) => alias.new in entries,
        );
      return reachesReplacement
        ? []
        : absent.map((path) => `${alias.side} ${path}`);
    });
    expect(
      missing,
      "A row of MCP_DEPRECATED_ALIASES names a key the wire does not list. An alias exists only beside its replacement: fix the row's tool, side or `within`, or delete it once the old name is retired.",
    ).toEqual([]);
  });

  test("an input sent under both names is refused, and one under the old name is moved", () => {
    expect(
      resolveDeprecatedInputAliases("read_document", { entity_id: "a" }),
    ).toEqual({ ok: true, value: { document_id: "a" } });
    expect(
      resolveDeprecatedInputAliases("read_statute_provisions", {
        items: [{ eli: "e", document_id: "a" }, { eli: "f" }],
      }),
    ).toEqual({
      ok: true,
      value: { items: [{ eli: "e", consolidation_id: "a" }, { eli: "f" }] },
    });
    // Both names with one value is one input stated twice.
    expect(
      resolveDeprecatedInputAliases("read_document", {
        entity_id: "a",
        document_id: "a",
      }),
    ).toEqual({ ok: true, value: { document_id: "a" } });
    expect(
      resolveDeprecatedInputAliases("read_document", {
        entity_id: "a",
        document_id: "b",
      }),
    ).toEqual({
      ok: false,
      issues: [
        {
          path: "entity_id",
          message:
            "entity_id is a deprecated alias of document_id and the two disagree; send document_id only.",
        },
      ],
    });
    // A tool without a row is passed through untouched.
    const untouched = { entity_id: "a" };
    expect(resolveDeprecatedInputAliases("list_matters", untouched)).toEqual({
      ok: true,
      value: untouched,
    });
  });

  test("a retired key is listed as the earlier release listed it, and an input under it is dropped", () => {
    for (const row of MCP_RETIRED_KEYS) {
      const tool = wireTools.find(({ name }) => name === row.tool);
      const schema =
        row.side === "input" ? tool?.inputSchema : tool?.outputSchema;
      const listed = new Map(Object.entries(schema?.properties ?? {}));
      expect(listed.get(row.key), `${row.tool} ${row.key}`).toEqual(row.schema);
      expect(schema?.required ?? []).not.toContain(row.key);
    }
    expect(
      resolveDeprecatedInputAliases("search_legislation", {
        query: "nájem",
        continuation_token: "0".repeat(32),
      }),
    ).toEqual({ ok: true, value: { query: "nájem" } });
  });

  test("an input with two names is listed under both and required under neither", () => {
    const listed = (name: string) =>
      wireTools.find((tool) => tool.name === name)?.inputSchema;
    const readDocument = listed("read_document");
    expect(Object.keys(readDocument?.properties ?? {})).toEqual(
      expect.arrayContaining(["document_id", "entity_id"]),
    );
    expect(readDocument?.required ?? []).not.toContain("document_id");
    expect(readDocument?.required ?? []).not.toContain("entity_id");
    // `query` was optional on list_contacts, so neither name is asked for.
    const listContacts = listed("list_contacts");
    expect(listContacts?.["anyOf"]).toBeUndefined();
    expect(Object.keys(listContacts?.properties ?? {})).toEqual(
      expect.arrayContaining(["q", "query"]),
    );
  });

  test("a placeholder under one name leaves the value under the other", () => {
    for (const placeholder of [null, ""]) {
      expect(
        resolveDeprecatedInputAliases("read_document", {
          document_id: "a",
          entity_id: placeholder,
        }),
      ).toEqual({ ok: true, value: { document_id: "a" } });
      expect(
        resolveDeprecatedInputAliases("read_document", {
          document_id: placeholder,
          entity_id: "a",
        }),
      ).toEqual({ ok: true, value: { document_id: "a" } });
    }
    // Alone, a placeholder is the handler's to judge under the current name.
    expect(resolveDeprecatedInputAliases("list_contacts", { q: null })).toEqual(
      { ok: true, value: { query: null } },
    );
  });

  test("a disagreement inside a list stays with its item", () => {
    // A batch answers each item on its own: the item keeps both names, so its
    // own validation refuses it while the sibling is read.
    expect(
      resolveDeprecatedInputAliases("read_statute_provisions", {
        items: [
          { eli: "e", document_id: "a" },
          { eli: "f", consolidation_id: "a", document_id: "b" },
        ],
      }),
    ).toEqual({
      ok: true,
      value: {
        items: [
          { eli: "e", consolidation_id: "a" },
          { eli: "f", consolidation_id: "a", document_id: "b" },
        ],
      },
    });
  });

  test("an item that keeps both names is refused by its own schema", () => {
    // That rule leans on the item's schema refusing a key it does not
    // declare: an item whose schema took extra keys would be read under the
    // current name with the earlier one silently ignored.
    const definitions = (["advanced", "law"] as const).flatMap((mode) =>
      listStaticMcpToolDefinitions(mode),
    );
    const itemSchemasAt = (
      schema: unknown,
      path: readonly string[],
    ): Record<string, unknown>[] => {
      if (!isRecord(schema)) {
        return [];
      }
      const [segment, ...rest] = path;
      if (segment === undefined) {
        return [schema];
      }
      if (segment === MCP_ALIAS_ARRAY_ITEMS) {
        return itemSchemasAt(schema["items"], rest);
      }
      const properties = schema["properties"];
      return isRecord(properties)
        ? itemSchemasAt(properties[segment], rest)
        : [];
    };
    const itemAliases = MCP_DEPRECATED_ALIASES.filter(
      (alias) =>
        alias.side === "input" && alias.within.includes(MCP_ALIAS_ARRAY_ITEMS),
    );
    expect(itemAliases.length).toBeGreaterThan(0);
    for (const alias of itemAliases) {
      const definition = definitions.find(({ name }) => name === alias.tool);
      const items = itemSchemasAt(definition?.inputSchema, alias.within);
      expect(items.length, `${alias.tool} ${alias.within.join(".")}`).toBe(1);
      for (const item of items) {
        expect(item["additionalProperties"]).toBe(false);
        expect(
          Object.keys(isRecord(item["properties"]) ? item["properties"] : {}),
        ).not.toContain(alias.old);
      }
    }
  });

  test("a renamed output key is served under both names", () => {
    const structuredContent = {
      nextCursor: null,
      results: [{ guidanceId: "g1" }, { guidanceId: "g2" }],
    };
    const served = withDeprecatedOutputAliases("search_guidance", {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    });
    const expected = {
      nextCursor: null,
      results: [
        { guidanceId: "g1", documentId: "g1" },
        { guidanceId: "g2", documentId: "g2" },
      ],
    };
    expect(served.structuredContent).toEqual(expected);
    expect(served.content).toEqual([
      { type: "text", text: JSON.stringify(expected) },
    ]);
    // An error carries no payload to alias.
    const failed = {
      content: [{ type: "text" as const, text: "{}" }],
      isError: true,
    };
    expect(withDeprecatedOutputAliases("search_guidance", failed)).toBe(failed);
  });

  test("a full template read serves each field's condition under both names", () => {
    const structuredContent = {
      nextCursor: null,
      templates: [
        { id: "t1", detail: { fields: [{ path: "a", visible_when: "x" }] } },
      ],
    };
    const served = withDeprecatedOutputAliases("list_templates", {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    });
    expect(served.structuredContent).toEqual({
      nextCursor: null,
      templates: [
        {
          id: "t1",
          detail: {
            fields: [{ path: "a", visible_when: "x", visibleWhen: "x" }],
          },
        },
      ],
    });
  });
});

describe("MCP surface vocabulary", () => {
  const FILE = {
    vocabulary: SURFACE_VOCABULARY,
    exceptions: SURFACE_EXCEPTIONS,
  };

  const cwd = fileURLToPath(new URL("../../../../", import.meta.url));
  // Hooks may export selectors for another repository; cwd owns this read.
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const git: GitRead = (args) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv });
    return {
      ok: result.exitCode === 0,
      out: new TextDecoder().decode(result.stdout).trim(),
    };
  };
  /** The revision this change started at, and the file as it stood there. */
  const atBase = () => {
    const base = surfaceBaseRevision({
      env: process.env,
      git,
      readEvent: (): unknown =>
        JSON.parse(
          readFileSync(process.env["GITHUB_EVENT_PATH"] ?? "", "utf-8"),
        ),
    });
    // A base that cannot be established is a failure, never a pass.
    expect(base).toMatchObject({ ok: true });
    const revision = base.ok ? base.revision : "";
    // A base without the file is the change that introduces it only while
    // main has none either; anything else that cannot be read is a failure.
    const prior = surfaceFileAtBase({
      git,
      revision,
      path: SURFACE_VOCABULARY_PATH,
    });
    expect(prior).toMatchObject({ ok: true });
    const priorFile: unknown = prior.ok ? prior.file : undefined;
    return { revision, priorFile };
  };

  test("the exceptions only shrink from the revision this change started at", () => {
    const { priorFile } = atBase();
    expect(
      surfaceExceptionGrowth(FILE, priorFile),
      `An entry was added to the exceptions of ${SURFACE_VOCABULARY_PATH}, or a ceiling in them rose. That section only shrinks and its ceilings only fall: bring the tool to the rule (reuse the settled name, or rename with an alias row; shorten a description or a schema) instead of listing it past the rule.`,
    ).toEqual([]);
  });

  // Held per pull request, and locally. A merge group is compared with the
  // target branch and holds every entry queued ahead of it, and a push to
  // the target branch can carry several queued changes, so a vocabulary
  // change and a tool change that each landed apart can share either. Each
  // pull request was held to this on its own before it was queued.
  const eventName = process.env["GITHUB_EVENT_NAME"];
  test.skipIf(eventName !== undefined && eventName !== "pull_request")(
    "a change that adds vocabulary changes no tool",
    () => {
      const { revision, priorFile } = atBase();
      // Against the working tree, so a change not yet committed counts too.
      const changed = git([
        "diff",
        "--name-only",
        revision,
        "--",
        ...TOOL_SURFACE_PATHS,
      ]);
      // A diff that cannot be read is a failure, never a pass.
      expect(changed.ok).toBe(true);
      const toolChanges = changed.out === "" ? [] : changed.out.split("\n");
      expect(
        toolChanges.length === 0
          ? []
          : surfaceVocabularyGrowth(FILE, priorFile),
        `This change adds to the vocabulary of ${SURFACE_VOCABULARY_PATH} and changes the tool surface (${toolChanges.join(", ")}). Land the vocabulary on its own first, then the tools that use it.`,
      ).toEqual([]);
    },
  );

  test("added vocabulary is growth, removed or reworded vocabulary is not", () => {
    const base = {
      vocabulary: {
        idInputNames: { matter_id: "a matter" },
        echoedInputSubtrees: {
          "save_thing.fields": { input: "fields", reason: "kept" },
        },
      },
      exceptions: {},
    };
    expect(
      surfaceVocabularyGrowth(
        {
          vocabulary: {
            idInputNames: { matter_id: "the matter" },
            echoedInputSubtrees: {
              "save_thing.fields": { input: "fields", reason: "reworded" },
            },
          },
          exceptions: { inputNameExceptions: { "read_things.page": "new" } },
        },
        base,
      ),
    ).toEqual([]);
    expect(
      surfaceVocabularyGrowth({ vocabulary: {}, exceptions: {} }, base),
    ).toEqual([]);
    expect(
      surfaceVocabularyGrowth(
        {
          vocabulary: {
            idInputNames: { matter_id: "a matter", contact_id: "a contact" },
            echoedInputSubtrees: {
              "save_thing.fields": { input: "values", reason: "kept" },
            },
            toolVerbs: { list: "pages through" },
          },
          exceptions: {},
        },
        base,
      ),
    ).toEqual([
      "idInputNames.contact_id",
      "echoedInputSubtrees.save_thing.fields.input (fields to values)",
      "toolVerbs.list",
    ]);
  });

  // A new name lands in two changes: the vocabulary on its own, then the
  // first tool that uses it. Neither may fail a rule.
  const awaitingVocabulary = (
    outputIdNames: Record<string, string>,
    awaitingFirstUse: Record<string, string>,
  ) => ({
    // In the ledger's order: awaitingFirstUse is its first table.
    awaitingFirstUse,
    idInputNames: { matter_id: "a matter" },
    outputIdNames,
    toolVerbs: { read: "returns one record" },
  });
  const usedBefore = {
    idInputNames: new Set(["matter_id"]),
    outputIdNames: new Set<string>(),
    toolVerbs: new Set(["read"]),
  };
  const fileOf = (vocabulary: ReturnType<typeof awaitingVocabulary>) => ({
    vocabulary,
    exceptions: {},
  });

  test("a vocabulary line lands ahead of its first tool, and that tool lands next", () => {
    const base = awaitingVocabulary({}, {});
    // The vocabulary change: it grows the vocabulary and touches no tool, so
    // no tool uses the name yet; its row keeps it from reading as unused.
    const vocabularyStep = awaitingVocabulary(
      { reviewId: "a review" },
      { "outputIdNames.reviewId": "the review tool that lands next" },
    );
    expect(
      surfaceVocabularyGrowth(fileOf(vocabularyStep), fileOf(base)),
    ).toEqual([
      "awaitingFirstUse.outputIdNames.reviewId",
      "outputIdNames.reviewId",
    ]);
    expect(
      unusedVocabularyNames({
        vocabulary: vocabularyStep,
        table: "outputIdNames",
        used: usedBefore.outputIdNames,
      }),
    ).toEqual([]);
    expect(
      settledAwaitingFirstUse({ vocabulary: vocabularyStep, used: usedBefore }),
    ).toEqual([]);

    // The tool change: a payload carries the name and the row goes. Removing
    // a row is no growth, so it lands together with the tool.
    const toolStep = awaitingVocabulary({ reviewId: "a review" }, {});
    const usedAfter = { ...usedBefore, outputIdNames: new Set(["reviewId"]) };
    expect(
      surfaceVocabularyGrowth(fileOf(toolStep), fileOf(vocabularyStep)),
    ).toEqual([]);
    expect(
      unusedVocabularyNames({
        vocabulary: toolStep,
        table: "outputIdNames",
        used: usedAfter.outputIdNames,
      }),
    ).toEqual([]);
    expect(
      settledAwaitingFirstUse({ vocabulary: toolStep, used: usedAfter }),
    ).toEqual([]);
  });

  test("a name no tool uses and no row awaits is unused", () => {
    expect(
      unusedVocabularyNames({
        vocabulary: awaitingVocabulary({ reviewId: "a review" }, {}),
        table: "outputIdNames",
        used: usedBefore.outputIdNames,
      }),
    ).toEqual(["reviewId"]);
  });

  test("a parked input name excuses no output id until an input takes it", () => {
    const parked = {
      ...awaitingVocabulary(
        {},
        { "idInputNames.review_id": "the review tool that lands next" },
      ),
      idInputNames: { matter_id: "a matter", review_id: "a review" },
    };
    const outputs = [
      {
        path: "read_review.reviewId",
        name: "reviewId",
        depth: 0,
        schema: { type: "string" },
        documents: [],
      },
    ];
    const misnamedIn = (vocabulary: typeof parked) =>
      misnamedOutputIds({
        outputs,
        idInputNames: activeVocabularyNames({
          vocabulary,
          table: "idInputNames",
        }),
        outputOnlyIdNames: vocabulary.outputIdNames,
        publicReadTools: new Set(),
      });
    // No input takes review_id, so its row stays, and it names no output.
    expect(
      settledAwaitingFirstUse({ vocabulary: parked, used: usedBefore }),
    ).toEqual([]);
    expect(misnamedIn(parked)).toEqual(["read_review.reviewId"]);
    // Once an input takes it and its row goes, the output is that input's.
    expect(misnamedIn({ ...parked, awaitingFirstUse: {} })).toEqual([]);
  });

  test("a row goes once a tool uses its name", () => {
    expect(
      settledAwaitingFirstUse({
        vocabulary: awaitingVocabulary(
          { reviewId: "a review" },
          { "outputIdNames.reviewId": "the review tool that lands next" },
        ),
        used: { ...usedBefore, outputIdNames: new Set(["reviewId"]) },
      }),
    ).toEqual(["outputIdNames.reviewId (used)"]);
  });

  test("a row that names no entry of a table a name may wait in is refused", () => {
    expect(
      settledAwaitingFirstUse({
        vocabulary: awaitingVocabulary(
          {},
          {
            "outputIdNames.reviewId": "an entry the table does not hold",
            "semanticNames.read_thing.page": "a table no name waits in",
            reviewId: "no table named at all",
          },
        ),
        used: usedBefore,
      }),
    ).toEqual([
      "outputIdNames.reviewId (names no entry)",
      "semanticNames.read_thing.page (names no entry)",
      "reviewId (names no entry)",
    ]);
  });

  test("an added exception is growth, a removed or reworded one is not", () => {
    const base = {
      vocabulary: { idInputNames: { matter_id: "a matter" } },
      exceptions: {
        inputNameExceptions: { "read_things.page": "random access here" },
        snakeCaseOutputDebt: {},
      },
    };
    expect(
      surfaceExceptionGrowth(
        {
          ...base,
          exceptions: {
            inputNameExceptions: { "read_things.page": "a page is a number" },
          },
        },
        base,
      ),
    ).toEqual([]);
    expect(
      surfaceExceptionGrowth(
        {
          ...base,
          exceptions: {
            inputNameExceptions: {
              "read_things.page": "random access here",
              "list_things.offset": "kept",
            },
            snakeCaseOutputDebt: { "list_things.items.thing_id": "kept" },
          },
        },
        base,
      ),
    ).toEqual([
      "inputNameExceptions.list_things.offset",
      "snakeCaseOutputDebt.list_things.items.thing_id",
    ]);
  });

  test("a table the base lacks brings no entries with it", () => {
    const current = {
      vocabulary: {},
      exceptions: {
        inputNameExceptions: { "read_things.page": "random access here" },
        toolNameExceptions: {
          search_gazette_laws: "kept",
          thing_coverage: "kept",
        },
        connectBudgetCeilings: { tools: 10 },
      },
    };
    // The base has the file: a table it lacks is refused entry by entry,
    // whether the base's section is there or not.
    expect(
      surfaceExceptionGrowth(current, {
        vocabulary: {},
        exceptions: {
          inputNameExceptions: { "read_things.page": "random access here" },
        },
      }),
    ).toEqual([
      "toolNameExceptions.search_gazette_laws",
      "toolNameExceptions.thing_coverage",
      "connectBudgetCeilings.tools",
    ]);
    expect(surfaceExceptionGrowth(current, { vocabulary: {} })).toEqual([
      "inputNameExceptions.read_things.page",
      "toolNameExceptions.search_gazette_laws",
      "toolNameExceptions.thing_coverage",
      "connectBudgetCeilings.tools",
    ]);
    // An empty table is a rule the catalogue already meets.
    expect(
      surfaceExceptionGrowth(
        { exceptions: { toolNameExceptions: {} } },
        { exceptions: {} },
      ),
    ).toEqual([]);
  });

  test("only the change that introduces the file starts with entries", () => {
    const current = {
      vocabulary: {},
      exceptions: { toolNameExceptions: { search_gazette_laws: "kept" } },
    };
    expect(surfaceExceptionGrowth(current, null)).toEqual([]);
    expect(surfaceExceptionGrowth(current, {})).toEqual([
      "toolNameExceptions.search_gazette_laws",
    ]);
  });

  test("the tables an exception may sit in are a closed set", () => {
    expect(
      parseSurfaceVocabulary({
        ...FILE,
        exceptions: {
          ...SURFACE_EXCEPTIONS,
          descriptionLengthDebt: {
            list_things: "kept for now, shortened later",
          },
        },
      }),
    ).toEqual({
      ok: false,
      issue:
        'exceptions.descriptionLengthDebt: Invalid key: Expected never but received "descriptionLengthDebt"',
    });
  });

  test("an echo's looser places only shrink, and pointing it elsewhere lists them anew", () => {
    const looser = (
      key: string,
      places: readonly Record<string, string>[],
    ) => ({
      exceptions: { echoesLooserThanInput: { [key]: places } },
    });
    const target = "make_thing.fields -> save_thing.fields";
    const label = { at: "label", keyword: "enum" };
    const hint = { at: "hint", keyword: "enum" };
    const base = looser(target, [label, hint]);
    // Dropping a looser place, or writing one's fields in another order, is
    // not growth.
    expect(
      surfaceExceptionGrowth(
        looser(target, [{ keyword: "enum", at: "hint" }]),
        base,
      ),
    ).toEqual([]);
    // A looser place the base did not excuse.
    expect(
      surfaceExceptionGrowth(
        looser(target, [
          label,
          hint,
          { at: "visible_when", keyword: "enum" },
          // Another keyword at a place already listed is a new excuse.
          { at: "hint", keyword: "maxLength" },
        ]),
        base,
      ),
    ).toEqual([
      `echoesLooserThanInput.${target}.at="visible_when",keyword="enum"`,
      `echoesLooserThanInput.${target}.at="hint",keyword="maxLength"`,
    ]);
    // The same echo pointed at another tool, another input, or the whole call.
    for (const elsewhere of [
      "make_thing.fields -> keep_thing.values",
      "make_thing.fields -> save_thing",
    ]) {
      expect(
        surfaceExceptionGrowth(looser(elsewhere, [label, hint]), base),
      ).toEqual([`echoesLooserThanInput.${elsewhere}`]);
    }
    // Looser places where the base listed none.
    expect(
      surfaceExceptionGrowth(base, {
        exceptions: { echoesLooserThanInput: {} },
      }),
    ).toEqual([`echoesLooserThanInput.${target}`]);
  });

  test("every echo's looser places name an echo of the vocabulary", () => {
    for (const [echo, entry] of Object.entries(
      SURFACE_VOCABULARY.echoedInputSubtrees,
    )) {
      // An echo stated with no looser place is as tight as its input.
      expect(SURFACE_ECHOES[echo]?.looserThanInput).toEqual(
        SURFACE_EXCEPTIONS.echoesLooserThanInput[echoLooserKey(echo, entry)] ??
          [],
      );
    }
    const echoKeys = new Set(
      Object.entries(SURFACE_VOCABULARY.echoedInputSubtrees).map(
        ([echo, entry]) => echoLooserKey(echo, entry),
      ),
    );
    expect(
      Object.keys(SURFACE_EXCEPTIONS.echoesLooserThanInput).filter(
        (key) => !echoKeys.has(key),
      ),
    ).toEqual([]);
  });

  test("a ceiling moves down, never up", () => {
    const base = {
      exceptions: { connectBudgetCeilings: { tokens: 500, tools: 10 } },
    };
    expect(
      surfaceExceptionGrowth(
        { exceptions: { connectBudgetCeilings: { tokens: 480, tools: 10 } } },
        base,
      ),
    ).toEqual([]);
    expect(
      surfaceExceptionGrowth(
        { exceptions: { connectBudgetCeilings: { tokens: 520, tools: 11 } } },
        base,
      ),
    ).toEqual([
      "connectBudgetCeilings.tokens (500 to 520)",
      "connectBudgetCeilings.tools (10 to 11)",
    ]);
  });

  test("the vocabulary grows, and what it gains states what it stands for", () => {
    const base = {
      vocabulary: { idInputNames: { matter_id: "a matter" }, toolVerbs: {} },
      exceptions: {},
    };
    expect(
      surfaceExceptionGrowth(
        {
          vocabulary: {
            idInputNames: { matter_id: "a matter", hearing_id: "a hearing" },
            toolVerbs: { archive: "puts a record away" },
          },
          exceptions: {},
        },
        base,
      ),
    ).toEqual([]);
    expect(
      parseSurfaceVocabulary({
        ...FILE,
        vocabulary: {
          ...SURFACE_VOCABULARY,
          idInputNames: { hearing_id: "hearing" },
        },
      }),
    ).toEqual({
      ok: false,
      issue: "vocabulary.idInputNames.hearing_id: Say what the name stands for",
    });
  });

  test("an exception without a stated reason is refused", () => {
    expect(parseSurfaceVocabulary(FILE).ok).toBe(true);
    expect(
      parseSurfaceVocabulary({
        ...FILE,
        exceptions: {
          ...SURFACE_EXCEPTIONS,
          inputNameExceptions: { "list_things.page": "legacy" },
        },
      }),
    ).toEqual({
      ok: false,
      issue:
        "exceptions.inputNameExceptions.list_things.page: A reason states why in a sentence",
    });
    expect(
      parseSurfaceVocabulary({
        ...FILE,
        vocabulary: {
          ...SURFACE_VOCABULARY,
          echoedInputSubtrees: { "make_thing.next": { tool: "save_thing" } },
        },
      }).ok,
    ).toBe(false);
  });
});

describe("MCP surface consistency", () => {
  test("an id input uses the one name its concept has", () => {
    const unknown = uniqueSorted(
      inputProperties
        .filter(({ name }) => ID_NAME.test(name) && !(name in ID_INPUT_NAMES))
        .map(({ path }) => path),
    );
    expect(
      unknown,
      "An id input is named outside idInputNames (surface-vocabulary.json). A caller reuses the id name another tool taught it, so one concept has one name: reuse the listed name, or add the new concept to the vocabulary with what it identifies.",
    ).toEqual([]);
  });

  test("every listed id name is still used, or awaits its first use", () => {
    expect(
      unusedVocabularyNames({
        vocabulary: SURFACE_VOCABULARY,
        table: "idInputNames",
        used: USED_VOCABULARY.idInputNames,
      }),
      "An id name no tool takes any more stays in ID_INPUT_NAMES. Remove it, so the list is the surface's vocabulary and not its history. A name added ahead of its first tool is listed in awaitingFirstUse.",
    ).toEqual([]);
  });

  test("a name awaits its first use only until a tool uses it", () => {
    expect(
      settledAwaitingFirstUse({
        vocabulary: SURFACE_VOCABULARY,
        used: USED_VOCABULARY,
      }),
      "An awaitingFirstUse row names a name a tool now uses, or no entry of idInputNames, outputIdNames or toolVerbs. Remove it.",
    ).toEqual([]);
  });

  test("a tool is named by a listed verb and what it acts on, never by its source", () => {
    const exceptions = meantAndExcused(
      SURFACE_VOCABULARY.connectorToolNames,
      SURFACE_EXCEPTIONS.toolNameExceptions,
    );
    const verbs = SURFACE_VOCABULARY.toolVerbs;
    const names = uniqueSorted(wireTools.map((tool) => tool.name));
    expect(
      toolNameGaps(
        names.filter((name) => !Object.hasOwn(exceptions, name)),
        verbs,
      ),
      "A tool name is not verb_noun with a verb of toolVerbs (surface-vocabulary.json), or it carries the name of a register, gazette or publisher. Take the verb the surface already uses for the act, and name the tool for what it returns: a second source is then an input, not a second tool.",
    ).toEqual([]);
    expect(
      Object.keys(exceptions).filter(
        (name) =>
          !names.includes(name) || toolNameGaps([name], verbs).length === 0,
      ),
      "A toolNameExceptions or connectorToolNames entry names a tool that is gone or that now meets the rule. Remove it.",
    ).toEqual([]);
    expect(
      unusedVocabularyNames({
        vocabulary: SURFACE_VOCABULARY,
        table: "toolVerbs",
        used: USED_VOCABULARY.toolVerbs,
      }),
      "A verb no tool starts with any more stays in toolVerbs. Remove it, so the list is the surface's vocabulary and not its history. A verb added ahead of its first tool is listed in awaitingFirstUse.",
    ).toEqual([]);
  });

  test("an output id is named as the input that takes it", () => {
    const publicReadTools = new Set(
      (["advanced", "law"] as const)
        .flatMap((mode) => listStaticMcpToolDefinitions(mode))
        .filter((definition) => definition.readClass === "public")
        .map((definition) => definition.name),
    );
    expect(
      misnamedOutputIds({
        outputs: outputProperties,
        idInputNames: activeVocabularyNames({
          vocabulary: SURFACE_VOCABULARY,
          table: "idInputNames",
        }),
        outputOnlyIdNames: SURFACE_VOCABULARY.outputIdNames,
        publicReadTools,
      }),
      "An output id is not named as the input that takes it. A caller passes back what it was handed: name it the camelCase of the id input (`matterId` for `matter_id`), not a storage name the inputs replaced, and not a workspace record's name on a tool that reads public law. An id no input takes is named in outputIdNames. outputIdNameDebt only shrinks.",
    ).toEqual(Object.keys(SURFACE_EXCEPTIONS.outputIdNameDebt).toSorted());

    expect(
      unusedVocabularyNames({
        vocabulary: SURFACE_VOCABULARY,
        table: "outputIdNames",
        used: USED_VOCABULARY.outputIdNames,
      }),
      "An output id name no payload carries any more stays in outputIdNames. Remove it. A name added ahead of its first tool is listed in awaitingFirstUse.",
    ).toEqual([]);
  });

  test("a list tool only lists", () => {
    const idModes = uniqueSorted(
      inputProperties
        .filter(({ path, name, depth }) => {
          const tool = path.slice(0, path.indexOf("."));
          return (
            depth === 0 &&
            tool.startsWith("list_") &&
            name === ownIdNameOf(tool)
          );
        })
        .map(({ path }) => path),
    );
    expect(
      idModes,
      "A list_* tool takes the id of the thing it lists. A caller that fills every property turns the listing into a lookup: a list names records through `ids` and their depth through `detail` (see list-selection.ts).",
    ).toEqual([...LIST_TOOLS_WITH_AN_ID_MODE]);
  });

  test("a list tool that reads one record in full declares ids and detail together", () => {
    const names = (tool: string) =>
      new Set(
        inputProperties
          .filter(
            ({ path, depth }) => depth === 0 && path.startsWith(`${tool}.`),
          )
          .map(({ name }) => name),
      );
    const tools = uniqueSorted(
      inputProperties.map(({ path }) => path.slice(0, path.indexOf("."))),
    ).filter((tool) => tool.startsWith("list_"));
    expect(
      tools.filter(
        (tool) =>
          names(tool).has(MCP_LIST_IDS_INPUT) !==
          names(tool).has(MCP_LIST_DETAIL_INPUT),
      ),
      "`ids` and `detail` are one selection: declare both through list-selection.ts, or neither.",
    ).toEqual([]);
    expect(
      MCP_DEPRECATED_SINGLE_READS.filter(
        (row) => !names(row.tool).has(MCP_LIST_IDS_INPUT),
      ).map((row) => row.tool),
      "A row of MCP_DEPRECATED_SINGLE_READS names a tool that does not take `ids`.",
    ).toEqual([]);
  });

  test("no CLI annotation flips a list into a single read by an input's presence", () => {
    expect(
      Object.entries(DEFAULT_MCP_CLI_ANNOTATIONS)
        .filter(([, annotation]) => "singleReadWhen" in annotation)
        .map(([tool]) => tool),
      'singleReadWhen is retired: a single read is `ids` with `detail: "full"`, which the CLI renders whole on its own.',
    ).toEqual([]);
  });

  test("a date input is an ISO calendar date", () => {
    expect(
      nonCalendarDateInputs(inputProperties, SURFACE_VOCABULARY),
      'A date input admits something other than format "date"; in a union, every alternative but null has to enforce it. Every date on this surface is ISO YYYY-MM-DD, which is also what lets the shared reader repair the spellings a model writes; a publisher\'s own format is converted in the handler. A date that means another kind of time on purpose is stated in nonCalendarDateInputs; dateInputsThatAreNotACalendarDate only shrinks.',
    ).toEqual(Object.keys(DATE_INPUTS_THAT_ARE_NOT_A_CALENDAR_DATE).toSorted());

    expect(
      nonIsoDateDescriptions(inputProperties).filter(
        (path) =>
          !Object.hasOwn(DATE_INPUTS_THAT_ARE_NOT_A_CALENDAR_DATE, path),
      ),
      "An input describes a date format other than ISO. Take YYYY-MM-DD and convert it for the upstream in the handler.",
    ).toEqual([]);
  });

  test("a filter or paging input uses the name the surface settled on", () => {
    expect(
      supersededInputs(inputProperties, {
        ...INPUT_NAME_EXCEPTIONS,
        ...SEMANTIC_NAMES,
      }),
      "An input carries a name this surface replaced, at the top of the arguments or inside a nested object. A caller sends the name the last tool taught it, so a second spelling is a validation error on the first attempt. An input that means something else by the name states that meaning under semanticNames (surface-vocabulary.json).",
    ).toEqual([]);

    expect(
      Object.keys(INPUT_NAME_EXCEPTIONS).filter((path) =>
        supersededInputs(inputProperties, {}).every(
          (found) => !found.startsWith(`${path} `),
        ),
      ),
      "An inputNameExceptions entry names an input that is gone or that now carries the settled name. Remove it.",
    ).toEqual([]);
  });

  test("a stated meaning is for a name the rules would otherwise refuse", () => {
    // What the date rule reads as a date by its name alone.
    const readByName = {
      dateNames: SURFACE_VOCABULARY.dateNames,
      semanticNames: {},
    };
    const refused = new Set([
      ...supersededInputs(inputProperties, {}).map((found) =>
        found.slice(0, found.indexOf(" ")),
      ),
      ...misnamedCapabilityInputs(capabilityInputs),
      ...nonCalendarDateInputs(inputProperties, readByName),
      ...nonCalendarDateCapabilityInputs(capabilityInputs, readByName),
    ]);
    expect(
      Object.keys(SEMANTIC_NAMES).filter((path) => !refused.has(path)),
      "A semanticNames entry names an input that is gone, or one no rule reads as a replaced name or a date. Remove it.",
    ).toEqual([]);
    expect(
      Object.keys(SEMANTIC_NAMES).filter(
        (path) =>
          Object.hasOwn(INPUT_NAME_EXCEPTIONS, path) ||
          Object.hasOwn(SURFACE_EXCEPTIONS.capabilityInputNameExceptions, path),
      ),
      "An input is listed both as meaning something else and as still to be renamed. It is one or the other.",
    ).toEqual([]);
  });

  test("paging continues by cursor, and a second stream by <stream>_cursor", () => {
    expect(
      misnamedPagingInputs(inputProperties),
      "A paging input is not `cursor` or `<stream>_cursor`. One rule is stated at connect time, so every tool continues the same way.",
    ).toEqual([]);

    expect(
      misnamedPagingOutputs(outputProperties, isInsideEchoedInput),
      "A paging output is not `nextCursor` or `next<Stream>Cursor`. The caller passes it back as `cursor` or `<stream>_cursor`, and the pairing only works when the names follow the rule.",
    ).toEqual([]);
  });

  test("a publisher link is `source_url`", () => {
    const publisherLinks = uniqueSorted(
      outputProperties
        .filter(({ name }) => PUBLISHER_LINK_SYNONYMS.has(name))
        .map(({ path }) => path),
    );
    expect(
      publisherLinks,
      "An output names the publisher link other than `source_url`. Every payload states it under that one key, so a caller reads it the same way from every tool.",
    ).toEqual([]);
  });

  test("output keys are camelCase", () => {
    const snakeCase = uniqueSorted(
      outputProperties
        .filter(
          ({ name, path }) =>
            name.includes("_") &&
            name !== SNAKE_CASE_OUTPUT_KEY &&
            !isInsideEchoedInput(path),
        )
        .map(({ path }) => path),
    );
    expect(
      snakeCase,
      "An output key is snake_case. Inputs are snake_case and payloads camelCase, with `source_url` the one stated exception; a subtree that echoes the next call's input belongs in ECHOED_INPUT_SUBTREES. SNAKE_CASE_OUTPUT_DEBT only shrinks.",
    ).toEqual([...SNAKE_CASE_OUTPUT_DEBT]);

    const outputPaths = new Set(outputProperties.map(({ path }) => path));
    expect(
      Object.keys(ECHOED_INPUT_SUBTREES).filter(
        (subtree) => !outputPaths.has(subtree),
      ),
      "An ECHOED_INPUT_SUBTREES entry names an output that no longer exists. Remove it.",
    ).toEqual([]);
  });

  test("a capability input uses the name the capabilities settled on", () => {
    expect(
      misnamedCapabilityInputs(capabilityInputs).filter(
        (path) => !Object.hasOwn(SEMANTIC_NAMES, path),
      ),
      "An input of a capability carries a name the capabilities replaced, or a snake_case one. describe_capability hands these schemas to the same caller the tools teach: take `query`, `dateFrom` / `dateTo`, `country`, `language`, `limit` and `cursor`, in camelCase. capabilityInputNameExceptions only shrinks; an input that means something else by the name states that meaning under semanticNames.",
    ).toEqual(
      Object.keys(SURFACE_EXCEPTIONS.capabilityInputNameExceptions).toSorted(),
    );
  });

  test("a capability date input is an ISO calendar date", () => {
    const listed = meantAndExcused(
      SURFACE_VOCABULARY.capabilityNonCalendarDateInputs,
      SURFACE_EXCEPTIONS.capabilityDateInputsThatAreNotACalendarDate,
    );
    expect(
      nonCalendarDateCapabilityInputs(capabilityInputs, SURFACE_VOCABULARY),
      'A capability input named like a date admits something other than format "date"; in a union, every alternative but null has to enforce it. The caller the tools teach ISO YYYY-MM-DD reads these schemas too. capabilityDateInputsThatAreNotACalendarDate only shrinks.',
    ).toEqual(Object.keys(listed).toSorted());
    expect(
      nonIsoDateDescriptions(capabilityInputs).filter(
        (path) => !Object.hasOwn(listed, path),
      ),
      "A capability input describes a date format other than ISO. Take YYYY-MM-DD and convert it for the upstream in the route.",
    ).toEqual([]);
  });

  test("a capability paging input is a cursor", () => {
    expect(
      misnamedCapabilityPagingInputs(capabilityInputs),
      "A capability continues a list with something other than `cursor` or `<stream>Cursor`. One rule is stated at connect time, and describe_capability hands these schemas to the same caller.",
    ).toEqual([]);
  });

  test("an echoed subtree is what the call it names takes", () => {
    expect(
      echoedSubtreeGaps({
        senders: exactOutputTools,
        receivers: wireTools,
        echoes: ECHOED_INPUT_SUBTREES,
      }),
      "An output subtree listed in the vocabulary's echoedInputSubtrees may hold a value the call it is copied into refuses. The caller sends the echo back as written, so the echo is typed as that input is: the same keys, every required one always present, no value the input does not name, every bound of the input kept to. An echoesLooserThanInput place excuses one keyword of the input at one place: the bound or the undecided keyword the answer names, or else type, enum or const, required, additionalProperties, items, anyOf or oneOf.",
    ).toEqual([]);
  });

  test("every schema place is one the rules can read", () => {
    expect(
      unreadPlaces,
      "A schema has a place the rules above cannot read: a value of any shape, an object of any keys, an array of anything, or a reference that resolves to nothing. Declare what the place holds; for a map whose keys are data, state it in keyedMaps, and for a value whose shape another party decides, in valuesShapedElsewhere. unreadSchemaPlaces only shrinks, and an entry that is readable now is removed.",
    ).toEqual(
      Object.keys(
        meantAndExcused(
          meantAndExcused(
            SURFACE_VOCABULARY.keyedMaps,
            SURFACE_VOCABULARY.valuesShapedElsewhere,
          ),
          SURFACE_EXCEPTIONS.unreadSchemaPlaces,
        ),
      ).toSorted(),
    );
    expect(
      openCapabilityInputObjects(repositoryCapabilityCatalog),
      "A capability's request has a different number of objects that take keys they do not declare. A new request object refuses the keys it does not name (a strict object); openCapabilityInputObjects only falls, and a capability that closed one lowers its count.",
    ).toEqual(SURFACE_EXCEPTIONS.openCapabilityInputObjects);
  });

  test("every file a tool returns is the shared FileDelivery schema itself", () => {
    const sources = [
      ...new Map(
        MCP_MODES.flatMap((mode) =>
          listStaticMcpToolDefinitions(mode).flatMap(({ name }) => {
            const contract = resolveMcpToolOutputContract(name, mode);
            return contract === undefined
              ? []
              : [[contract.outputSchemaSource, name] as const];
          }),
        ),
      ),
      ...Object.entries(DYNAMIC_TOOL_FAMILY_POLICIES).flatMap(
        ([family, policy]) =>
          policy.owner === "stella"
            ? [[policy.output.outputSchemaSource, `${family}_*`] as const]
            : [],
      ),
    ];
    const census = (legacy: ReadonlySet<unknown>) =>
      sources.flatMap(([schema, name]) =>
        adHocFileDeliveries(
          schema,
          { delivery: fileDeliverySchema, legacy },
          name,
        ),
      );
    expect(
      census(FILE_DELIVERY_LEGACY_SHAPES),
      "A tool's output describes a file in a shape of its own. Every file a tool hands over (a download link, inline bytes, or two of FileDelivery's keys) is `fileDeliverySchema` from `lib/file-delivery/delivery.ts` itself, not a copy, a spread of its entries or a pick: a client reads one shape for every file. Put `download: fileDeliverySchema` in the output and build the value with deliverFile.",
    ).toEqual([]);
    // The census reads the tools that do return files.
    expect(
      sources.filter(
        ([schema]) =>
          adHocFileDeliveries(schema, {
            delivery: v.never(),
            legacy: FILE_DELIVERY_LEGACY_SHAPES,
          }).length > 0,
      ).length,
    ).toBeGreaterThan(0);
    // An earlier shape kept for one release excuses a place, or goes.
    const legacy = [...FILE_DELIVERY_LEGACY_SHAPES];
    expect(
      legacy
        .map((shape, index) => ({
          index,
          places: census(new Set(legacy.filter((other) => other !== shape))),
        }))
        .filter(({ places }) => places.length === 0)
        .map(({ index }) => index),
      "An entry of FILE_DELIVERY_LEGACY_SHAPES (by position) describes no file any tool returns; delete it with its path.",
    ).toEqual([]);
  });

  test("the default audience stays inside its connect budget", () => {
    // The listing a client is sent, deprecated aliases included.
    const visible = toMcpTools(listStaticMcpToolDefinitions("default"), {
      mode: "default",
    }).filter((tool) => isMcpToolVisibleTo(tool, "model"));
    const tokens = visible.reduce(
      (total, tool) =>
        total +
        measureConnectTool({ ...tool, description: tool.description ?? "" })
          .estimatedTokens,
      0,
    );
    // Each ceiling equals the measurement: a smaller surface lowers it in the
    // same change, and the surface file's base comparison keeps it from
    // rising.
    expect(
      visible.length,
      `The default audience hands a model ${String(visible.length)} tools; the ceiling is ${String(MODEL_VISIBLE_TOOL_CEILING)} and the target ${String(MODEL_VISIBLE_TOOL_TARGET)}. Every tool is read at connect whether or not the task needs it: merge into an existing tool, or move a rarely used one behind the capability tools. Fewer tools lower connectBudgetCeilings.modelVisibleTools to the count.`,
    ).toBe(MODEL_VISIBLE_TOOL_CEILING);
    expect(
      tokens,
      `The default audience's tool list is an estimated ${String(tokens)} tokens at connect; the ceiling is ${String(MODEL_VISIBLE_TOKEN_CEILING)} and the target ${String(MODEL_VISIBLE_TOKEN_TARGET)}. Shorten the description or the schema before adding to it; a shorter list lowers connectBudgetCeilings.modelVisibleTokens to the estimate.`,
    ).toBe(MODEL_VISIBLE_TOKEN_CEILING);
    expect(MODEL_VISIBLE_TOOL_TARGET).toBeLessThan(MODEL_VISIBLE_TOOL_CEILING);
    expect(MODEL_VISIBLE_TOKEN_TARGET).toBeLessThan(
      MODEL_VISIBLE_TOKEN_CEILING,
    );
  });
});

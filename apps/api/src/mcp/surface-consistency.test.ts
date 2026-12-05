/**
 * Census: one name per concept across the whole tool catalogue.
 *
 * A client learns this surface from `tools/list` alone and reuses what one
 * tool taught it on the next: the id it was handed, the name of a date range,
 * how a page continues. Each rule below holds one of those habits true for
 * every tool, so a new tool cannot introduce a second spelling of something
 * the surface already named.
 *
 * Where the catalogue does not yet meet a rule, the gap is an exact list: the
 * list can only shrink, and an entry that no longer applies fails until it is
 * removed.
 */

import { describe, expect, test } from "bun:test";

import {
  MCP_ALIAS_ARRAY_ITEMS,
  MCP_DEPRECATED_ALIASES,
  MCP_DEPRECATED_SINGLE_READS,
  MCP_LIST_DETAIL_INPUT,
  MCP_LIST_IDS_INPUT,
  type McpDeprecatedAlias,
  resolveDeprecatedInputAliases,
} from "@stll/api-contract/mcp-deprecated-aliases";

import {
  CHECK_COUNTERPARTY_PROJECTION,
  READ_CASE_LAW_DECISION_PROJECTION,
} from "@/api/lib/chat/projections";
import { isRecord } from "@/api/lib/type-guards";
import { measureConnectTool } from "@/api/mcp/connect-tool-weights";
import { withDeprecatedOutputAliases } from "@/api/mcp/deprecated-aliases";
import { toMcpTools } from "@/api/mcp/gateway/list-tools";
import { DEFAULT_MCP_CLI_ANNOTATIONS } from "@/api/mcp/static-cli-metadata";
import { listStaticMcpToolDefinitions } from "@/api/mcp/static-tool-definitions";
import { isMcpToolVisibleTo } from "@/api/mcp/tool-visibility";

type SchemaProperty = {
  /** `tool.outer.inner`, array items and union branches sharing the path. */
  path: string;
  name: string;
  depth: number;
  schema: unknown;
};

const SCHEMA_BRANCH_KEYWORDS = ["allOf", "anyOf", "oneOf"] as const;

/** Every property a schema declares, at any depth the wire admits. */
const collectProperties = (
  schema: unknown,
  path: string,
  depth: number,
  found: SchemaProperty[],
): void => {
  if (!isRecord(schema)) {
    return;
  }
  if (isRecord(schema["properties"])) {
    for (const [name, property] of Object.entries(schema["properties"])) {
      const propertyPath = `${path}.${name}`;
      found.push({ path: propertyPath, name, depth, schema: property });
      collectProperties(property, propertyPath, depth + 1, found);
    }
  }
  collectProperties(schema["items"], path, depth, found);
  collectProperties(schema["additionalProperties"], path, depth, found);
  for (const keyword of SCHEMA_BRANCH_KEYWORDS) {
    const branches = schema[keyword];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        collectProperties(branch, path, depth, found);
      }
    }
  }
};

const uniqueSorted = (values: readonly string[]): string[] =>
  [...new Set(values)].toSorted();

/**
 * The wire, as a client lists it: the advanced audience carries every default
 * tool and the law audience its own `search`/`fetch`.
 */
const wireTools = (["advanced", "law"] as const).flatMap((mode) =>
  toMcpTools(listStaticMcpToolDefinitions(mode), { mode }),
);

const collectWireProperties = (
  side: "inputSchema" | "outputSchema",
): SchemaProperty[] => {
  const found: SchemaProperty[] = [];
  for (const tool of wireTools) {
    collectProperties(tool[side], tool.name, 0, found);
  }
  return found;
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

/**
 * Every id an input may be named, with the one thing it identifies. A caller
 * that read `document_id` on one tool passes `document_id` to the next, so a
 * second name for the same thing is a call that fails validation.
 */
const ID_INPUT_NAMES: Readonly<Record<string, string>> = {
  id: "an entry's own id inside a list the caller sends back (contact details, site notes)",
  matter_id: "a matter",
  document_id: "a matter document or folder",
  version_id: "one version of a matter document",
  compare_with_version_id: "the other version in a two-version read",
  base_version_id: "the version a comparison starts from",
  target_version_id: "the version a comparison ends at",
  target_version_ids: "the versions a comparison ends at",
  parent_id: "the folder or category a record sits under",
  property_id: "a matter property (column)",
  file_property_id: "the file property a comparison reads",
  file_id: "a file the host attached",
  template_id: "a document template",
  contact_id: "a contact",
  client_id: "the contact a matter is for",
  matter_contact_id: "one contact's role on one matter",
  originating_attorney_id: "the member who brought a client in",
  responsible_attorney_id: "the member responsible for a client",
  user_id: "a workspace member",
  remove_assignee_user_id: "the member a task is taken from",
  task_id: "a task",
  list_id: "a task list",
  list_section_id: "a section of a task list",
  link_entity_id:
    "what a task links to: a document, a folder or another task, so no narrower name fits",
  unlink_link_id: "one task link to remove",
  clause_id: "a clause",
  category_id: "a clause category",
  playbook_id: "a playbook",
  source_id: "a source: a playbook position's, or a case-law publisher's",
  remove_source_ids: "playbook sources to remove",
  annotation_id: "a reader annotation",
  target_id:
    "what an annotation is on, read together with target_type (a decision or a statute)",
  time_entry_id: "a time entry",
  ids: "the listed records a list tool's page is kept to",
  timezone_id: "an IANA time zone",
  decision_id: "a case-law decision",
  decision_ids: "case-law decisions",
  consolidation_id: "one consolidated version of a statute",
  guidance_id: "a regulator guidance document",
  law_id: "a law in the Spanish official gazette",
  block_id: "a block of text inside a law or a document",
  base_upload_id: "the staged file a comparison starts from",
  target_upload_id: "the staged file a comparison ends at",
  resource_id:
    "an audit-log resource, read together with resource_type because the log spans every kind",
  request_id: "the request a feedback report is about",
  company_id: "a company's registration number in a business register",
  tax_id: "a tax registration number",
  vat_id: "a VAT registration number",
};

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

const DATE_NAME = /^(?:date|as_of)$|^date_(?:from|to|worked|of_birth)$|_date$/u;

/**
 * Date inputs that are not a plain ISO calendar date, each with the reason.
 * Everything else named like a date declares `format: "date"`.
 */
const DATE_INPUTS_THAT_ARE_NOT_A_CALENDAR_DATE: Readonly<
  Record<string, string>
> = {
  "list_audit_log.date_from":
    "an audit range bound is an ISO date-time, or an ISO date that covers its whole UTC day",
  "list_audit_log.date_to":
    "an audit range bound is an ISO date-time, or an ISO date that covers its whole UTC day",
  "save_contact.date_of_birth":
    "a birth date may be known only to the year or month, so it is read as a partial ISO date",
  "check_counterparty.subject.date_of_birth":
    "a birth date may be known only to the year or month, so it is read as a partial ISO date",
  "search_boe_legislation.date_from":
    "the publisher's YYYYMMDD, kept until this tool folds into search_legislation: a listed client already sends it",
  "search_boe_legislation.date_to":
    "the publisher's YYYYMMDD, kept until this tool folds into search_legislation: a listed client already sends it",
};

const declaresCalendarDate = (schema: unknown): boolean => {
  if (!isRecord(schema)) {
    return false;
  }
  if (schema["format"] === "date") {
    return true;
  }
  return SCHEMA_BRANCH_KEYWORDS.some((keyword) => {
    const branches = schema[keyword];
    return Array.isArray(branches) && branches.some(declaresCalendarDate);
  });
};

// --- filters and paging --------------------------------------------------

/**
 * Names a top-level input may not carry, with the name the surface settled
 * on. A caller that learned `query` on one search sends `query` to the next.
 */
const SUPERSEDED_INPUT_NAMES: Readonly<Record<string, string>> = {
  q: "query",
  search: "query",
  term: "query",
  keyword: "query",
  from: "date_from",
  to: "date_to",
  since: "date_from",
  until: "date_to",
  start_date: "date_from",
  end_date: "date_to",
  country_code: "country",
  nation: "country",
  lang: "language",
  locale_code: "language",
  page_size: "limit",
  per_page: "limit",
  max_results: "limit",
  offset: "cursor",
  page_token: "cursor",
  next_cursor: "cursor",
  resume_after: "<stream>_cursor",
  entity_id: "document_id",
};

/**
 * Top-level inputs that keep a second name for something the surface names
 * elsewhere, each with the reason it is not the same thing. Shrink only.
 */
const INPUT_NAME_EXCEPTIONS: Readonly<Record<string, string>> = {
  "read_case_law_decision.page":
    "a page number applies to every decision of a batch read and is random access, which one opaque cursor cannot express",
  "search_guidance.jurisdiction":
    "guidance is issued by supranational bodies too (EU), which are not a country",
};

/**
 * An input that continues something other than the next page: a search that
 * was still running hands back a token to collect the same page, not the
 * following one, so it is deliberately not a cursor.
 */
const NON_PAGING_CONTINUATIONS: ReadonlySet<string> = new Set([
  "continuation_token",
  "continuationToken",
]);

const INPUT_CURSOR_NAME = /^(?:[a-z]+_)*cursor$/u;
const OUTPUT_CURSOR_NAME = /^next(?:[A-Z][a-z]+)*Cursor$/u;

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

/**
 * Output subtrees that are the next call's input, echoed so the caller copies
 * rather than infers. They are input-shaped, so they keep input casing; each
 * entry names the call that accepts the echo.
 */
const ECHOED_INPUT_SUBTREES: Readonly<Record<string, string>> = {
  "create_template.fields": "configure_template_fields `fields`",
  "create_template.configure": "configure_template_fields",
  "configure_template_fields.fields": "configure_template_fields `fields`",
  "configure_template_fields.configure": "configure_template_fields",
  "prepare_file_comparison.next": "compare_documents",
  "prepare_file_comparison_from_links.next": "compare_documents",
  "prepare_feedback.report": "submit_feedback",
  "prepare_feedback.approval_token": "submit_feedback `approval_token`",
};

/**
 * Snake_case output keys still to be renamed. Shrink only.
 *
 * The Spanish gazette tool passes the publisher's own field names through.
 */
const SNAKE_CASE_OUTPUT_DEBT: readonly string[] = [
  "search_boe_legislation.data.diario_numero",
  "search_boe_legislation.data.estado_consolidacion",
  "search_boe_legislation.data.fecha_actualizacion",
  "search_boe_legislation.data.fecha_disposicion",
  "search_boe_legislation.data.fecha_publicacion",
  "search_boe_legislation.data.fecha_vigencia",
  "search_boe_legislation.data.numero_oficial",
  "search_boe_legislation.data.url_eli",
  "search_boe_legislation.data.url_html_consolidada",
  "search_boe_legislation.data.vigencia_agotada",
];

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
 * with its holder lookup, adds 73; its facility search is a capability.
 */
const MODEL_VISIBLE_TOOL_CEILING = 80;
const MODEL_VISIBLE_TOKEN_CEILING = 59_761;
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

describe("MCP deprecated aliases", () => {
  test("every alias is listed beside the name that replaced it", () => {
    const listed = {
      input: new Set(wireInputProperties.map(({ path }) => path)),
      output: new Set(wireOutputProperties.map(({ path }) => path)),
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
        payloadEntriesAt(payloadSchema, alias.within).some(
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
      "An id input is named outside ID_INPUT_NAMES. A caller reuses the id name another tool taught it, so one concept has one name: reuse the listed name, or add the new concept with what it identifies.",
    ).toEqual([]);
  });

  test("every listed id name is still used", () => {
    const used = new Set(inputProperties.map(({ name }) => name));
    expect(
      Object.keys(ID_INPUT_NAMES).filter((name) => !used.has(name)),
      "An id name no tool takes any more stays in ID_INPUT_NAMES. Remove it, so the list is the surface's vocabulary and not its history.",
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
    const notCalendarDates = uniqueSorted(
      inputProperties
        .filter(
          ({ name, schema }) =>
            DATE_NAME.test(name) && !declaresCalendarDate(schema),
        )
        .map(({ path }) => path),
    );
    expect(
      notCalendarDates,
      'A date input does not declare format "date". Every date on this surface is ISO YYYY-MM-DD, which is also what lets the shared reader repair the spellings a model writes; a publisher\'s own format is converted in the handler. State the reason in DATE_INPUTS_THAT_ARE_NOT_A_CALENDAR_DATE if the value really is something else.',
    ).toEqual(Object.keys(DATE_INPUTS_THAT_ARE_NOT_A_CALENDAR_DATE).toSorted());

    const compactDates = uniqueSorted(
      inputProperties
        .filter(
          ({ path, schema }) =>
            !(path in DATE_INPUTS_THAT_ARE_NOT_A_CALENDAR_DATE) &&
            isRecord(schema) &&
            typeof schema["description"] === "string" &&
            /YYYYMMDD|DD\.MM\.YYYY|MM\/DD\/YYYY/u.test(schema["description"]),
        )
        .map(({ path }) => path),
    );
    expect(
      compactDates,
      "An input describes a date format other than ISO. Take YYYY-MM-DD and convert it for the upstream in the handler.",
    ).toEqual([]);
  });

  test("a filter or paging input uses the name the surface settled on", () => {
    const superseded = uniqueSorted(
      inputProperties
        .filter(
          ({ depth, name, path }) =>
            depth === 0 &&
            (name in SUPERSEDED_INPUT_NAMES ||
              name === "page" ||
              name === "jurisdiction") &&
            !(path in INPUT_NAME_EXCEPTIONS),
        )
        .map(
          ({ path, name }) =>
            `${path} (use ${SUPERSEDED_INPUT_NAMES[name] ?? "the settled name"})`,
        ),
    );
    expect(
      superseded,
      "A top-level input carries a name this surface replaced. A caller sends the name the last tool taught it, so a second spelling is a validation error on the first attempt.",
    ).toEqual([]);

    const exceptionsInUse = new Set(inputProperties.map(({ path }) => path));
    expect(
      Object.keys(INPUT_NAME_EXCEPTIONS).filter(
        (path) => !exceptionsInUse.has(path),
      ),
      "An INPUT_NAME_EXCEPTIONS entry names an input that no longer exists. Remove it.",
    ).toEqual([]);
  });

  test("paging continues by cursor, and a second stream by <stream>_cursor", () => {
    const inputs = uniqueSorted(
      inputProperties
        .filter(
          ({ name }) =>
            /cursor|token$/u.test(name) &&
            name !== "approval_token" &&
            !NON_PAGING_CONTINUATIONS.has(name) &&
            !INPUT_CURSOR_NAME.test(name),
        )
        .map(({ path }) => path),
    );
    expect(
      inputs,
      "A paging input is not `cursor` or `<stream>_cursor`. One rule is stated at connect time, so every tool continues the same way.",
    ).toEqual([]);

    const outputs = uniqueSorted(
      outputProperties
        .filter(
          ({ name, path }) =>
            /cursor/iu.test(name) &&
            !OUTPUT_CURSOR_NAME.test(name) &&
            !isInsideEchoedInput(path),
        )
        .map(({ path }) => path),
    );
    expect(
      outputs,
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
    expect(
      visible.length,
      `The default audience hands a model ${String(visible.length)} tools; the ceiling is ${String(MODEL_VISIBLE_TOOL_CEILING)} and the target ${String(MODEL_VISIBLE_TOOL_TARGET)}. Every tool is read at connect whether or not the task needs it: merge into an existing tool, or move a rarely used one behind the capability tools.`,
    ).toBeLessThanOrEqual(MODEL_VISIBLE_TOOL_CEILING);
    expect(
      tokens,
      `The default audience's tool list is an estimated ${String(tokens)} tokens at connect; the ceiling is ${String(MODEL_VISIBLE_TOKEN_CEILING)} and the target ${String(MODEL_VISIBLE_TOKEN_TARGET)}. Shorten the description or the schema before adding to it.`,
    ).toBeLessThanOrEqual(MODEL_VISIBLE_TOKEN_CEILING);
    expect(MODEL_VISIBLE_TOOL_TARGET).toBeLessThan(MODEL_VISIBLE_TOOL_CEILING);
    expect(MODEL_VISIBLE_TOKEN_TARGET).toBeLessThan(
      MODEL_VISIBLE_TOKEN_CEILING,
    );
  });
});

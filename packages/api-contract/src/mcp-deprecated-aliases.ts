import { panic } from "better-result";

import {
  MCP_LIST_DETAIL_INPUT,
  MCP_LIST_IDS_INPUT,
  MCP_LIST_ITEM_DETAIL,
} from "./mcp-list-selection";
import type { STELLA_MCP_TOOL_NAMES } from "./mcp-tool-names.gen";

/**
 * Every name the MCP surface replaced and still answers to, in one table,
 * with the rule for an input that arrives under an old name. The server
 * applies both to a call and to its listing; an app that reads a call's
 * arguments from its host applies the same rule, because the host hands it
 * the arguments as the caller wrote them. The file delivery outputs and
 * tools kept for one release are the second list:
 * `FILE_DELIVERY_LEGACY_PATHS` in `apps/api/src/lib/file-delivery/output-aliases.ts`.
 *
 * A client that listed the tools before a rename keeps sending the old input
 * name and reading the old output key until it lists again. For one stable
 * release each old name therefore stays valid: an input is accepted under
 * either name (both only when they agree) and reaches the handler under the
 * new one, and an output carries the value under both keys. Handlers,
 * projections and the in-app chat only ever see the new names.
 *
 * MCP_SURFACE_FOLLOW_UP: the change that follows the next stable release
 * - deletes every row below, and this module with the last of them: the
 *   renamed keys and, in `MCP_DEPRECATED_SINGLE_READS`, each list tool's own
 *   id input with the top-level keys its one-record answer had;
 * - takes ISO dates on search_boe_legislation `date_from`/`date_to` and
 *   converts them for the publisher in the handler;
 * - moves list_audit_log, update_organization_settings,
 *   set_practice_jurisdictions, add_matter_member and remove_matter_member
 *   behind the capability tools on the default audience;
 * - folds the file-comparison staging tools into the fewest single-intent
 *   tools, and search_boe_legislation into search_legislation/read_statute;
 * - stops listing the generic `search`/`fetch` where the named tools serve;
 * - names the output ids `outputIdNameDebt` still lists as inputs name
 *   them; an id renamed with a row below keeps only its new key once the
 *   row goes;
 * - drops fill_template `output_mode` (text|docx): fill_template returns a
 *   FileDelivery, with its text only through `include_text`;
 * - switches the REST handlers that spread `fileDeliveryOutputAliases`
 *   (reports/exports/get, skills/export, style-sets/download, templates/get,
 *   templates/versions) to FileDelivery, with their web, desktop and CLI
 *   consumers in the same change: REST has no listed clients to wait for;
 * - drops the chat's replay of earlier input names and output keys
 *   (`withCurrentOutputNames`) with the rows they read;
 * - deletes `MCP_RETIRED_KEYS`: search_case_law and search_legislation
 *   stop declaring `continuation_token` and the running answer's
 *   `continuationToken`, `partial`, `phase` and `retryAfterMs`;
 * - renames `document_id` to `consolidation_id` in the provision anchors
 *   read_case_law_decision_blocks serves and preview_cited_provision takes
 *   back: an open reader parses each page strictly and the page is packed
 *   to a character bound, so that key can neither change nor be doubled
 *   while a reader of the previous release may still be open;
 * - lists each renamed required input as required again: while two names
 *   answer, the listing requires neither, because an `anyOf` of the two is
 *   read by the release comparison as every other input removed. Listing
 *   the either-name requirement sooner needs that comparison to read an
 *   `anyOf` of required alternatives over unchanged properties as a
 *   widening.
 * Each of these removes or tightens something a listed client may still
 * send, which is why none of them ships beside the aliases. Until then the
 * names they leave are listed under `exceptions` in the API's
 * `surface-vocabulary.json`, which only shrinks.
 *
 * Removing an alias is deleting its row. Nothing else names an old spelling:
 * that test refuses a superseded name anywhere on the wire unless a row here
 * declares it.
 */
export type McpDeprecatedAlias = {
  tool: (typeof STELLA_MCP_TOOL_NAMES)[number];
  side: "input" | "output";
  /**
   * The object that holds the renamed key, as property names from the top of
   * the arguments or the payload; `[]` steps into each item of an array.
   */
  within: readonly string[];
  old: string;
  new: string;
  /**
   * What a client sends under the name it is not setting: `null` or `""`
   * for an id, a filter, a date or a cursor, which never take either as a
   * value; only `""` for a condition, whose `null` states there is none.
   */
  placeholders: "null or empty" | "empty";
  removeAfter: "next stable release";
};

type AliasedTool = McpDeprecatedAlias["tool"];

const TOP_LEVEL: readonly string[] = [];

const inputAlias = (
  tool: AliasedTool,
  old: string,
  replacement: string,
  within: readonly string[] = TOP_LEVEL,
): McpDeprecatedAlias => ({
  tool,
  side: "input",
  within,
  old,
  new: replacement,
  placeholders: "null or empty",
  removeAfter: "next stable release",
});

const outputAlias = (
  tool: AliasedTool,
  old: string,
  replacement: string,
  within: readonly string[] = TOP_LEVEL,
): McpDeprecatedAlias => ({
  tool,
  side: "output",
  within,
  old,
  new: replacement,
  placeholders: "null or empty",
  removeAfter: "next stable release",
});

export const MCP_DEPRECATED_ALIASES: readonly McpDeprecatedAlias[] = [
  // A matter document is `document_id` on every input.
  inputAlias("read_document", "entity_id", "document_id"),
  inputAlias("save_document", "entity_id", "document_id"),
  inputAlias("delete_document", "entity_id", "document_id"),
  inputAlias("upload_document_version", "entity_id", "document_id"),
  inputAlias("open_document_version_upload", "entity_id", "document_id"),
  inputAlias("set_field_value", "entity_id", "document_id"),
  inputAlias("reformat_into_template", "entity_id", "document_id"),
  inputAlias("save_filled_template", "entity_id", "document_id"),
  inputAlias("read_content_across_matters", "entity_id", "document_id"),
  inputAlias("list_time_entries", "entity_id", "document_id"),
  inputAlias("save_time_entry", "entity_id", "document_id"),
  // Guidance and statute consolidations have their own id names.
  inputAlias("read_guidance", "document_id", "guidance_id"),
  outputAlias("search_guidance", "documentId", "guidanceId", ["results", "[]"]),
  outputAlias("read_guidance", "documentId", "guidanceId", ["guidance"]),
  outputAlias("search_guidance", "publisherUrl", "source_url", [
    "results",
    "[]",
  ]),
  outputAlias("read_guidance", "publisherUrl", "source_url", ["guidance"]),
  outputAlias("lookup_court_proceeding", "sourceUrl", "source_url", [
    "proceeding",
  ]),
  outputAlias("check_counterparty", "sourceUrl", "source_url", [
    "lists",
    "[]",
    "possibleMatches",
    "[]",
  ]),
  outputAlias("read_case_law_decision", "sourceUrl", "source_url", [
    "items",
    "[]",
    "decision",
    "bodySource",
  ]),
  outputAlias("read_case_law_decision", "sourceUrl", "source_url", [
    "items",
    "[]",
    "decision",
    "bodySource",
    "provenance",
    "records",
    "[]",
  ]),
  inputAlias("read_statute_provisions", "document_id", "consolidation_id", [
    "items",
    "[]",
  ]),
  // An output id is named as the input that takes it: a matter document
  // `documentId`, its version `versionId`, a matter `matterId`, a matter's
  // contact link `matterContactId`.
  outputAlias("read_document", "entityId", "documentId"),
  outputAlias("open_document_version_upload", "entityId", "documentId"),
  outputAlias("open_document_version_upload", "workspaceId", "matterId"),
  outputAlias("upload_document_version", "entityId", "documentId", [
    "finalizedResult",
  ]),
  outputAlias("upload_document_version", "entityVersionId", "versionId", [
    "finalizedResult",
  ]),
  outputAlias("reformat_into_template", "entityId", "documentId"),
  outputAlias("reformat_into_template", "entityVersionId", "versionId"),
  outputAlias("save_filled_template", "entityId", "documentId"),
  outputAlias("save_filled_template", "entityVersionId", "versionId"),
  outputAlias("read_content_across_matters", "entityId", "documentId"),
  outputAlias("read_content_across_matters", "workspaceId", "matterId"),
  outputAlias("read_content_across_matters", "entityId", "documentId", [
    "attachments",
    "[]",
  ]),
  outputAlias("search_across_matters", "entityId", "documentId", [
    "hits",
    "[]",
  ]),
  outputAlias("search_across_matters", "workspaceId", "matterId", [
    "hits",
    "[]",
  ]),
  outputAlias("link_matter_contact", "workspaceContactId", "matterContactId"),
  // A full read's matter detail, and the earlier one-matter answer's own
  // `contacts` and `overview`, which are copies of that detail.
  outputAlias("list_matters", "workspaceContactId", "matterContactId", [
    "matters",
    "[]",
    "detail",
    "contacts",
    "[]",
  ]),
  outputAlias("list_matters", "workspaceContactId", "matterContactId", [
    "contacts",
    "[]",
  ]),
  outputAlias("list_matters", "entityId", "documentId", [
    "matters",
    "[]",
    "detail",
    "overview",
    "recentEntities",
    "[]",
  ]),
  outputAlias("list_matters", "entityId", "documentId", [
    "overview",
    "recentEntities",
    "[]",
  ]),
  // A described field echoes its configure entry, so its condition is
  // `visible_when` on both sides.
  // Its `null` states a field under no condition, so it is a value.
  {
    ...inputAlias("configure_template_fields", "visibleWhen", "visible_when", [
      "fields",
      "[]",
    ]),
    placeholders: "empty",
  },
  outputAlias("create_template", "visibleWhen", "visible_when", [
    "fields",
    "[]",
  ]),
  outputAlias("configure_template_fields", "visibleWhen", "visible_when", [
    "fields",
    "[]",
  ]),
  // A full read's template detail, and the earlier one-template answer's
  // own `fields`, which are cloned from that detail apart from it.
  outputAlias("list_templates", "visibleWhen", "visible_when", [
    "templates",
    "[]",
    "detail",
    "fields",
    "[]",
  ]),
  outputAlias("list_templates", "visibleWhen", "visible_when", [
    "fields",
    "[]",
  ]),
  // Filters.
  inputAlias("list_contacts", "q", "query"),
  inputAlias("list_audit_log", "from", "date_from"),
  inputAlias("list_audit_log", "to", "date_to"),
  // A second stream pages by `<stream>_cursor` and `next<Stream>Cursor`.
  inputAlias("read_case_law_decision", "resume_after", "matches_cursor"),
  outputAlias("read_case_law_decision", "resumeAfter", "nextMatchesCursor", [
    "items",
    "[]",
    "decision",
    "matches",
  ]),
  outputAlias("read_document", "versionsNextCursor", "nextVersionsCursor"),
  // Payload keys are camelCase.
  outputAlias("fill_template", "decided_by", "decidedBy", ["decisions", "[]"]),
  outputAlias("preview_template_conditions", "decided_by", "decidedBy", [
    "conditions",
    "[]",
  ]),
  outputAlias("prepare_feedback", "redacted_fields", "redactedFields"),
  outputAlias("prepare_feedback", "next_step", "nextStep"),
  outputAlias("submit_feedback", "next_step", "nextStep"),
];

/** Where one key of the earlier one-record answer is read from the listed record. */
export type McpSingleReadLegacyKey =
  | { key: string; from: "item" }
  | { key: string; from: "detail" }
  | { key: string; from: "detail-field"; field: string }
  | { key: string; from: "item-field"; field: string }
  | {
      key: string;
      from: "fields";
      item: readonly string[];
      detail: readonly string[];
    };

/**
 * A list tool that used to read one record through an id input of its own.
 * That input now means `ids: [id]` with `detail: "full"`. A call that still
 * sends it is answered with the page every caller gets and, beside it, the
 * top-level keys the earlier answer had, each read from the one listed record.
 */
export type McpDeprecatedSingleRead = {
  tool: AliasedTool;
  old: string;
  /** The key of the page's records. */
  items: string;
  legacy: readonly McpSingleReadLegacyKey[];
  removeAfter: "next stable release";
};

const singleRead = (
  tool: AliasedTool,
  old: string,
  items: string,
  legacy: readonly McpSingleReadLegacyKey[],
): McpDeprecatedSingleRead => ({
  tool,
  old,
  items,
  legacy,
  removeAfter: "next stable release",
});

const detailFields = (...fields: readonly string[]): McpSingleReadLegacyKey[] =>
  fields.map((field) => ({ key: field, from: "detail-field", field }));

export const MCP_DEPRECATED_SINGLE_READS: readonly McpDeprecatedSingleRead[] = [
  singleRead("list_matters", "matter_id", "matters", [
    {
      key: "matter",
      from: "fields",
      item: ["id", "name", "reference", "status"],
      detail: ["clientName"],
    },
    ...detailFields("overview", "contacts", "contactsOverflow", "members"),
  ]),
  singleRead("list_tasks", "task_id", "tasks", [
    { key: "task", from: "detail" },
  ]),
  singleRead("list_clauses", "clause_id", "clauses", [
    { key: "clause", from: "detail" },
    { key: "version", from: "item-field", field: "version" },
  ]),
  singleRead("list_playbooks", "playbook_id", "items", [
    { key: "playbook", from: "detail" },
  ]),
  singleRead(
    "list_templates",
    "template_id",
    "templates",
    detailFields(
      "name",
      "fields",
      "conditions",
      "computed",
      "arrays",
      "warnings",
      "configure",
    ),
  ),
  // A time entry's row is the whole entry: a full read adds no `detail`.
  singleRead("list_time_entries", "time_entry_id", "entries", [
    { key: "entry", from: "item" },
  ]),
  singleRead("list_invoices", "invoice_id", "invoices", [
    { key: "invoice", from: "detail" },
  ]),
];

export const mcpDeprecatedSingleReadFor = (
  toolName: string,
): McpDeprecatedSingleRead | undefined =>
  MCP_DEPRECATED_SINGLE_READS.find((row) => row.tool === toolName);

/**
 * A key a release removed with nothing in its place. A client that listed the
 * tools before keeps a schema naming it, so for one stable release the
 * listing still declares it, as the earlier release listed it: an input is
 * accepted and dropped before the handler, and an output key is declared and
 * never served. Removing one is deleting its row, after the first stable
 * release that no longer declares the key (MCP_SURFACE_FOLLOW_UP).
 */
export type McpRetiredKey = {
  tool: AliasedTool;
  side: McpDeprecatedAlias["side"];
  /** A top-level key of the arguments or the payload. */
  key: string;
  /** The key's JSON Schema on the listing. */
  schema: Readonly<Record<string, unknown>>;
  removeAfter: "next stable release";
};

const retiredKey = (
  tool: AliasedTool,
  side: McpRetiredKey["side"],
  key: string,
  schema: McpRetiredKey["schema"],
): McpRetiredKey => ({
  tool,
  side,
  key,
  schema,
  removeAfter: "next stable release",
});

/**
 * The keys of an answer that outlived its call, retired once every public
 * search answers within it. A client of the earlier release repeats a running
 * call with its token; that call now runs the search, so the token is ignored.
 */
const retiredSearchContinuation = (
  tool: AliasedTool,
  partial: McpRetiredKey["schema"],
): McpRetiredKey[] => [
  retiredKey(tool, "input", "continuation_token", {
    type: "string",
    description: "Ignored; the search answers in this call.",
  }),
  retiredKey(tool, "output", "continuationToken", { type: "string" }),
  retiredKey(tool, "output", "partial", partial),
  retiredKey(tool, "output", "phase", {
    examples: ["queued", "running", "not_started"],
    type: "string",
  }),
  retiredKey(tool, "output", "retryAfterMs", { type: "number" }),
];

export const MCP_RETIRED_KEYS: readonly McpRetiredKey[] = [
  ...retiredSearchContinuation("search_case_law", {
    type: ["object", "null"],
    properties: {
      finishedQueries: { type: "array", items: { type: "string" } },
      pendingQueries: { type: "array", items: { type: "string" } },
      decisions: {
        type: "array",
        items: { type: "object", additionalProperties: true },
      },
    },
    required: ["finishedQueries", "pendingQueries", "decisions"],
  }),
  ...retiredSearchContinuation("search_legislation", { type: "null" }),
];

/** One tool's retired keys for one side of the wire. */
export const mcpRetiredKeysFor = (
  toolName: string,
  side: McpRetiredKey["side"],
): readonly McpRetiredKey[] =>
  MCP_RETIRED_KEYS.filter((row) => row.tool === toolName && row.side === side);

/** One tool's rows for one side of the wire. */
export const mcpDeprecatedAliasesFor = (
  toolName: string,
  side: McpDeprecatedAlias["side"],
): readonly McpDeprecatedAlias[] =>
  MCP_DEPRECATED_ALIASES.filter(
    (alias) => alias.tool === toolName && alias.side === side,
  );

/** The `within` segment that steps into each item of an array. */
export const MCP_ALIAS_ARRAY_ITEMS = "[]";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type McpAliasIssue = { path: string; message: string };

/** The refusal for an input stated under both names with different values. */
export const mcpAliasConflictMessage = ({
  old,
  new: replacement,
}: Pick<McpDeprecatedAlias, "old" | "new">): string =>
  `${old} is a deprecated alias of ${replacement} and the two disagree; send ${replacement} only.`;

/**
 * The alias row an array item states under both names, when it does. Such an
 * item is left as sent (see `resolveDeprecatedInputAliases`), so its tool
 * answers it with `mcpAliasConflictMessage` instead of a bare extra-key error.
 */
export const mcpItemAliasConflict = (
  toolName: string,
  item: unknown,
): McpDeprecatedAlias | undefined =>
  isRecord(item)
    ? mcpDeprecatedAliasesFor(toolName, "input").find(
        (alias) =>
          alias.within.includes(MCP_ALIAS_ARRAY_ITEMS) &&
          alias.old in item &&
          alias.new in item,
      )
    : undefined;

/**
 * What a client sends under a name it is not setting, as the alias states
 * it; the handler's own schema decides about a placeholder that arrives
 * alone, under whichever name.
 */
const isUnset = (
  value: unknown,
  placeholders: McpDeprecatedAlias["placeholders"] = "null or empty",
): boolean =>
  value === undefined ||
  value === "" ||
  (value === null && placeholders === "null or empty");

/** Arguments are JSON, so two of them agree when they serialize alike. */
const agree = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

/** The records a path reaches, each with where it sits (`items[2]`). */
const locatedRecordsAt = (
  value: unknown,
  path: readonly string[],
  at: string,
): { record: Record<string, unknown>; path: string }[] => {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return isRecord(value) ? [{ record: value, path: at }] : [];
  }
  if (segment === MCP_ALIAS_ARRAY_ITEMS) {
    return Array.isArray(value)
      ? value.flatMap((item: unknown, index) =>
          locatedRecordsAt(item, rest, `${at}[${String(index)}]`),
        )
      : [];
  }
  return isRecord(value)
    ? locatedRecordsAt(
        value[segment],
        rest,
        at === "" ? segment : `${at}.${segment}`,
      )
    : [];
};

/** A value with the row's old key renamed wherever the row's path reaches. */
const renamedAt = (
  value: unknown,
  path: readonly string[],
  alias: McpDeprecatedAlias,
): unknown => {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return isRecord(value) && alias.old in value && !(alias.new in value)
      ? Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [
            key === alias.old ? alias.new : key,
            entry,
          ]),
        )
      : value;
  }
  if (segment === MCP_ALIAS_ARRAY_ITEMS) {
    return Array.isArray(value)
      ? value.map((item: unknown) => renamedAt(item, rest, alias))
      : value;
  }
  return isRecord(value) && segment in value
    ? { ...value, [segment]: renamedAt(value[segment], rest, alias) }
    : value;
};

/**
 * A result stored before an output key was renamed, read under the names
 * that replaced them: each old key whose replacement is absent is moved to
 * it. A chat transcript keeps a tool's result as it was answered, so a reload
 * reads an earlier answer through this. The input is left unchanged.
 */
export const withCurrentOutputNames = (
  toolName: string,
  output: unknown,
): unknown => {
  let current = output;
  for (const alias of mcpDeprecatedAliasesFor(toolName, "output")) {
    current = renamedAt(current, alias.within, alias);
  }
  return current;
};

/**
 * Arguments with every retired input dropped and every deprecated input name
 * moved to the name that replaced it. A call carrying both names of one input with different values is
 * refused: choosing one would hide which the caller meant. Inside an array
 * item the refusal is that item's alone (see below).
 */
export const resolveDeprecatedInputAliases = (
  toolName: string,
  args: Record<string, unknown>,
):
  | {
      ok: true;
      value: Record<string, unknown>;
      /** Set when the call read one record through the tool's earlier id input. */
      singleRead?: McpDeprecatedSingleRead;
    }
  | { ok: false; issues: McpAliasIssue[] } => {
  const retired = mcpRetiredKeysFor(toolName, "input");
  const sent = retired.some(({ key }) => key in args)
    ? Object.fromEntries(
        Object.entries(args).filter(
          ([key]) => !retired.some((row) => row.key === key),
        ),
      )
    : args;
  const aliases = mcpDeprecatedAliasesFor(toolName, "input");
  const single = mcpDeprecatedSingleReadFor(toolName);
  if (aliases.length === 0 && (single === undefined || !(single.old in sent))) {
    return { ok: true, value: sent };
  }
  let value: Record<string, unknown> = structuredClone(sent);
  const issues: McpAliasIssue[] = [];
  let readOne: McpDeprecatedSingleRead | undefined;
  if (single !== undefined && single.old in value) {
    const old = value[single.old];
    Reflect.deleteProperty(value, single.old);
    if (!isUnset(old)) {
      const ids = value[MCP_LIST_IDS_INPUT];
      const detail = value[MCP_LIST_DETAIL_INPUT];
      if (
        (!isUnset(ids) && !agree(ids, [old])) ||
        (!isUnset(detail) && detail !== "full")
      ) {
        issues.push({
          path: single.old,
          message: `${single.old} is the deprecated way to read one record and disagrees with ${MCP_LIST_IDS_INPUT} or ${MCP_LIST_DETAIL_INPUT}; send ${MCP_LIST_IDS_INPUT} with ${MCP_LIST_DETAIL_INPUT} "full" only.`,
        });
      } else {
        value = {
          ...value,
          [MCP_LIST_IDS_INPUT]: [old],
          [MCP_LIST_DETAIL_INPUT]: "full",
        };
        readOne = single;
      }
    }
  }
  for (const alias of aliases) {
    for (const { record, path } of locatedRecordsAt(value, alias.within, "")) {
      if (!(alias.old in record)) {
        continue;
      }
      const old = record[alias.old];
      const current = record[alias.new];
      // The record is this call's own clone of the arguments.
      Reflect.deleteProperty(record, alias.old);
      if (isUnset(old, alias.placeholders) && alias.new in record) {
        // A client that fills every declared input sends the name it is
        // not using as a placeholder; the other name carries the value.
        continue;
      }
      if (
        alias.new in record &&
        !isUnset(current, alias.placeholders) &&
        !agree(current, old)
      ) {
        if (alias.within.includes(MCP_ALIAS_ARRAY_ITEMS)) {
          // A batch answers each item on its own, so a disagreement inside
          // one item stays with it: the item keeps both names as sent and
          // its own validation refuses the extra key, while its siblings
          // are still read.
          record[alias.old] = old;
          continue;
        }
        issues.push({
          path: path === "" ? alias.old : `${path}.${alias.old}`,
          message: mcpAliasConflictMessage(alias),
        });
        continue;
      }
      // Both names with one value is an object a response served under both
      // keys, passed back unchanged; it is the same input stated twice.
      record[alias.new] = old;
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return readOne === undefined
    ? { ok: true, value }
    : { ok: true, value, singleRead: readOne };
};

const pick = (
  source: unknown,
  fields: readonly string[],
): Record<string, unknown> =>
  isRecord(source)
    ? Object.fromEntries(
        fields.flatMap((field) =>
          field in source ? [[field, source[field]]] : [],
        ),
      )
    : {};

/**
 * The top-level keys the earlier one-record answer had, read from the one
 * record of the page that replaced it. A key whose source the record does not
 * carry is left out, as the earlier answer left it out.
 */
export const legacySingleReadKeys = (
  row: McpDeprecatedSingleRead,
  payload: Record<string, unknown>,
): Record<string, unknown> => {
  const items = payload[row.items];
  const item: unknown = Array.isArray(items) ? items[0] : undefined;
  if (!isRecord(item)) {
    return {};
  }
  const detail = item[MCP_LIST_ITEM_DETAIL];
  return Object.fromEntries(
    row.legacy.flatMap((source) => {
      const value = legacyValue(source, item, detail);
      return value === undefined ? [] : [[source.key, value]];
    }),
  );
};

const legacyValue = (
  source: McpSingleReadLegacyKey,
  item: Record<string, unknown>,
  detail: unknown,
): unknown => {
  switch (source.from) {
    case "item": {
      return item;
    }
    case "detail": {
      return detail;
    }
    case "detail-field": {
      return isRecord(detail) ? detail[source.field] : undefined;
    }
    case "item-field": {
      return item[source.field];
    }
    case "fields": {
      return isRecord(detail)
        ? { ...pick(item, source.item), ...pick(detail, source.detail) }
        : undefined;
    }
    default: {
      source satisfies never;
      return panic("Unknown legacy key source");
    }
  }
};

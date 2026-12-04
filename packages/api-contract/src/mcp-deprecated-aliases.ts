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
 * - deletes every row below, and this module with the last of them;
 * - takes ISO dates on search_boe_legislation `date_from`/`date_to` and
 *   converts them for the publisher in the handler;
 * - moves list_audit_log, update_organization_settings,
 *   set_practice_jurisdictions, add_matter_member and remove_matter_member
 *   behind the capability tools on the default audience;
 * - folds the file-comparison staging tools into the fewest single-intent
 *   tools, and search_boe_legislation into search_legislation/read_statute;
 * - stops listing the generic `search`/`fetch` where the named tools serve;
 * - names an id in an output as it is named in an input (`entityId`, the
 *   statute `documentId`);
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
 * The exception lists in the API's `surface-consistency.test.ts` are meant
 * to only shrink; comparing them, the output-casing debt among them, with
 * the merge base belongs with the repository's other shrink-only lists, as
 * does checking each echoed subtree against the input that receives it.
 * Each of these removes or tightens something a listed client may still
 * send, which is why none of them ships beside the aliases.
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
  inputAlias("read_statute_provisions", "document_id", "consolidation_id", [
    "items",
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
 * What a client sends under a name it is not setting. Every aliased input is
 * an id, a filter, a date or a cursor, for which the empty string is never a
 * value; the handler's own schema decides about a placeholder that arrives
 * alone, under whichever name.
 */
const isUnset = (value: unknown): boolean =>
  value === undefined || value === null || value === "";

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

/**
 * Arguments with every deprecated input name moved to the name that replaced
 * it. A call carrying both names of one input with different values is
 * refused: choosing one would hide which the caller meant. Inside an array
 * item the refusal is that item's alone (see below).
 */
export const resolveDeprecatedInputAliases = (
  toolName: string,
  args: Record<string, unknown>,
):
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; issues: McpAliasIssue[] } => {
  const aliases = mcpDeprecatedAliasesFor(toolName, "input");
  if (aliases.length === 0) {
    return { ok: true, value: args };
  }
  const value: Record<string, unknown> = structuredClone(args);
  const issues: McpAliasIssue[] = [];
  for (const alias of aliases) {
    for (const { record, path } of locatedRecordsAt(value, alias.within, "")) {
      if (!(alias.old in record)) {
        continue;
      }
      const old = record[alias.old];
      const current = record[alias.new];
      // The record is this call's own clone of the arguments.
      Reflect.deleteProperty(record, alias.old);
      if (isUnset(old) && alias.new in record) {
        // A client that fills every declared input sends the name it is
        // not using as a placeholder; the other name carries the value.
        continue;
      }
      if (alias.new in record && !isUnset(current) && !agree(current, old)) {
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
  return issues.length === 0 ? { ok: true, value } : { ok: false, issues };
};

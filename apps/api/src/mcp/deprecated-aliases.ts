import type { CallToolResult } from "@modelcontextprotocol/server";
import { isDeepStrictEqual } from "node:util";

import { isRecord } from "@/api/lib/type-guards";
import type { McpToolName } from "@/api/mcp/static-tool-names";
import type {
  McpToolInputSchema,
  McpToolOutputSchema,
} from "@/api/mcp/tool-types";

/**
 * Every name this surface replaced and still answers to, in one table.
 *
 * A client that listed the tools before a rename keeps sending the old input
 * name and reading the old output key until it lists again. For one stable
 * release each old name therefore stays valid: an input is accepted under
 * either name (both only when they agree) and reaches the handler under the
 * new one, and an
 * output carries the value under both keys. Handlers, projections and the
 * in-app chat only ever see the new names.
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
 * - lists each renamed required input as required again: while two names
 *   answer, the listing requires neither, because an `anyOf` of the two is
 *   read by the release comparison as every other input removed.
 * The exception lists in `surface-consistency.test.ts` are meant to only
 * shrink; comparing them with the merge base belongs with the repository's
 * other shrink-only lists, not here.
 * Each of these removes or tightens something a listed client may still
 * send, which is why none of them ships beside the aliases.
 *
 * Removing an alias is deleting its row. Nothing else names an old spelling:
 * `surface-consistency.test.ts` refuses a superseded name anywhere on the
 * wire unless a row here declares it.
 */
export type McpDeprecatedAlias = {
  tool: McpToolName;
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

const TOP_LEVEL: readonly string[] = [];

const inputAlias = (
  tool: McpToolName,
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
  tool: McpToolName,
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
  // read_case_law_decision_blocks echoes `consolidation_id` in its anchors
  // and has no row: its only reader is the app served with this server, the
  // page is packed to a character bound a second key would exceed, and a
  // reader that predates the rename cannot parse the new key either way.
  inputAlias("read_statute_provisions", "document_id", "consolidation_id", [
    "items",
    "[]",
  ]),
  inputAlias("preview_cited_provision", "document_id", "consolidation_id", [
    "provision",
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

const aliasesFor = (
  toolName: string,
  side: McpDeprecatedAlias["side"],
): readonly McpDeprecatedAlias[] =>
  MCP_DEPRECATED_ALIASES.filter(
    (alias) => alias.tool === toolName && alias.side === side,
  );

const ARRAY_ITEMS = "[]";

/** The records a path reaches inside a value, every array item included. */
const recordsAt = (
  value: unknown,
  path: readonly string[],
): Record<string, unknown>[] => {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return isRecord(value) ? [value] : [];
  }
  if (segment === ARRAY_ITEMS) {
    return Array.isArray(value)
      ? value.flatMap((item: unknown) => recordsAt(item, rest))
      : [];
  }
  return isRecord(value) ? recordsAt(value[segment], rest) : [];
};

const SCHEMA_BRANCH_KEYWORDS = ["allOf", "anyOf", "oneOf"] as const;

/** The object schemas a path reaches, through union branches and array items. */
const objectSchemasAt = (
  schema: unknown,
  path: readonly string[],
): Record<string, unknown>[] => {
  if (!isRecord(schema)) {
    return [];
  }
  const branches = SCHEMA_BRANCH_KEYWORDS.flatMap((keyword) => {
    const options = schema[keyword];
    return Array.isArray(options)
      ? options.flatMap((option: unknown) => objectSchemasAt(option, path))
      : [];
  });
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return isRecord(schema["properties"]) ? [schema, ...branches] : branches;
  }
  if (segment === ARRAY_ITEMS) {
    return [...objectSchemasAt(schema["items"], rest), ...branches];
  }
  const properties = schema["properties"];
  return [
    ...(isRecord(properties) ? objectSchemasAt(properties[segment], rest) : []),
    ...branches,
  ];
};

type AliasIssue = { path: string; message: string };

/**
 * What a client sends under a name it is not setting. Every aliased input is
 * an id, a filter, a date or a cursor, for which the empty string is never a
 * value; the handler's own schema decides about a placeholder that arrives
 * alone, under whichever name.
 */
const isUnset = (value: unknown): boolean =>
  value === undefined || value === null || value === "";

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
  if (segment === ARRAY_ITEMS) {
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
 * refused: choosing one would hide which the caller meant.
 */
export const resolveDeprecatedInputAliases = (
  toolName: string,
  args: Record<string, unknown>,
):
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; issues: AliasIssue[] } => {
  const aliases = aliasesFor(toolName, "input");
  if (aliases.length === 0) {
    return { ok: true, value: args };
  }
  const value: Record<string, unknown> = structuredClone(args);
  const issues: AliasIssue[] = [];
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
      if (
        alias.new in record &&
        !isUnset(current) &&
        !isDeepStrictEqual(current, old)
      ) {
        issues.push({
          path: path === "" ? alias.old : `${path}.${alias.old}`,
          message: `${alias.old} is a deprecated alias of ${alias.new} and the two disagree; send ${alias.new} only.`,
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

/**
 * A listing is built per request from the same registry objects, so each
 * schema is widened once. A schema serves one tool and one side.
 */
const aliasedInputSchemas = new WeakMap<
  McpToolInputSchema,
  McpToolInputSchema
>();
const aliasedOutputSchemas = new WeakMap<
  McpToolOutputSchema,
  McpToolOutputSchema
>();

/** One tool's schema with a side's deprecated names declared beside the new ones. */
const withAliasProperties = <TSchema extends object>(
  toolName: string,
  side: McpDeprecatedAlias["side"],
  schema: TSchema,
  cache: WeakMap<TSchema, TSchema>,
): TSchema => {
  const aliases = aliasesFor(toolName, side);
  if (aliases.length === 0) {
    return schema;
  }
  const cached = cache.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  const next = structuredClone(schema);
  for (const alias of aliases) {
    for (const node of objectSchemasAt(next, alias.within)) {
      const properties = node["properties"];
      if (
        !isRecord(properties) ||
        !isRecord(properties[alias.new]) ||
        alias.old in properties
      ) {
        continue;
      }
      const required = node["required"];
      if (side === "input") {
        // The old name never declared a tighter value than it does here: the
        // value is validated under the new name after the move, so the alias
        // itself states no minimum length a past listing may have lacked.
        const { minLength: _minLength, ...accepted } = properties[alias.new];
        properties[alias.old] = {
          ...accepted,
          description: `Deprecated alias of ${alias.new}.`,
        };
        // Either name satisfies a required input, so the listing requires
        // neither; the call is still refused without one, because the
        // handler's own schema requires the name the value arrives under.
        // An `anyOf` of the two requirements would say so on the listing,
        // but the release comparison reads each branch as a whole object
        // and reports every other input as removed.
        if (Array.isArray(required)) {
          node["required"] = required.filter(
            (name: unknown) => name !== alias.new,
          );
        }
      } else {
        properties[alias.old] = properties[alias.new];
        if (Array.isArray(required) && required.includes(alias.new)) {
          node["required"] = [...required, alias.old];
        }
      }
    }
  }
  cache.set(schema, next);
  return next;
};

/** The advertised input schema, accepting each deprecated name beside its replacement. */
export const withDeprecatedInputAliasSchema = (
  toolName: string,
  inputSchema: McpToolInputSchema,
): McpToolInputSchema =>
  withAliasProperties(toolName, "input", inputSchema, aliasedInputSchemas);

/** The advertised output schema, declaring each deprecated key beside its replacement. */
export const withDeprecatedOutputAliasSchema = (
  toolName: string,
  outputSchema: McpToolOutputSchema,
): McpToolOutputSchema =>
  withAliasProperties(toolName, "output", outputSchema, aliasedOutputSchemas);

/**
 * A served result carrying each renamed output value under its deprecated key
 * as well. Applied to the finished wire result, after the handler's payload
 * has been validated against its own contract, so the contract stays the new
 * shape alone.
 */
export const withDeprecatedOutputAliases = (
  toolName: string,
  result: CallToolResult,
): CallToolResult => {
  const aliases = aliasesFor(toolName, "output");
  if (
    aliases.length === 0 ||
    result.isError === true ||
    !isRecord(result.structuredContent)
  ) {
    return result;
  }
  const structuredContent: Record<string, unknown> = structuredClone(
    result.structuredContent,
  );
  let changed = false;
  for (const alias of aliases) {
    for (const record of recordsAt(structuredContent, alias.within)) {
      if (alias.new in record && !(alias.old in record)) {
        record[alias.old] = record[alias.new];
        changed = true;
      }
    }
  }
  if (!changed) {
    return result;
  }
  const text = JSON.stringify(structuredContent);
  return {
    ...result,
    content: result.content.map((block, index) =>
      index === 0 && block.type === "text" ? { ...block, text } : block,
    ),
    structuredContent,
  };
};

import type { CallToolResult } from "@modelcontextprotocol/server";
import { panic } from "better-result";

import {
  legacySingleReadKeys,
  MCP_ALIAS_ARRAY_ITEMS,
  mcpDeprecatedAliasesFor,
  mcpDeprecatedSingleReadFor,
  mcpRetiredKeysFor,
} from "@stll/api-contract/mcp-deprecated-aliases";
import type {
  McpDeprecatedAlias,
  McpDeprecatedSingleRead,
  McpSingleReadLegacyKey,
} from "@stll/api-contract/mcp-deprecated-aliases";
import {
  MCP_LIST_IDS_INPUT,
  MCP_LIST_ITEM_DETAIL,
} from "@stll/api-contract/mcp-list-selection";

import { isRecord } from "@/api/lib/type-guards";
import type {
  McpToolInputSchema,
  McpToolOutputSchema,
} from "@/api/mcp/tool-types";
import {
  mcpOutputSchemaSource,
  publishMcpOutputSchemaPart,
} from "@/api/mcp/valibot-tool-definition";

/**
 * The server's side of the deprecated names: what the listing declares and
 * what a result carries. The table, and the rule for an input that arrives
 * under an old name, live in `@stll/api-contract/mcp-deprecated-aliases`,
 * where an app reading a call's arguments shares them.
 */

/** The records a path reaches inside a value, every array item included. */
const recordsAt = (
  value: unknown,
  path: readonly string[],
): Record<string, unknown>[] => {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return isRecord(value) ? [value] : [];
  }
  if (segment === MCP_ALIAS_ARRAY_ITEMS) {
    return Array.isArray(value)
      ? value.flatMap((item: unknown) => recordsAt(item, rest))
      : [];
  }
  return isRecord(value) ? recordsAt(value[segment], rest) : [];
};

/**
 * The arguments as a client of the previous release spelled them: each input
 * under the name it had before the rename. A request identified by its
 * arguments, such as an idempotent write, compares a receipt stored under
 * that spelling with a retry sent under the current one. `null` when no
 * renamed input is present.
 */
export const withEarlierInputNames = (
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> | null => {
  const aliases = mcpDeprecatedAliasesFor(toolName, "input");
  const earlier: Record<string, unknown> = structuredClone(args);
  let renamed = false;
  for (const alias of aliases) {
    for (const record of recordsAt(earlier, alias.within)) {
      if (alias.new in record && !(alias.old in record)) {
        record[alias.old] = record[alias.new];
        // The record is this call's own clone of the arguments.
        Reflect.deleteProperty(record, alias.new);
        renamed = true;
      }
    }
  }
  return renamed ? earlier : null;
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
  if (segment === MCP_ALIAS_ARRAY_ITEMS) {
    return [...objectSchemasAt(schema["items"], rest), ...branches];
  }
  const properties = schema["properties"];
  return [
    ...(isRecord(properties) ? objectSchemasAt(properties[segment], rest) : []),
    ...branches,
  ];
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

const propertiesOf = (schema: unknown): Record<string, unknown> => {
  const properties = isRecord(schema) ? schema["properties"] : undefined;
  return isRecord(properties) ? properties : {};
};

const pickProperties = (
  schema: unknown,
  fields: readonly string[],
): Record<string, unknown> => {
  const properties = propertiesOf(schema);
  return Object.fromEntries(
    fields.flatMap((field) =>
      field in properties ? [[field, properties[field]]] : [],
    ),
  );
};

const requiredAmong = (
  schema: unknown,
  fields: readonly string[],
): readonly string[] => {
  const required: unknown = isRecord(schema) ? schema["required"] : undefined;
  return Array.isArray(required)
    ? fields.filter((field) => required.includes(field))
    : [];
};

/** The schema of one key of the earlier one-record answer, from the listed record's. */
const legacyKeySchema = (
  source: McpSingleReadLegacyKey,
  item: unknown,
): unknown => {
  const detail = propertiesOf(item)[MCP_LIST_ITEM_DETAIL];
  switch (source.from) {
    case "item": {
      return item;
    }
    case "detail": {
      return detail;
    }
    case "detail-field": {
      return propertiesOf(detail)[source.field];
    }
    case "item-field": {
      return propertiesOf(item)[source.field];
    }
    case "fields": {
      const properties = {
        ...pickProperties(item, source.item),
        ...pickProperties(detail, source.detail),
      };
      // A field the listed record or its detail always carries is one the
      // earlier key always carried too.
      const required = [
        ...requiredAmong(item, source.item),
        ...requiredAmong(detail, source.detail),
      ];
      return {
        type: "object",
        properties,
        ...(required.length === 0 ? {} : { required }),
      };
    }
    default: {
      source satisfies never;
      return panic("Unknown legacy key source");
    }
  }
};

/**
 * The listing of a tool that used to read one record through its own id
 * input: that input beside `ids`, and the keys its answer had beside the page.
 */
const declareSingleRead = (
  single: McpDeprecatedSingleRead,
  side: McpDeprecatedAlias["side"],
  schema: object,
  full: Record<string, unknown> | undefined,
): void => {
  const properties = propertiesOf(schema);
  if (side === "input") {
    if (MCP_LIST_IDS_INPUT in properties && !(single.old in properties)) {
      // Stated as briefly as a listing allows, in keywords every reader of
      // a listing accepts: the name stays accepted, and its value is
      // validated as the one id of `ids` after the move.
      properties[single.old] = {
        type: "string",
        description: `Use ${MCP_LIST_IDS_INPUT}`,
      };
    }
    return;
  }
  // The earlier answer's keys sat at the root, so each is declared as a root
  // key is: from the record as the handler declares it, where the published
  // page widens what lies as deep as a record's detail.
  const items = propertiesOf(full ?? schema)[single.items];
  const item: unknown = isRecord(items) ? items["items"] : undefined;
  for (const source of single.legacy) {
    const legacy = legacyKeySchema(source, item);
    if (legacy !== undefined && !(source.key in properties)) {
      properties[source.key] =
        full !== undefined && isRecord(legacy)
          ? publishMcpOutputSchemaPart(legacy, 1)
          : legacy;
    }
  }
};

/** One tool's schema with a side's deprecated names declared beside the new ones. */
const withAliasProperties = <TSchema extends object>(
  toolName: string,
  side: McpDeprecatedAlias["side"],
  schema: TSchema,
  cache: WeakMap<TSchema, TSchema>,
): TSchema => {
  const aliases = mcpDeprecatedAliasesFor(toolName, side);
  const single = mcpDeprecatedSingleReadFor(toolName);
  const retired = mcpRetiredKeysFor(toolName, side);
  if (aliases.length === 0 && single === undefined && retired.length === 0) {
    return schema;
  }
  const cached = cache.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  const next = structuredClone(schema);
  if (retired.length > 0) {
    const topLevel: unknown = Reflect.get(next, "properties");
    if (!isRecord(topLevel)) {
      return panic(
        `${toolName} lists no top-level properties for a retired key`,
      );
    }
    for (const { key, schema: listed } of retired) {
      if (key in topLevel) {
        return panic(`${toolName} declares the retired key ${key} itself`);
      }
      topLevel[key] = structuredClone(listed);
    }
  }
  if (single !== undefined) {
    declareSingleRead(single, side, next, mcpOutputSchemaSource(schema));
  }
  for (const alias of aliases) {
    for (const node of objectSchemasAt(next, alias.within)) {
      const properties = node["properties"];
      if (!isRecord(properties) || alias.old in properties) {
        continue;
      }
      const replacement = properties[alias.new];
      if (!isRecord(replacement)) {
        continue;
      }
      const required: unknown = node["required"];
      if (side === "input") {
        // The old name never declared a tighter value than it does here: the
        // value is validated under the new name after the move, so the alias
        // itself states no minimum length a past listing may have lacked.
        const { minLength: _minLength, ...accepted } = replacement;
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
        properties[alias.old] = replacement;
        if (Array.isArray(required) && required.includes(alias.new)) {
          const names: readonly unknown[] = required;
          node["required"] = [...names, alias.old];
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
  singleRead?: McpDeprecatedSingleRead,
): CallToolResult => {
  const aliases = mcpDeprecatedAliasesFor(toolName, "output");
  if (
    (aliases.length === 0 && singleRead === undefined) ||
    result.isError === true ||
    !isRecord(result.structuredContent)
  ) {
    return result;
  }
  const served: Record<string, unknown> = structuredClone(
    result.structuredContent,
  );
  // A call through the tool's earlier id input is also answered in the
  // shape that input had: the page's one record, under the earlier keys.
  // Those keys are copies, so a key added to one for its earlier spelling
  // stays out of the page they were read from.
  const legacy =
    singleRead === undefined
      ? {}
      : Object.fromEntries(
          Object.entries(
            structuredClone(legacySingleReadKeys(singleRead, served)),
          ).filter(([key]) => !(key in served)),
        );
  const structuredContent: Record<string, unknown> = { ...served, ...legacy };
  let changed = Object.keys(legacy).length > 0;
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

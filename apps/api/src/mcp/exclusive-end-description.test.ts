import { describe, expect, test } from "bun:test";

import {
  EXCLUSIVE_END_DESCRIPTION,
  EXCLUSIVE_END_NOTE,
} from "@stll/api-contract/legislation-expression";

import {
  listStatutesSuccessResponseSchema,
  resolveStatutesSuccessResponseSchema,
} from "@/api/handlers/legislation/catalog-response";
import {
  provisionHistorySuccessResponseSchema,
  provisionPreviewSuccessResponseSchema,
  statuteReaderSuccessResponseSchema,
  statuteVersionsSuccessResponseSchema,
} from "@/api/handlers/legislation/reader-response";
import { searchLegislationSuccessResponseSchema } from "@/api/handlers/legislation/search-schema";
import { toRouteJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { safePublicHandlerErrorResponseSchema } from "@/api/lib/search/public-error-response";
import { isRecord } from "@/api/lib/type-guards";
import {
  DEFAULT_MCP_TOOL_DEFINITIONS,
  getStaticMcpToolOutputContract,
} from "@/api/mcp/static-tool-definitions";
import { mcpOutputSchemaSource } from "@/api/mcp/valibot-tool-definition";

/**
 * A stored end is the first day outside the window. A reader of the raw field
 * learns that only from its words, so every field carrying one has them, and
 * so has every tool whose answer a model reads the field in.
 */
const EXCLUSIVE_FIELDS: ReadonlySet<string> = new Set([
  "versionValidTo",
  "claimCutoff",
  "windowEnd",
]);

type ExclusiveField = { path: string; description: unknown };

const exclusiveFields = (node: unknown, path = ""): ExclusiveField[] => {
  if (Array.isArray(node)) {
    return node.flatMap((child: unknown) => exclusiveFields(child, path));
  }
  if (!isRecord(node)) {
    return [];
  }
  return Object.entries(node).flatMap(([key, child]) => {
    const own = isRecord(child) ? child["description"] : undefined;
    const isEnd =
      EXCLUSIVE_FIELDS.has(key) ||
      (key === "to" && path.endsWith("inForce/properties"));
    return [
      ...(isEnd && isRecord(child)
        ? [{ path: `${path}/${key}`, description: own }]
        : []),
      ...exclusiveFields(child, `${path}/${key}`),
    ];
  });
};

const undescribed = (schema: unknown): string[] =>
  exclusiveFields(schema)
    .filter(({ description }) => description !== EXCLUSIVE_END_DESCRIPTION)
    .map(({ path }) => path);

describe("the exclusive end of a statute version", () => {
  test("is described on every tool output that carries it", () => {
    const carrying = DEFAULT_MCP_TOOL_DEFINITIONS.flatMap(({ name }) => {
      const published = getStaticMcpToolOutputContract(name)?.outputSchema;
      const source =
        published === undefined ? undefined : mcpOutputSchemaSource(published);
      if (exclusiveFields(source).length === 0) {
        return [];
      }
      expect({ name, undescribed: undescribed(source) }).toEqual({
        name,
        undescribed: [],
      });
      return [name];
    });
    expect(carrying).toEqual(
      expect.arrayContaining([
        "search_legislation",
        "read_statute",
        "read_statute_provisions",
        "read_provision_history",
        "resolve_law_citation",
        "preview_cited_provision",
      ]),
    );
  });

  test.each([
    "search_legislation",
    "read_statute",
    "read_statute_provisions",
    "read_provision_history",
    "resolve_law_citation",
  ])("is said in the description of %s", (tool) => {
    const definition = DEFAULT_MCP_TOOL_DEFINITIONS.find(
      ({ name }) => name === tool,
    );
    expect(definition?.description).toContain(EXCLUSIVE_END_NOTE);
  });

  test("is described on the public reads", () => {
    for (const schema of [
      listStatutesSuccessResponseSchema,
      resolveStatutesSuccessResponseSchema,
      searchLegislationSuccessResponseSchema,
      provisionHistorySuccessResponseSchema,
      provisionPreviewSuccessResponseSchema,
      statuteReaderSuccessResponseSchema,
      statuteVersionsSuccessResponseSchema,
      safePublicHandlerErrorResponseSchema,
    ]) {
      const json = toRouteJsonSchema(schema);
      expect(exclusiveFields(json).length).toBeGreaterThan(0);
      expect(undescribed(json)).toEqual([]);
    }
  });
});

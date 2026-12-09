import { toMcpTools } from "@/api/mcp/gateway/list-tools";
import { withOpaqueCursorMarkers } from "@/api/mcp/opaque-cursor-markers";
import type { McpToolDefinition } from "@/api/mcp/tool-types";

/**
 * The tools/list projection the released surface check compares, with each
 * opaque cursor marked. The listing a client receives leaves the marker out
 * (see opaque-cursor-markers); marking before the wire projection lets a
 * deprecated name of a cursor copy it with the rest of the schema.
 */
export const toExportedMcpTools = (
  definitions: readonly McpToolDefinition[],
  options: Parameters<typeof toMcpTools>[1],
) =>
  toMcpTools(
    definitions.map((definition) => ({
      ...definition,
      inputSchema: withOpaqueCursorMarkers(
        "inputSchemaSource" in definition
          ? definition.inputSchemaSource
          : undefined,
        definition.inputSchema,
      ),
    })),
    options,
  );

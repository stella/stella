import { panic, Result } from "better-result";

import type { properties, propertyDependencies } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { LIMITS } from "@/api/lib/limits";
import { deserializeAITool } from "@/api/lib/markdown/ai-tool";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type PropertyRow = typeof properties.$inferSelect;

type PropertyDependencyProjection = Pick<
  typeof propertyDependencies.$inferSelect,
  "dependsOnPropertyId" | "condition"
>;

// Columns intentionally not sent to the client. A new schema column must
// either be projected by `toPropertyListItem` below or added here with a
// reason, or the totality check further down fails to typecheck. This guard
// exists because `kinds` once shipped on the table with no branch here
// projecting it, so the web client silently had no way to scope properties
// by entity kind.
const UNPROJECTED_PROPERTY_COLUMNS = [
  // Internal bookkeeping flag; not part of the client-facing contract.
  "system",
  // Playbook provenance: server-only correlation ids the client never reads.
  "playbookSourceId",
  "playbookDefinitionId",
] as const satisfies readonly (keyof PropertyRow)[];

const toPropertyListItem = (
  property: PropertyRow,
  dependencies: PropertyDependencyProjection[],
) => {
  const projected = {
    id: property.id,
    workspaceId: property.workspaceId,
    name: property.name,
    status: property.status,
    content: property.content,
    kinds: property.kinds,
    role: property.role,
    createdAt: property.createdAt,
    updatedAt: property.updatedAt,
  };

  const { tool } = property;
  switch (tool.type) {
    case "ai-model":
      return {
        ...projected,
        tool: deserializeAITool({ ...tool, dependencies }),
      };
    case "manual-input":
      return { ...projected, tool: { ...tool, dependencies } };
    case "playbook-verdict":
      // The web client has first-class read-only support for verdicts,
      // pairing each onto its ASK column via `tool.askPropertyId`; masking it
      // as manual-input would render verdicts as editable single-select
      // columns. The grading inputs (rule/severity/standard) stay server-side.
      // The view-templates and update-by-id masking are separate contracts.
      return {
        ...projected,
        tool: {
          version: tool.version,
          type: tool.type,
          askPropertyId: tool.askPropertyId,
          dependencies,
        },
      };
    default:
      tool satisfies never;
      return panic(`Unhandled property tool: ${String(tool)}`);
  }
};

type PropertyListItem = ReturnType<typeof toPropertyListItem>;

// Totality guard, bidirectional: every schema column must be projected onto
// the response or explicitly excused above, and the projection cannot carry
// a field that traces back to no real column.
type MissingProjectedPropertyColumn = UnprojectedColumns<
  PropertyRow,
  PropertyListItem,
  (typeof UNPROJECTED_PROPERTY_COLUMNS)[number]
>;
type UnexpectedProjectedPropertyColumn = UnbackedProjectionKeys<
  PropertyRow,
  PropertyListItem,
  (typeof UNPROJECTED_PROPERTY_COLUMNS)[number]
>;

true satisfies MissingProjectedPropertyColumn extends never ? true : never;
true satisfies UnexpectedProjectedPropertyColumn extends never ? true : never;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the property (column) definitions of a matter. Returns each " +
    "property's id, name, value type (text, single-select, multi-select, " +
    "date, or int), and status. Use the returned property id with " +
    "set_field_value to set a document's value for that property.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "tool", name: "list_properties" },
  access: "read",
} satisfies WorkspaceHandlerConfig;

const readProperties = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId }) {
    const propertiesResult = yield* Result.await(
      safeDb((tx) =>
        tx.query.properties.findMany({
          where: { workspaceId: { eq: workspaceId } },
          orderBy: { createdAt: "asc" },
          limit: LIMITS.propertiesCount,
          with: {
            dependencies: {
              columns: {
                dependsOnPropertyId: true,
                condition: true,
              },
            },
          },
        }),
      ),
    );

    return Result.ok(
      propertiesResult.map(({ dependencies, ...property }) =>
        toPropertyListItem(property, dependencies),
      ),
    );
  },
);

export default readProperties;

import type { McpDefaultResourceScope } from "@stll/api-contract";
import type { PermissionInput } from "@stll/permissions";

import type { DeliveryRights } from "@/api/lib/file-delivery/grant";
import type { McpToolDefinition } from "@/api/mcp/tool-types";

type DeliveringTool = McpToolDefinition & {
  permissions: { type: "all"; permissions: PermissionInput };
  scope: McpDefaultResourceScope;
  additionalScopes?: readonly McpDefaultResourceScope[];
};

/**
 * The rights to open a file, read from the whole definition of the tool that
 * delivers it, so no scope of the tool can be left out by its caller.
 */
export const toolDeliveryRights = ({
  permissions: { permissions },
  scope,
  additionalScopes = [],
  featureId,
}: DeliveringTool): DeliveryRights => ({
  permissions,
  featureId: featureId ?? null,
  scopes: [scope, ...additionalScopes],
});

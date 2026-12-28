import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import type { StatusTone } from "@stll/ui/list";

import type { TranslationKey } from "@/i18n/types";
import type {
  McpConnectionsResponse,
  McpConnectorsResponse,
} from "@/lib/knowledge/queries";

/**
 * True when every word of the query appears in one of the fields, ignoring
 * case and accents, so "cesky" finds "Český". An empty query matches
 * everything.
 */
export const matchesConnectionQuery = (
  query: string,
  fields: readonly (string | null | undefined)[],
): boolean => {
  const haystack = fields.filter(Boolean).join(" ");
  return query
    .split(/\s+/u)
    .every((word) => createSearchQueryMatcher(word)(haystack));
};

export type IntegrationConnection = Pick<
  McpConnectionsResponse["connections"][number],
  | "enabled"
  | "id"
  | "responseDisposition"
  | "status"
  | "suppliesTools"
  | "writePolicy"
>;
export type IntegrationAuthorizationStatus =
  McpConnectorsResponse["connectors"][number]["authorizationStatus"];

export const canApproveIntegrationAuthorization = (
  canManageOrganizationSettings: boolean,
  authorizationStatus: IntegrationAuthorizationStatus | undefined,
): boolean =>
  canManageOrganizationSettings && authorizationStatus === "needs_reapproval";

type IntegrationStatus = {
  tone: StatusTone;
  labelKey: TranslationKey;
};

/**
 * One status per integration row. `null` for servers that need no sign-in:
 * there is nothing for the user to connect, so a status would be noise.
 */
type IntegrationStatusOptions = {
  authType: "none" | "bearer" | "oauth";
  authorizationStatus: IntegrationAuthorizationStatus | undefined;
  connection:
    | Pick<IntegrationConnection, "enabled" | "responseDisposition" | "status">
    | undefined;
};

export const integrationStatus = ({
  authType,
  authorizationStatus,
  connection,
}: IntegrationStatusOptions) => {
  if (authorizationStatus === "needs_reapproval") {
    return {
      tone: "warning",
      labelKey: "knowledge.mcp.needsReapproval",
    } as const satisfies IntegrationStatus;
  }
  if (connection?.status === "needs_approval") {
    return {
      tone: "warning",
      labelKey: "knowledge.mcp.needsReapproval",
    } as const satisfies IntegrationStatus;
  }
  if (connection === undefined || connection.status === "revoked") {
    if (authType === "none") {
      return null;
    }
    return {
      tone: "neutral",
      labelKey: "common.notConnected",
    } as const satisfies IntegrationStatus;
  }
  if (connection.status === "needs_reauth") {
    return {
      tone: "warning",
      labelKey: "knowledge.mcp.needsReauth",
    } as const satisfies IntegrationStatus;
  }
  if (!connection.enabled) {
    return {
      tone: "neutral",
      labelKey: "settings.connections.turnedOff",
    } as const satisfies IntegrationStatus;
  }
  if (connection.responseDisposition === "receipt-only") {
    return {
      tone: "neutral",
      labelKey: "settings.connections.privateCredentialOnly",
    } as const satisfies IntegrationStatus;
  }
  return {
    tone: "success",
    labelKey: "common.connected",
  } as const satisfies IntegrationStatus;
};

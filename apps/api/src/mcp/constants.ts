import {
  MCP_ADVANCED_HTTP_PATH,
  MCP_ADVANCED_RESOURCE_SCOPES,
  MCP_ANONYMIZED_HTTP_PATH,
  MCP_ANONYMIZED_RESOURCE_SCOPES,
  MCP_ANONYMIZED_SCOPE_BY_DEFAULT_SCOPE,
  MCP_DEFAULT_RESOURCE_SCOPES,
  MCP_DOCUMENTS_HTTP_PATH,
  MCP_HTTP_PATH,
  MCP_LAW_HTTP_PATH,
  MCP_OAUTH_PROTOCOL_SCOPES,
  type McpOAuthScope,
} from "@stll/api-contract";
import { MCP_CAPABILITY_CATALOG } from "@stll/api-contract/mcp-capability-catalog";
import { MCP_REGISTRY_VERSION_HEADER } from "@stll/api-contract/mcp-registry";
import { REQUEST_ID_HEADER } from "@stll/api-contract/request-id-header";

import { env } from "@/api/env";
import {
  LOCAL_CLIENT_IDENTITY_HEADER,
  LOCAL_CLIENT_SUPPORT,
} from "@/api/lib/mcp-connectors/local-client-support";
import {
  getMcpResourceModeConfig,
  getMcpResourceScopes,
  MCP_ADVANCED_DISCOVERY_PATH,
  MCP_ANONYMIZED_DISCOVERY_PATH,
  MCP_DISCOVERY_PATH,
  MCP_DOCUMENTS_DISCOVERY_PATH,
  MCP_DOCUMENTS_RESOURCE_SCOPES,
  MCP_LAW_DISCOVERY_PATH,
  MCP_LAW_RESOURCE_SCOPES,
  MCP_MODES,
  ROOT_MCP_DISCOVERY_PATH,
} from "@/api/mcp/resource-policy-contract";
import type { McpMode } from "@/api/mcp/resource-policy-contract";

export {
  MCP_ADVANCED_RESOURCE_SCOPES,
  MCP_ANONYMIZED_RESOURCE_SCOPES,
  MCP_ANONYMIZED_SCOPE_BY_DEFAULT_SCOPE,
  MCP_DEFAULT_RESOURCE_SCOPES,
  MCP_OAUTH_PROTOCOL_SCOPES,
};

export { MCP_DOCUMENTS_RESOURCE_SCOPES, MCP_LAW_RESOURCE_SCOPES, MCP_MODES };
export type { McpMode };

export type McpReadClass = "tenant" | "public" | "both";

export type McpTransport = "legacy" | "modern" | "unknown";

/**
 * Every MCP tool accepts one named-argument object, never a scalar root. Wire
 * projections rebuild and validate the enumerable JSON recursively, so only
 * JSON fields enter the protocol payload.
 */
export type McpToolInputSchema = {
  type: "object";
  properties?: Record<string, unknown>;
  [key: string]: unknown;
};

export const MCP_ALL_RESOURCE_SCOPES = [
  ...MCP_ADVANCED_RESOURCE_SCOPES,
  ...MCP_ANONYMIZED_RESOURCE_SCOPES,
] as const;

export const MCP_OAUTH_SCOPES = [
  ...MCP_OAUTH_PROTOCOL_SCOPES,
  ...MCP_ALL_RESOURCE_SCOPES,
] as const;

/**
 * Every scope the OAuth provider can grant (see `oauthProvider({ scopes: ... })`
 * in `lib/auth.ts`). The consent page types its scope-label map against this
 * union so a newly added scope fails the build instead of silently rendering
 * without a disclosure line.
 */
export type { McpOAuthScope };

export {
  MCP_ADVANCED_HTTP_PATH,
  MCP_ANONYMIZED_HTTP_PATH,
  MCP_DOCUMENTS_HTTP_PATH,
  MCP_HTTP_PATH,
  MCP_LAW_HTTP_PATH,
};

/**
 * What the stateless transport serves. `GET` opens a request-scoped
 * notification stream for clients that require one (notably ChatGPT), while
 * `POST` remains the stateless JSON-RPC exchange. `DELETE` still presupposes a
 * resumable session and is not advertised. Shared so the endpoint and anything
 * probing it cannot drift apart on the contract.
 */
export const MCP_STATELESS_ALLOW_HEADER = "OPTIONS, GET, POST";

/** What the protected-resource discovery documents serve. */
export const MCP_DISCOVERY_ALLOW_HEADER = "GET, OPTIONS";

/**
 * Frame cap for a JSON-RPC request body, refused before anything parses it.
 * Every legitimate tool call fits far below this: document bytes travel out of
 * band through presigned uploads, never inside a tool argument.
 */
export const MCP_MAX_REQUEST_BODY_BYTES = 512 * 1024;

/**
 * The first frame on an otherwise idle notification stream. Keep this well
 * below edge/request deadlines: the canary derives its fetch timeout from the
 * same value, so transport and observer cannot silently drift apart.
 */
export { MCP_NOTIFICATION_KEEP_ALIVE_MS } from "./transport-contract";

export {
  MCP_ADVANCED_DISCOVERY_PATH,
  MCP_ANONYMIZED_DISCOVERY_PATH,
  MCP_DISCOVERY_PATH,
  MCP_DOCUMENTS_DISCOVERY_PATH,
  MCP_LAW_DISCOVERY_PATH,
  ROOT_MCP_DISCOVERY_PATH,
};

export const MCP_PROTOCOL_VERSION_HEADER = "MCP-Protocol-Version";

export const MCP_DISCOVERY_ALLOWED_HEADERS = [
  "Authorization",
  "Content-Type",
  MCP_PROTOCOL_VERSION_HEADER,
] as const;

/**
 * The standard request headers the MCP transports read (SEP-2243):
 * `MCP-Protocol-Version` on every request, and on the 2026-07-28 revision
 * `Mcp-Method` on every request and `Mcp-Name` on the methods that name a
 * tool, resource or prompt. A browser client sends each of them, so each is
 * allowed on preflight; a census test fails if the transport reads a request
 * header the preflight does not allow.
 */
const MCP_PROTOCOL_REQUEST_HEADERS = [
  "MCP-Protocol-Version",
  "Mcp-Method",
  "Mcp-Name",
] as const;

export const MCP_ALLOWED_HEADERS = [
  "Authorization",
  "Content-Type",
  ...MCP_PROTOCOL_REQUEST_HEADERS,
  LOCAL_CLIENT_IDENTITY_HEADER,
  MCP_CAPABILITY_CATALOG.digestHeader,
] as const;

export {
  STELLA_API_CONTRACT,
  STELLA_MCP_API_CONTRACT_VERSION,
} from "./stella-api-contract";

export const STELLA_CLI_MINIMUM_VERSION = LOCAL_CLIENT_SUPPORT.cli.minimum;
export const STELLA_CLI_LATEST_VERSION = LOCAL_CLIENT_SUPPORT.cli.latest;
export const STELLA_MCP_API_CONTRACT_HEADER = "x-stella-api-contract-version";
export const STELLA_CLI_MINIMUM_HEADER = "x-stella-cli-minimum";
export const STELLA_CLI_LATEST_HEADER = "x-stella-cli-latest";

// Identity of the authenticated session, echoed back to the caller on every
// authenticated MCP response so `stella auth whoami` can confirm which org and
// scopes an opaque machine API key actually resolves to (the key is not a JWT
// the CLI can decode). Returned only to the already-authenticated caller: it is
// that caller's own org and grants, not a disclosure to anyone else.
export const STELLA_MCP_ORGANIZATION_HEADER = "x-stella-organization";
export const STELLA_MCP_SCOPES_HEADER = "x-stella-scopes";

/** Access-token claim naming the membership row the token was issued under. */
export const MCP_MEMBER_ID_CLAIM = "member_id";

/** The `purpose` claim that marks an access token minted for one agent run. */
export const AGENT_RUN_TOKEN_PURPOSE = "agent-run" as const;

/** The claim naming where a run works; a token without it is a computer's. */
export const AGENT_RUN_PLACE_CLAIM = "run_place";

/**
 * Where an agent run works. The server holds a record of each run on a
 * member's `computer`; the API itself starts and ends a `sandbox` run, inside
 * the turn it answers.
 */
export const AGENT_RUN_PLACE = {
  computer: "computer",
  sandbox: "sandbox",
} as const;
export type AgentRunPlace =
  (typeof AGENT_RUN_PLACE)[keyof typeof AGENT_RUN_PLACE];

/**
 * Why an authenticated tools/list projection left a static tool out. A client
 * diffs its baked-in registry against that projection, so an omission the
 * server does not state reads as a removal and never reconciles. Closed set:
 * every omission is attested under exactly one reason.
 */
export const MCP_TOOL_OMISSION_REASONS = ["scope", "feature"] as const;
export type McpToolOmissionReason = (typeof MCP_TOOL_OMISSION_REASONS)[number];

// One response header per reason, carrying the exact omitted tool names. This
// is deliberately per-tool evidence: a grants-only (or flags-only) header
// cannot distinguish an omission from a tool an older server never implemented.
export const STELLA_MCP_OMITTED_TOOLS_HEADER_BY_REASON = {
  scope: "x-stella-scope-omitted-tools",
  feature: "x-stella-feature-omitted-tools",
} as const satisfies Record<McpToolOmissionReason, string>;

// The same deployment-feature evidence for catalog capabilities, which ride
// capability executors rather than tools/list: the exact capability ids gated off.
export const STELLA_MCP_FEATURE_OMITTED_CAPABILITIES_HEADER =
  "x-stella-feature-omitted-capabilities";

export const MCP_EXPOSE_HEADERS = [
  "WWW-Authenticate",
  STELLA_MCP_API_CONTRACT_HEADER,
  STELLA_CLI_MINIMUM_HEADER,
  STELLA_CLI_LATEST_HEADER,
  STELLA_MCP_ORGANIZATION_HEADER,
  STELLA_MCP_SCOPES_HEADER,
  ...MCP_TOOL_OMISSION_REASONS.map(
    (reason) => STELLA_MCP_OMITTED_TOOLS_HEADER_BY_REASON[reason],
  ),
  STELLA_MCP_FEATURE_OMITTED_CAPABILITIES_HEADER,
  // The tool-list projection version, so a browser client can compare it.
  MCP_REGISTRY_VERSION_HEADER,
  // The per-request receipt (also on the global CORS exposeHeaders list):
  // browser-based MCP clients correlate a failed/successful call with server
  // logs the same way REST callers do.
  REQUEST_ID_HEADER,
] as const;

export type ToolScope = (typeof MCP_ALL_RESOURCE_SCOPES)[number];

export { getMcpResourceModeConfig, getMcpResourceScopes };

export const getMcpBaseUrl = () => env.PUBLIC_URL ?? env.BETTER_AUTH_URL;

export const getMcpResourceUrl = (mode: McpMode = "default") =>
  new URL(
    getMcpResourceModeConfig(mode).httpPath,
    `${getMcpBaseUrl().replace(/\/$/u, "")}/`,
  ).toString();

export const getMcpProtectedResourceMetadataUrl = (mode: McpMode = "default") =>
  new URL(
    getMcpResourceModeConfig(mode).discoveryPath,
    `${getMcpBaseUrl().replace(/\/$/u, "")}/`,
  ).toString();

import { panic } from "better-result";

import { Temporal } from "@stll/time";

import { getAuth } from "@/api/lib/auth";
import { getAuthIssuerUrl } from "@/api/lib/auth/auth-paths";
import type { SafeId } from "@/api/lib/branded-types";
import { requireSessionCredentialIssuer } from "@/api/lib/synthetic-principal/credential-policy";
import {
  AGENT_RUN_PLACE,
  AGENT_RUN_PLACE_CLAIM,
  AGENT_RUN_TOKEN_PURPOSE,
  type AgentRunPlace,
  getMcpResourceUrl,
  MCP_OAUTH_SCOPES,
  type McpOAuthScope,
} from "@/api/mcp/constants";

/**
 * The credential an agent-sandbox run presents to the stella MCP server (plan
 * 050). It is a delegated, user-attributed, least-privilege, short-lived token
 * — semantically RFC 8693 token exchange: the run acts ON BEHALF OF the user
 * (`sub` carries the user id, so every tool call audits back to a person), with
 * an attenuated `scope` (a strict subset of what a person can do), a short
 * `exp`, and a `run_id` for audit correlation.
 *
 * It is signed by the same key the MCP server already verifies via JWKS, so the
 * MCP verification path (`authenticateMcpRequest`) accepts it UNCHANGED — no
 * second auth path, no new attack surface on the verifier. The token of a run
 * on a member's computer is good while that run is open, which admission reads
 * for each request (`admitMcpSession`).
 *
 * Signing goes through `auth.api.signJWT`, a server-only better-auth endpoint
 * (never reachable over HTTP), so minting happens only where the API has
 * already authenticated the user and computed the scope.
 */

/**
 * `desktop_chat` is a run a chat turn started on the member's computer: the
 * server holds its record and its chat. A second opinion, which runs there
 * without a chat, is `standalone`. A `sandbox` run works beside the API.
 */
export type AgentRunKind = "desktop_chat" | "standalone" | "sandbox";

/**
 * Least-privilege scopes for an agent run: read/search + the write surfaces a
 * legal agent legitimately needs, but NOT admin, billing, or onboarding.
 * `desktop_chat` scopes go to that kind of run alone. The minting boundary
 * always applies the kind's fixed set; the pure claim builder accepts a
 * narrower set so attenuation remains testable.
 */
const AGENT_RUN_SCOPE_DISPOSITION = {
  openid: "excluded",
  profile: "excluded",
  email: "excluded",
  offline_access: "excluded",
  "stella:search": "default",
  "stella:read": "default",
  "stella:law_read": "default",
  "stella:templates": "default",
  "stella:documents_write": "default",
  "stella:matters_write": "default",
  "stella:contacts_write": "excluded",
  "stella:chat": "default",
  "stella:memory_write": "desktop_chat",
  "stella:knowledge_write": "default",
  "stella:billing_write": "excluded",
  "stella:admin_read": "excluded",
  "stella:admin_write": "excluded",
  "stella:account_export_read": "excluded",
  "stella:account_export_write": "excluded",
  "stella:organization_create": "excluded",
  "stella:onboarding": "excluded",
  "stella:skills": "default",
  "stella:external_mcps": "excluded",
  "stella:feedback": "excluded",
  "stella:search_anonymized": "excluded",
  "stella:read_anonymized": "excluded",
  "stella:templates_anonymized": "excluded",
} as const satisfies Record<
  McpOAuthScope,
  "default" | "desktop_chat" | "excluded"
>;

type AgentRunDefaultScope = {
  [
    TScope in McpOAuthScope
  ]: (typeof AGENT_RUN_SCOPE_DISPOSITION)[TScope] extends "default"
    ? TScope
    : never;
}[McpOAuthScope];

const isAgentRunDefaultScope = (
  scope: McpOAuthScope,
): scope is AgentRunDefaultScope =>
  AGENT_RUN_SCOPE_DISPOSITION[scope] === "default";

export const AGENT_RUN_DEFAULT_SCOPES = MCP_OAUTH_SCOPES.filter(
  isAgentRunDefaultScope,
);

/** The scopes a run of this kind is minted with. */
export const agentRunScopes = (
  kind: AgentRunKind,
): readonly McpOAuthScope[] => {
  switch (kind) {
    case "desktop_chat":
      return MCP_OAUTH_SCOPES.filter(
        (scope) => AGENT_RUN_SCOPE_DISPOSITION[scope] !== "excluded",
      );
    case "standalone":
    case "sandbox":
      return AGENT_RUN_DEFAULT_SCOPES;
    default:
      kind satisfies never;
      return panic("Unhandled agent run kind");
  }
};

/** Agent-run tokens are short-lived: a run should outlive its token rarely. */
const AGENT_RUN_TOKEN_TTL_SECONDS = 15 * 60;

export type AgentRunTokenClaims = {
  sub: string;
  org_id: string;
  scope: string;
  aud: string;
  iss: string;
  iat: number;
  exp: number;
  run_id: string;
  workspace_ids: string[];
  purpose: typeof AGENT_RUN_TOKEN_PURPOSE;
  [AGENT_RUN_PLACE_CLAIM]: AgentRunPlace;
};

type BuildAgentRunTokenClaimsInput = {
  place: AgentRunPlace;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  runId: string;
  workspaceIds: readonly SafeId<"workspace">[];
  scopes: readonly McpOAuthScope[];
  audience: string;
  issuer: string;
  nowSeconds: number;
  ttlSeconds: number;
};

/**
 * Pure claim builder — no env, no signing — so the token shape is unit
 * testable. `mintAgentRunToken` supplies audience/issuer/time and signs.
 */
export const buildAgentRunTokenClaims = ({
  place,
  userId,
  organizationId,
  runId,
  workspaceIds,
  scopes,
  audience,
  issuer,
  nowSeconds,
  ttlSeconds,
}: BuildAgentRunTokenClaimsInput): AgentRunTokenClaims => ({
  sub: userId,
  org_id: organizationId,
  scope: scopes.join(" "),
  aud: audience,
  iss: issuer,
  iat: nowSeconds,
  exp: nowSeconds + ttlSeconds,
  run_id: runId,
  workspace_ids: [...workspaceIds],
  purpose: AGENT_RUN_TOKEN_PURPOSE,
  [AGENT_RUN_PLACE_CLAIM]: place,
});

export type MintAgentRunTokenInput = {
  kind: AgentRunKind;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  runId: string;
  /** Server-authorized workspace subset this run may access. */
  workspaceIds: readonly SafeId<"workspace">[];
};

export type MintedAgentRunToken = {
  token: string;
  expiresAt: Date;
};

export const mintAgentRunToken = async (
  input: MintAgentRunTokenInput,
): Promise<MintedAgentRunToken> => {
  requireSessionCredentialIssuer("agentRun", input);
  const nowSeconds = Math.floor(
    Temporal.Now.instant().epochMilliseconds / 1000,
  );
  const claims = buildAgentRunTokenClaims({
    place:
      input.kind === "sandbox"
        ? AGENT_RUN_PLACE.sandbox
        : AGENT_RUN_PLACE.computer,
    userId: input.userId,
    organizationId: input.organizationId,
    runId: input.runId,
    workspaceIds: input.workspaceIds,
    scopes: agentRunScopes(input.kind),
    audience: getMcpResourceUrl(),
    issuer: getAuthIssuerUrl(),
    nowSeconds,
    ttlSeconds: AGENT_RUN_TOKEN_TTL_SECONDS,
  });
  const { token } = await getAuth().api.signJWT({ body: { payload: claims } });
  return {
    token,
    expiresAt: new Date((nowSeconds + AGENT_RUN_TOKEN_TTL_SECONDS) * 1000),
  };
};

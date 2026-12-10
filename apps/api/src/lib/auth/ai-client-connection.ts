import { panic } from "better-result";

import { env } from "@/api/env";
import { getAuthIssuerUrl } from "@/api/lib/auth/auth-paths";
import {
  aiClientPolicyExemptClientIds,
  getVerifiedOAuthOrigins,
  isAiClientPolicyClient,
} from "@/api/lib/auth/oauth-consent-info";
import type { AiClientLookup } from "@/api/lib/db/ai-client-access";
import type { McpSession } from "@/api/mcp/session";

/**
 * Which connections the organization's AI assistant policy
 * (`lib/db/ai-client-access.ts`) decides. An AI assistant is any app that
 * connects to stella over OAuth except stella's own app surfaces, and any
 * API key used against the MCP server. The stella CLI is decided too: it
 * hands its tokens to coding agents, and any script can present its public
 * id. stella's own app surfaces are the first-party OAuth clients marked
 * exempt (`FIRST_PARTY_OAUTH_CLIENTS`: the phone app, the Outlook add-in and
 * stella's own MCP connector), the web app's browser session and the desktop
 * app's link grant; stella's own agent runs are governed by the
 * organization's local-run settings instead. None of them is ever refused by
 * the policy.
 */

/** stella's own https origins on this deployment, which publish the first-party client documents. */
export const getDeploymentVerifiedOAuthOrigins = () =>
  getVerifiedOAuthOrigins([env.FRONTEND_URL, getAuthIssuerUrl()]);

/** Whether an OAuth client is an AI assistant: every client but stella's own app surfaces. */
export const isAiClientOAuthClient = (clientId: string): boolean =>
  isAiClientPolicyClient(clientId, getDeploymentVerifiedOAuthOrigins());

/** The client ids of stella's own app surfaces on this deployment; revoking assistants spares them. */
export const getAiClientPolicyExemptClientIds = (): string[] =>
  aiClientPolicyExemptClientIds(getDeploymentVerifiedOAuthOrigins());

/** {@link AiClientLookup} for a credential that names its OAuth client. */
export const oauthClientAiClientLookup = (clientId: string): AiClientLookup =>
  isAiClientOAuthClient(clientId) ? "ai_client" : "not_ai_client";

/**
 * Whether an MCP request's credential is an AI assistant. A token that names
 * no client cannot be shown to be one of stella's own apps, so it is decided
 * like one that names a third party.
 */
export const mcpCredentialAiClientLookup = (
  credential: McpSession["credential"],
): AiClientLookup => {
  switch (credential?.type) {
    case "oauth_client":
      return oauthClientAiClientLookup(credential.clientId);
    case "machine_api_key":
    case "personal_api_key":
    case "delegated_user":
    case undefined:
      return "ai_client";
    // stella's own agent runs, on the server or on a member's computer,
    // governed by the organization's local-run settings.
    case "agent_run":
      return "not_ai_client";
    default:
      credential satisfies never;
      return panic("Unhandled MCP credential");
  }
};

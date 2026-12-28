import { ACCOUNT_EXPORT_SCOPES } from "@stll/api-contract";
import { ORGANIZATION_CREATE_SCOPE } from "@stll/api-contract/organization-create";

import type { McpSession } from "@/api/mcp/auth";

const accountScopes = [
  ...Object.values(ACCOUNT_EXPORT_SCOPES),
  ORGANIZATION_CREATE_SCOPE,
] as const;
export type AccountCapabilityScope = (typeof accountScopes)[number];
const accountScopeSet: ReadonlySet<string> = new Set(accountScopes);
export const isAccountScope = (
  scope: string,
): scope is AccountCapabilityScope => accountScopeSet.has(scope);

export const CONNECT_AGAIN_MESSAGE =
  "Connect again and sign in independently to approve account permissions.";

export type AccountCapabilityAuthority = {
  credential?: McpSession["credential"];
  grantedScopes: readonly string[];
};

/** Account consent belongs to the OAuth subject, outside organization grants. */
export const hasAccountExportAuthority = (
  { credential, grantedScopes }: AccountCapabilityAuthority,
  access: keyof typeof ACCOUNT_EXPORT_SCOPES,
): boolean =>
  hasAccountCapabilityAuthority(
    { credential, grantedScopes },
    ACCOUNT_EXPORT_SCOPES[access],
  );

/** Session capabilities declare their account consent independently of organization roles. */
export const hasAccountCapabilityAuthority = (
  { credential, grantedScopes }: AccountCapabilityAuthority,
  scope: string,
): boolean =>
  credential?.type === "oauth_client" && grantedScopes.includes(scope);

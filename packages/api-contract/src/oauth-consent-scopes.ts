import type { McpOAuthScope, OAuthConsentClient } from "./mcp";

/** The rows the consent page files every permission under. */
export type OAuthScopeGroup = "read" | "change" | "use" | "other";

export const OAUTH_SCOPE_GROUPS = {
  "stella:search": "read",
  "stella:read": "read",
  "stella:law_read": "read",
  "stella:admin_read": "read",
  "stella:account_export_read": "read",
  "stella:search_anonymized": "read",
  "stella:read_anonymized": "read",
  email: "read",
  openid: "read",
  profile: "read",
  "stella:documents_write": "change",
  "stella:matters_write": "change",
  "stella:contacts_write": "change",
  "stella:chat": "change",
  "stella:memory_write": "change",
  "stella:knowledge_write": "change",
  "stella:billing_write": "change",
  "stella:admin_write": "change",
  "stella:account_export_write": "change",
  "stella:organization_create": "change",
  "stella:templates": "use",
  "stella:templates_anonymized": "use",
  "stella:skills": "use",
  "stella:external_mcps": "use",
  "stella:onboarding": "other",
  "stella:feedback": "other",
  offline_access: "other",
} as const satisfies Record<McpOAuthScope, OAuthScopeGroup>;

/** The groups a person may leave out when they connect an app. */
export const SWITCHABLE_OAUTH_SCOPE_GROUPS = ["change", "use"] as const;

export type SwitchableOAuthScopeGroup =
  (typeof SWITCHABLE_OAUTH_SCOPE_GROUPS)[number];

export const isSwitchableOAuthScopeGroup = (
  group: OAuthScopeGroup,
): group is SwitchableOAuthScopeGroup => group === "change" || group === "use";

const isGroupedScope = (
  scope: string,
): scope is keyof typeof OAUTH_SCOPE_GROUPS =>
  Object.hasOwn(OAUTH_SCOPE_GROUPS, scope);

const switchableGroupOf = (scope: string): SwitchableOAuthScopeGroup | null => {
  if (!isGroupedScope(scope)) {
    return null;
  }
  const group = OAUTH_SCOPE_GROUPS[scope];
  return isSwitchableOAuthScopeGroup(group) ? group : null;
};

/**
 * Whether stella vouches for who made the app. A known location that names no
 * publisher does not count: anyone can publish a connector there.
 */
export const isVerifiedOAuthConsentClient = (
  client: OAuthConsentClient,
): boolean => client.type === "verified";

/** Whether the permissions let an app do anything in stella. */
export const reachesStella = (scopes: readonly string[]): boolean =>
  scopes.some((scope) => scope.startsWith("stella:"));

type OAuthConsentRequest = {
  scopes: readonly string[];
  /** From the server's own record of the app, never from what it claims. */
  verified: boolean;
};

/**
 * Whether the groups can be switched. A verified app has switches only when
 * it would still reach something in stella without them: knowing who the
 * person is and staying signed in is no connection of its own. An app stella
 * has not verified always has them, so asking for changes alone is no way
 * around their starting off.
 */
export const canSwitchOAuthScopeGroups = ({
  scopes,
  verified,
}: OAuthConsentRequest): boolean =>
  !verified ||
  scopes.some(
    (scope) =>
      isGroupedScope(scope) &&
      scope.startsWith("stella:") &&
      switchableGroupOf(scope) === null,
  );

/**
 * The groups that start off, so an app that asks again keeps exactly what it
 * was given. An app stella has not verified starts without each group that
 * has a permission it does not already hold. A verified app starts with
 * everything the first time, and later without each group it holds nothing
 * of: that one was left off.
 */
export const startingSwitchedOffGroups = ({
  heldScopes,
  scopes,
  verified,
}: OAuthConsentRequest & {
  /** What the person already granted the app in this organization. */
  heldScopes: readonly string[];
}): ReadonlySet<SwitchableOAuthScopeGroup> => {
  if (
    (verified && heldScopes.length === 0) ||
    !canSwitchOAuthScopeGroups({ scopes, verified })
  ) {
    return new Set();
  }
  const held = new Set(heldScopes);
  return new Set(
    SWITCHABLE_OAUTH_SCOPE_GROUPS.filter((group) => {
      const asked = scopes.filter(
        (scope) => switchableGroupOf(scope) === group,
      );
      return verified
        ? asked.length > 0 && !asked.some((scope) => held.has(scope))
        : asked.some((scope) => !held.has(scope));
    }),
  );
};

/** The requested scopes left once the groups switched off are taken away. */
export const keptOAuthScopes = ({
  scopes,
  switchedOff,
  verified,
}: OAuthConsentRequest & {
  switchedOff: ReadonlySet<SwitchableOAuthScopeGroup>;
}): string[] => {
  if (!canSwitchOAuthScopeGroups({ scopes, verified })) {
    return [...scopes];
  }
  return scopes.filter((scope) => {
    const group = switchableGroupOf(scope);
    return group === null || !switchedOff.has(group);
  });
};

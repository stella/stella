import type { McpOAuthScope, OAuthConsentClient } from "./mcp";
import { ACCOUNT_EXPORT_SCOPES } from "./mcp";
import { ORGANIZATION_CREATE_SCOPE } from "./organization-create";

export const ACCOUNT_CAPABILITY_SCOPES = [
  ...Object.values(ACCOUNT_EXPORT_SCOPES),
  ORGANIZATION_CREATE_SCOPE,
] as const;
export type AccountCapabilityScope = (typeof ACCOUNT_CAPABILITY_SCOPES)[number];
const accountScopeSet: ReadonlySet<string> = new Set(ACCOUNT_CAPABILITY_SCOPES);
export const isAccountScope = (
  scope: string,
): scope is AccountCapabilityScope => accountScopeSet.has(scope);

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

/** Identity alone belongs to the account. A mixed request can still grant
 * the permissions of the organization that signed the person in. */
export const companyConsent = (scopes: readonly string[]) => {
  const allowed = scopes.filter((scope) => !isAccountScope(scope));
  if (!reachesStella(allowed)) {
    return { type: "another-sign-in" } as const;
  }
  return allowed.length === scopes.length
    ? ({ type: "unchanged" } as const)
    : ({ type: "narrowed", allowed } as const);
};

type OAuthConsentRequest = {
  /** What the person already granted the app in this organization. */
  heldScopes: readonly string[];
  scopes: readonly string[];
  /** From the server's own record of the app, never from what it claims. */
  verified: boolean;
};

/** One switch: a group, or what is new in a group the app has a part of. */
export type OAuthScopeSwitch = {
  group: SwitchableOAuthScopeGroup;
  id: SwitchableOAuthScopeGroup | `${SwitchableOAuthScopeGroup}_new`;
  scopes: readonly string[];
  startsOn: boolean;
};

export type OAuthScopeSwitchId = OAuthScopeSwitch["id"];

/**
 * The switches for what an app asks for, and how each starts, so an app that
 * asks again keeps exactly what it was given.
 *
 * An app stella has not verified starts with what it holds and nothing more;
 * where it holds a part of a group, what is new there has a switch of its
 * own. A verified app starts with everything the first time, and later
 * without each group it holds nothing of: that one was left off.
 *
 * A verified app has no switches the first time it asks for nothing else in
 * stella: knowing who the person is and staying signed in is no connection of
 * its own.
 */
export const oauthScopeSwitches = ({
  heldScopes,
  scopes,
  verified,
}: OAuthConsentRequest): OAuthScopeSwitch[] => {
  const isFirst = heldScopes.length === 0;
  if (
    verified &&
    isFirst &&
    !scopes.some(
      (scope) =>
        isGroupedScope(scope) &&
        scope.startsWith("stella:") &&
        switchableGroupOf(scope) === null,
    )
  ) {
    return [];
  }
  const held = new Set(heldScopes);
  return SWITCHABLE_OAUTH_SCOPE_GROUPS.flatMap((group): OAuthScopeSwitch[] => {
    const asked = scopes.filter((scope) => switchableGroupOf(scope) === group);
    if (asked.length === 0) {
      return [];
    }
    const kept = asked.filter((scope) => held.has(scope));
    if (verified) {
      const startsOn = isFirst || kept.length > 0;
      return [{ group, id: group, scopes: asked, startsOn }];
    }
    if (kept.length === 0 || kept.length === asked.length) {
      return [{ group, id: group, scopes: asked, startsOn: kept.length > 0 }];
    }
    return [
      { group, id: group, scopes: kept, startsOn: true },
      {
        group,
        id: `${group}_new`,
        scopes: asked.filter((scope) => !held.has(scope)),
        startsOn: false,
      },
    ];
  });
};

/** The requested scopes left once those behind a switch that is off are gone. */
export const keptOAuthScopes = (
  scopes: readonly string[],
  switches: readonly OAuthScopeSwitch[],
  isOn: (item: OAuthScopeSwitch) => boolean = (item) => item.startsOn,
): string[] => {
  const off = new Set(
    switches.flatMap((item) => (isOn(item) ? [] : item.scopes)),
  );
  return scopes.filter((scope) => !off.has(scope));
};

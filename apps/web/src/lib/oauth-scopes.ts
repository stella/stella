import type { TranslationKey } from "@/i18n/types";
import type { McpOAuthScope } from "@/lib/api-contract";

export type OAuthScopeGroup = "read" | "change" | "use" | "other";

// `satisfies Record<McpOAuthScope, ...>` makes this exhaustive
// over every scope the OAuth provider can grant (`MCP_OAUTH_SCOPES` in
// `apps/api/src/mcp/constants.ts`): adding a new grantable scope without a
// disclosure label here fails the build instead of silently skipping
// disclosure. Shared by the consent screen and the connected-apps settings
// card so both surfaces describe a scope identically.
const OAUTH_SCOPE_METADATA = {
  "stella:organization_create": {
    label: "consent.scopeOrganizationCreate",
    summary: "consent.scopeOrganizationCreate",
    group: "change",
    sensitive: false,
  },
  "stella:account_export_read": {
    label: "consent.scopeAccountExportRead",
    summary: "consent.summaryAccountExportRead",
    group: "read",
    sensitive: false,
  },
  "stella:account_export_write": {
    label: "consent.scopeAccountExportWrite",
    summary: "consent.scopeAccountExportWrite",
    group: "change",
    sensitive: false,
  },
  "stella:search": {
    label: "consent.scopeSearch",
    summary: "consent.summarySearch",
    group: "read",
    sensitive: false,
  },
  "stella:read": {
    label: "consent.scopeRead",
    summary: "consent.summaryRead",
    group: "read",
    sensitive: false,
  },
  "stella:law_read": {
    label: "consent.scopeLawRead",
    summary: "consent.summaryLawRead",
    group: "read",
    sensitive: false,
  },
  "stella:templates": {
    label: "consent.scopeTemplates",
    summary: "consent.summaryTemplates",
    group: "use",
    sensitive: true,
  },
  "stella:documents_write": {
    label: "consent.scopeDocumentsWrite",
    summary: "consent.summaryDocumentsWrite",
    group: "change",
    sensitive: true,
  },
  "stella:matters_write": {
    label: "consent.scopeMattersWrite",
    summary: "consent.summaryMattersWrite",
    group: "change",
    sensitive: true,
  },
  "stella:contacts_write": {
    label: "consent.scopeContactsWrite",
    summary: "consent.summaryContactsWrite",
    group: "change",
    sensitive: true,
  },
  "stella:chat": {
    label: "consent.scopeChat",
    summary: "consent.summaryChat",
    group: "change",
    sensitive: true,
  },
  "stella:memory_write": {
    label: "consent.scopeMemoryWrite",
    summary: "consent.summaryMemoryWrite",
    group: "change",
    sensitive: true,
  },
  "stella:knowledge_write": {
    label: "consent.scopeKnowledgeWrite",
    summary: "consent.summaryKnowledgeWrite",
    group: "change",
    sensitive: true,
  },
  "stella:billing_write": {
    label: "consent.scopeBillingWrite",
    summary: "consent.summaryBillingWrite",
    group: "change",
    sensitive: true,
  },
  "stella:admin_read": {
    label: "consent.scopeAdminRead",
    summary: "consent.summaryAdminRead",
    group: "read",
    sensitive: false,
  },
  "stella:admin_write": {
    label: "consent.scopeAdminWrite",
    summary: "consent.summaryAdminWrite",
    group: "change",
    sensitive: true,
  },
  "stella:skills": {
    label: "consent.scopeSkills",
    summary: "consent.summarySkills",
    group: "use",
    sensitive: true,
  },
  "stella:external_mcps": {
    label: "consent.scopeExternalMcps",
    summary: "consent.summaryExternalMcps",
    group: "use",
    sensitive: false,
  },
  "stella:feedback": {
    label: "consent.scopeFeedback",
    summary: "consent.summaryFeedback",
    group: "other",
    sensitive: false,
  },
  "stella:search_anonymized": {
    label: "consent.scopeSearchAnonymized",
    summary: "consent.summarySearchAnonymized",
    group: "read",
    sensitive: false,
  },
  "stella:read_anonymized": {
    label: "consent.scopeReadAnonymized",
    summary: "consent.summaryReadAnonymized",
    group: "read",
    sensitive: false,
  },
  "stella:templates_anonymized": {
    label: "consent.scopeTemplatesAnonymized",
    summary: "consent.summaryTemplatesAnonymized",
    group: "use",
    sensitive: false,
  },
  "stella:onboarding": {
    label: "consent.scopeOnboarding",
    summary: "consent.summaryOnboarding",
    group: "other",
    sensitive: false,
  },
  email: {
    label: "consent.scopeProfile",
    summary: "consent.summaryProfile",
    group: "read",
    sensitive: false,
  },
  offline_access: {
    label: "consent.scopeOfflineAccess",
    summary: "consent.summaryStaySignedIn",
    group: "other",
    sensitive: false,
  },
  openid: {
    label: "consent.scopeProfile",
    summary: "consent.summaryProfile",
    group: "read",
    sensitive: false,
  },
  profile: {
    label: "consent.scopeProfile",
    summary: "consent.summaryProfile",
    group: "read",
    sensitive: false,
  },
} as const satisfies Record<
  McpOAuthScope,
  {
    label: TranslationKey;
    /** A compact item for the scope’s single summary line. */
    summary: TranslationKey;
    group: OAuthScopeGroup;
    /** Deleting data or administering the organization: called out once. */
    sensitive: boolean;
  }
>;

type OAuthScopeKey = keyof typeof OAUTH_SCOPE_METADATA;
type OAuthScopeLabel = (typeof OAUTH_SCOPE_METADATA)[OAuthScopeKey]["label"];
type OAuthScopeSummary =
  (typeof OAUTH_SCOPE_METADATA)[OAuthScopeKey]["summary"];
type OAuthScopeTranslator = (
  key: OAuthScopeLabel | OAuthScopeSummary,
) => string;

const isOAuthScopeKey = (scope: string): scope is OAuthScopeKey =>
  Object.hasOwn(OAUTH_SCOPE_METADATA, scope);

export type OAuthScopeDisplayEntry =
  | {
      label: OAuthScopeLabel;
      summary: OAuthScopeSummary;
      group: OAuthScopeGroup;
      sensitive: boolean;
      type: "known";
    }
  | { scope: string; group: "other"; type: "unknown" };

/**
 * De-dupes a raw scope list into displayable entries: known scopes collapse
 * onto their shared disclosure label (e.g. `openid`/`profile`/`email` all
 * read as "Profile"), unknown scopes fall back to the raw string instead of
 * being silently dropped.
 */
export const toOAuthScopeDisplayEntries = (
  scopes: readonly string[],
): OAuthScopeDisplayEntry[] => {
  const entries: OAuthScopeDisplayEntry[] = [];
  const seenLabels = new Set<OAuthScopeLabel>();
  const seenUnknownScopes = new Set<string>();

  for (const scope of scopes) {
    if (isOAuthScopeKey(scope)) {
      const { label, summary, group, sensitive } = OAUTH_SCOPE_METADATA[scope];
      if (!seenLabels.has(label)) {
        seenLabels.add(label);
        entries.push({
          label,
          summary,
          group,
          sensitive,
          type: "known",
        });
      }
      continue;
    }

    if (!seenUnknownScopes.has(scope)) {
      seenUnknownScopes.add(scope);
      entries.push({ scope, group: "other", type: "unknown" });
    }
  }

  return entries;
};

export type OAuthScopeDisplayGroups = Record<
  OAuthScopeGroup,
  OAuthScopeDisplayEntry[]
>;

/** Groups display entries without dropping or rewriting any requested entry. */
export const groupOAuthScopeDisplayEntries = (
  entries: readonly OAuthScopeDisplayEntry[],
): OAuthScopeDisplayGroups => {
  const groups: OAuthScopeDisplayGroups = {
    read: [],
    change: [],
    use: [],
    other: [],
  };
  for (const entry of entries) {
    groups[entry.group].push(entry);
  }
  return groups;
};

/**
 * Translates a display entry. Lives here so consent and settings render the
 * same labels for the same scopes.
 */
export const translateOAuthScopeEntry = (
  t: OAuthScopeTranslator,
  entry: OAuthScopeDisplayEntry,
): string => {
  if (entry.type === "unknown") {
    return entry.scope;
  }

  return t(entry.label);
};

/** The short noun an entry contributes to its group's one-line summary. */
export const translateOAuthScopeSummary = (
  t: OAuthScopeTranslator,
  entry: OAuthScopeDisplayEntry,
): string => {
  if (entry.type === "unknown") {
    return entry.scope;
  }

  return t(entry.summary);
};

/** The groups a person may leave out when they connect an app. */
export type SwitchableOAuthScopeGroup = Extract<
  OAuthScopeGroup,
  "change" | "use"
>;

export const isSwitchableOAuthScopeGroup = (
  group: OAuthScopeGroup,
): group is SwitchableOAuthScopeGroup => group === "change" || group === "use";

const switchableGroupOf = (scope: string): SwitchableOAuthScopeGroup | null => {
  if (!isOAuthScopeKey(scope)) {
    return null;
  }
  const { group } = OAUTH_SCOPE_METADATA[scope];
  return isSwitchableOAuthScopeGroup(group) ? group : null;
};

/**
 * Whether the groups can be switched off at all: only when the app would
 * still reach something in stella. Knowing who the person is and staying
 * signed in is no connection of its own.
 */
export const canSwitchOAuthScopeGroups = (scopes: readonly string[]): boolean =>
  scopes.some(
    (scope) =>
      isOAuthScopeKey(scope) &&
      scope.startsWith("stella:") &&
      switchableGroupOf(scope) === null,
  );

/** The requested scopes left once the groups switched off are taken away. */
export const keptOAuthScopes = (
  scopes: readonly string[],
  switchedOff: ReadonlySet<SwitchableOAuthScopeGroup>,
): string[] => {
  if (!canSwitchOAuthScopeGroups(scopes)) {
    return [...scopes];
  }
  return scopes.filter((scope) => {
    const group = switchableGroupOf(scope);
    return group === null || !switchedOff.has(group);
  });
};

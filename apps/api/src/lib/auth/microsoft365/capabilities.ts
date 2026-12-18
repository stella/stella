import { panic } from "better-result";

import {
  MICROSOFT365_CAPABILITIES,
  type Microsoft365Capability,
} from "@stll/api-contract/microsoft365";
import { GRAPH_USER_READ } from "@stll/api-contract/sso";

const BASE_SCOPES = ["offline_access", GRAPH_USER_READ] as const;

// Microsoft lists these delegated scopes as not needing administrator
// consent, but a tenant that restricts user consent needs an administrator
// to grant them. Requesting a scope grants nothing without Microsoft's
// consent response.
const READ_CAPABILITY_SCOPES = {
  "files.read": [
    "https://graph.microsoft.com/Files.Read.All",
    "https://graph.microsoft.com/Sites.Read.All",
  ],
  "calendar.read": ["https://graph.microsoft.com/Calendars.Read"],
} as const;

type ReadCapability = keyof typeof READ_CAPABILITY_SCOPES;

/** The only write scope a capability may request: file content. */
export type WriteGraphScope = "https://graph.microsoft.com/Files.ReadWrite.All";

const WRITE_CAPABILITY_SCOPES = {
  "files.readwrite": ["https://graph.microsoft.com/Files.ReadWrite.All"],
} as const satisfies Record<
  Exclude<Microsoft365Capability, ReadCapability>,
  readonly WriteGraphScope[]
>;

const CAPABILITY_SCOPES = {
  ...READ_CAPABILITY_SCOPES,
  ...WRITE_CAPABILITY_SCOPES,
} as const satisfies Record<Microsoft365Capability, readonly string[]>;

type DeclaredGraphScope =
  | (typeof BASE_SCOPES)[number]
  | (typeof READ_CAPABILITY_SCOPES)[ReadCapability][number];

// Adding a write or send scope to the read catalogue fails the read-scope
// check; a write scope enters only through `WriteGraphScope`.
export type ReadOnlyGraphScope = {
  [Scope in DeclaredGraphScope]: Lowercase<Scope> extends
    `${string}write${string}` | `${string}send${string}`
    ? never
    : Scope;
}[DeclaredGraphScope];

export const LEGACY_FILE_CAPABILITIES = ["files.read"] as const;

export const delegatedReadScopes = (
  capabilities: readonly ReadCapability[],
): string =>
  [
    ...new Set([
      ...BASE_SCOPES,
      ...capabilities.flatMap(
        (capability) => READ_CAPABILITY_SCOPES[capability],
      ),
    ] satisfies readonly ReadOnlyGraphScope[]),
  ].join(" ");

type SharepointPolicy = {
  sharepointConnectionEnabled: boolean;
  microsoft365CalendarReadEnabled: boolean;
  sharepointFileWriteEnabled: boolean;
};

/** The settings columns every policy reader selects, one per policy field. */
export const SHAREPOINT_POLICY_COLUMNS = {
  sharepointConnectionEnabled: true,
  microsoft365CalendarReadEnabled: true,
  sharepointFileWriteEnabled: true,
} as const satisfies Record<keyof SharepointPolicy, true>;

/** The policy of an organization without a settings row. */
export const NO_SHAREPOINT_POLICY = {
  sharepointConnectionEnabled: false,
  microsoft365CalendarReadEnabled: false,
  sharepointFileWriteEnabled: false,
} as const satisfies SharepointPolicy;

export const capabilityEnabled = (
  policy: SharepointPolicy | null | undefined,
  capability: Microsoft365Capability,
): boolean => {
  if (!policy) {
    return false;
  }
  switch (capability) {
    case "files.read":
      return policy.sharepointConnectionEnabled;
    case "calendar.read":
      return policy.microsoft365CalendarReadEnabled;
    case "files.readwrite":
      return (
        policy.sharepointConnectionEnabled && policy.sharepointFileWriteEnabled
      );
    default: {
      capability satisfies never;
      return panic("Unknown Microsoft 365 capability");
    }
  }
};

const normalizeScope = (scope: string) =>
  scope.replace(/^https:\/\/graph\.microsoft\.com\//iu, "").toLowerCase();

export const scopeSet = (scope: string | null) =>
  [
    ...new Set((scope ?? "").split(/\s+/u).filter(Boolean).map(normalizeScope)),
  ].toSorted();

export const grantsProfileRead = (scope: string) =>
  scopeSet(scope.replaceAll(",", " ")).includes(
    normalizeScope(GRAPH_USER_READ),
  );

export const grantedCapabilities = (scope: string | null) => {
  const granted = new Set(scopeSet(scope));
  return MICROSOFT365_CAPABILITIES.filter((capability) =>
    CAPABILITY_SCOPES[capability].every((required) =>
      granted.has(normalizeScope(required)),
    ),
  );
};

type DelegatedScopesOptions = {
  requested: readonly Microsoft365Capability[];
  grantedScope: string | null;
  policy: SharepointPolicy | null | undefined;
};

// Retain only provider grants that the current org policy still permits.
// Unknown provider scopes never become a new authorization request.
export const delegatedScopes = ({
  requested,
  grantedScope,
  policy,
}: DelegatedScopesOptions): string => {
  const granted = new Set(scopeSet(grantedScope));
  const retained = MICROSOFT365_CAPABILITIES.filter((capability) =>
    capabilityEnabled(policy, capability),
  )
    .flatMap((capability) => CAPABILITY_SCOPES[capability])
    .filter((scope) => granted.has(normalizeScope(scope)));
  return [
    ...new Set([
      ...BASE_SCOPES,
      ...retained,
      ...requested
        .filter((capability) => capabilityEnabled(policy, capability))
        .flatMap((capability) => CAPABILITY_SCOPES[capability]),
    ]),
  ].join(" ");
};

export const boundGrantedScope = ({
  ceiling,
  returned,
}: {
  ceiling: string | null;
  returned: string | null;
}): string => {
  const allowed = new Set(scopeSet(ceiling));
  return (returned ?? "")
    .split(/\s+/u)
    .filter((scope) => allowed.has(normalizeScope(scope)))
    .join(" ");
};

export const consentedScopes = ({
  providerScope,
  requestedScope,
  policy,
}: {
  providerScope: string | undefined;
  requestedScope: string;
  policy: SharepointPolicy | null | undefined;
}): string => {
  // Microsoft may omit the response scope; in that case the token carries
  // the scopes requested in this exact authorization or refresh exchange.
  const grantedScope = providerScope ?? requestedScope;
  const allowed = new Set(
    scopeSet(
      delegatedScopes({ requested: [], grantedScope: requestedScope, policy }),
    ),
  );
  const ceiling = requestedScope
    .split(/\s+/u)
    .filter((scope) => allowed.has(normalizeScope(scope)))
    .join(" ");
  return boundGrantedScope({ ceiling, returned: grantedScope });
};

import { panic } from "better-result";

import { ORGANIZATION_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso-entry";

import type { SafeId } from "@/api/lib/branded-types";

export const ORGANIZATION_SCOPE_REFUSAL = {
  code: ORGANIZATION_SIGN_IN_REQUIRED_CODE,
  message: "Sign in again to open this organization.",
} as const;

export type SessionScope =
  | { kind: "independent" }
  | { kind: "company"; organizationId: string }
  | { kind: "handoff"; organizationId: string }
  | { kind: "unavailable" };

type StoredSessionScope = {
  ssoProviderId: string | null;
  originConsentId: string | null;
  scopeOrganizationId: string | null;
};

export const admitsOrganization = (
  scope: SessionScope,
  organizationId: SafeId<"organization">,
): boolean => {
  switch (scope.kind) {
    case "independent":
      return true;
    case "company":
    case "handoff":
      return scope.organizationId === organizationId;
    case "unavailable":
      return false;
    default:
      scope satisfies never;
      return panic("Unknown session scope");
  }
};

/** Only for a stored human browser session. Social sign-in has no company generation. */
export const sessionScope = ({
  ssoProviderId,
  originConsentId,
  scopeOrganizationId: organizationId,
}: StoredSessionScope): SessionScope => {
  if (ssoProviderId === null && originConsentId === null) {
    return { kind: "independent" };
  }
  if (
    organizationId === null ||
    (ssoProviderId !== null && originConsentId !== null)
  ) {
    return { kind: "unavailable" };
  }
  return ssoProviderId === null
    ? { kind: "handoff", organizationId }
    : { kind: "company", organizationId };
};

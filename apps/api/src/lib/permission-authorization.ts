import { panic } from "better-result";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import type { PermissionInput } from "@stll/permissions";
import {
  isOrganizationManagementRole,
  memberHasPermissions,
} from "@stll/permissions";

import type { MemberRole } from "@/api/lib/member-roles";

/**
 * What the credential behind a request may spend on top of its member role.
 * A person's session carries the role alone. A machine credential (an API key
 * minted with an explicit permission subset) is attenuated: every decision
 * spends only what both the role and that subset grant. The discriminator is
 * required, so a context built without it cannot read as full role authority.
 */
export type CredentialAuthority =
  { type: "session" } | { type: "attenuated"; permissions: PermissionInput };

export const SESSION_CREDENTIAL = Object.freeze({
  type: "session",
} as const satisfies CredentialAuthority);

const AUTHORITY = Symbol("member-authority");
type MemberAuthorityData = {
  role: MemberRole;
  billingAccess?: boolean;
  credential: CredentialAuthority;
};
class MemberAuthority {
  readonly #data: MemberAuthorityData;
  constructor(data: MemberAuthorityData) {
    // A caller can keep the request object and its action arrays after a
    // tool is approved. Only the explicit membership refresh changes scope.
    this.#data = {
      ...data,
      credential:
        data.credential.type === "session"
          ? SESSION_CREDENTIAL
          : structuredClone(data.credential),
    };
  }
  [AUTHORITY](): MemberAuthorityData {
    return this.#data;
  }
}
export type AuthorizedMemberRole = MemberAuthority;

export const authorizedMemberRole = (
  data: MemberAuthorityData,
): AuthorizedMemberRole => new MemberAuthority(data);

export const credentialPermissionsForContext = (
  authority: AuthorizedMemberRole,
): PermissionInput | undefined => {
  const { credential } = authority[AUTHORITY]();
  switch (credential.type) {
    case "session":
      return undefined;
    case "attenuated":
      return structuredClone(credential.permissions);
    default:
      credential satisfies never;
      return panic(`Unhandled credential: ${String(credential)}`);
  }
};

export const roleForDisplay = (authority: AuthorizedMemberRole): MemberRole =>
  authority[AUTHORITY]().role;

/**
 * The same credential applied to the member's role as it stands now: a check
 * made after the request started (an approved tool call) re-reads the role
 * and keeps whatever the credential attenuates.
 */
type CurrentMemberRoleOptions = {
  authority: AuthorizedMemberRole;
  role: MemberRole;
  billingAccess: boolean;
};
export const withCurrentMemberRole = ({
  authority,
  role,
  billingAccess,
}: CurrentMemberRoleOptions): AuthorizedMemberRole =>
  authorizedMemberRole({
    role,
    billingAccess,
    credential: authority[AUTHORITY]().credential,
  });

/** The authority of a person's own session. */
export const sessionMemberRole = (
  role: MemberRole,
  billingAccess = false,
): AuthorizedMemberRole =>
  authorizedMemberRole({ role, billingAccess, credential: SESSION_CREDENTIAL });

export const memberBillingAccess = (authority: AuthorizedMemberRole): boolean =>
  authority[AUTHORITY]().billingAccess === true;

/** Revalidates a persisted membership after the request's credential check. */
export const hasCurrentMemberPermission = (
  role: MemberRole,
  permissions: PermissionInput,
): boolean => hasMemberPermission(sessionMemberRole(role), permissions);

/**
 * A permission set widened to an index signature. An ordinary assignment
 * rather than a cast: it lets an arbitrary resource name be looked up
 * (yielding `undefined` for one the set does not carry) without asserting
 * anything the compiler cannot already check.
 */
type PermissionActionsByResource = Record<
  string,
  readonly string[] | undefined
>;

/**
 * Does `granted` cover every resource/action pair in `requested`? A resource
 * the grant does not name is not granted, and an unlisted action on a named
 * resource is not granted either.
 */
export const grantsPermissions = (
  granted: PermissionInput,
  requested: PermissionInput,
): boolean => {
  const grantedByResource: PermissionActionsByResource = granted;
  const requestedByResource: PermissionActionsByResource = requested;

  return Object.keys(requestedByResource).every((resource) => {
    const requestedActions = requestedByResource[resource];
    if (requestedActions === undefined) {
      return true;
    }
    // `Object.hasOwn` before the index read: a resource named after an
    // inherited key (`constructor`, `__proto__`) would otherwise resolve to a
    // prototype value and make `includes` throw instead of denying.
    const grantedActions = Object.hasOwn(grantedByResource, resource)
      ? grantedByResource[resource]
      : undefined;
    if (!Array.isArray(grantedActions)) {
      return false;
    }
    return requestedActions.every((action) => grantedActions.includes(action));
  });
};

/**
 * The single authorization read: `permissions` are granted only when the
 * member role grants them AND, for an attenuated credential, the credential's
 * own set grants them too. Every permission decision goes through this, so a
 * credential's attenuation cannot be lost by taking the role's word for it.
 */
export const hasMemberPermission = (
  authority: AuthorizedMemberRole,
  permissions: PermissionInput,
): boolean => {
  if (
    !memberHasPermissions({
      role: authority[AUTHORITY]().role,
      billingAccess: memberBillingAccess(authority),
      permissions,
    })
  ) {
    return false;
  }
  const { credential } = authority[AUTHORITY]();
  switch (credential.type) {
    case "session":
      return true;
    case "attenuated":
      return grantsPermissions(credential.permissions, permissions);
    default: {
      credential satisfies never;
      return panic(`Unhandled credential: ${String(credential)}`);
    }
  }
};

/**
 * The member roles that grant `permissions` by themselves, for a statement
 * that asks which other members could act. The caller's own authority goes
 * through `hasMemberPermission`, which also counts their credential.
 */
export const rolesGranting = (permissions: PermissionInput): MemberRole[] =>
  ORGANIZATION_ROLE_NAMES.filter((role) =>
    memberHasPermissions({ role, billingAccess: false, permissions }),
  );

/**
 * Organization management (owner or admin) acting through `permissions`: the
 * role must be a management role and the request must be able to spend the
 * permission that override uses.
 */
export const hasManagementPermission = (
  authority: AuthorizedMemberRole,
  permissions: PermissionInput,
): boolean =>
  isOrganizationManagementRole(authority[AUTHORITY]().role) &&
  hasMemberPermission(authority, permissions);

export const isManagementRole = (role: string): role is "owner" | "admin" =>
  isOrganizationManagementRole(role);

type MemberRoleContext = {
  memberRole: unknown;
};

const hasOwnMemberRole = (ctx: object): ctx is MemberRoleContext =>
  Object.hasOwn(ctx, "memberRole");

const isAuthorizedMemberRole = (
  value: unknown,
): value is AuthorizedMemberRole => value instanceof MemberAuthority;

export const readAuthorizedMemberRole = (
  ctx: object,
): AuthorizedMemberRole | null =>
  hasOwnMemberRole(ctx) && isAuthorizedMemberRole(ctx.memberRole)
    ? ctx.memberRole
    : null;

/**
 * Read-only, redacted invariants for the Better Auth 1.6 -> 1.7 migration.
 *
 * The audit deliberately keeps database rows and counts out of its report.
 * Counts live only in a private baseline file passed between rehearsal phases;
 * stdout contains stable check names and statuses only.
 */

import { Result, TaggedError } from "better-result";
import { getColumns, getTableName, sql } from "drizzle-orm";
import type { SQL, Table } from "drizzle-orm";
import * as v from "valibot";

import {
  AUTH_CREDENTIAL_PROVIDER_ID,
  AUTH_SOCIAL_PROVIDER_IDS,
} from "@stll/auth-model";
import { compareCodeUnit } from "@stll/collation";
import { createSha256 } from "@stll/sha256/bun";
import type { Sha256Hasher } from "@stll/sha256/types";

import { authSchema, SSO_PROVIDER_ID_PATTERN } from "@/api/db/auth-schema";
import { executedRows } from "@/api/lib/db/executed-rows";
import ROLE_POLICY_CENSUS from "@/api/lib/db/role-policy-census.json" with { type: "json" };
import { escapeLike } from "@/api/lib/escape-like";
import { isRecord } from "@/api/lib/type-guards";

export const BETTER_AUTH_AUDIT_MODES = {
  POST_BACKFILL: "post-backfill",
  POST_MIGRATION: "post-migration",
  PRE_MIGRATION: "pre-migration",
  // A restored copy of the current database: every invariant that stands on
  // the database alone, with no baseline and no identity map.
  RESTORED_COPY: "restored-copy",
} as const;

export type BetterAuthAuditMode =
  (typeof BETTER_AUTH_AUDIT_MODES)[keyof typeof BETTER_AUTH_AUDIT_MODES];

/** The migration phases, which read or write a private baseline. */
export type BetterAuthMigrationPhaseAuditMode = Exclude<
  BetterAuthAuditMode,
  typeof BETTER_AUTH_AUDIT_MODES.RESTORED_COPY
>;

const AUTH_PROVIDER_IDS = {
  CREDENTIAL: "credential",
  GOOGLE: "google",
  MICROSOFT: "microsoft",
} as const;

const ACCOUNT_ISSUERS = {
  CREDENTIAL: "local:credential",
  GOOGLE: "https://accounts.google.com",
  MICROSOFT_PREFIX: "https://login.microsoftonline.com/",
  MICROSOFT_SUFFIX: "/v2.0",
} as const;

const TRANSFORMED_ACCOUNT_COLUMNS = new Set(["issuer"]);
const INTRODUCED_OAUTH_COLUMNS = {
  oauthAccessToken: new Set([
    "authorization_code_id",
    "confirmation",
    "requested_user_info_claims",
    "resources",
    "revoked",
  ]),
  oauthClient: new Set([
    "application_type",
    "backchannel_logout_session_required",
    "backchannel_logout_uri",
    "client_credentials_scopes",
    "client_discovery_id",
    "dpop_bound_access_tokens",
    "jwks",
    "jwks_uri",
  ]),
  oauthConsent: new Set(["requested_user_info_claims", "resources"]),
  oauthRefreshToken: new Set([
    "authorization_code_id",
    "confirmation",
    "requested_user_info_claims",
    "resources",
    "rotated_at",
    "rotation_replay_expires_at",
    "rotation_replay_response",
  ]),
} as const;
const MICROSOFT_ACCOUNT_ID_CENSUS_SENTINEL =
  "better-auth-1.7-trusted-microsoft-identity";

const preservedAccountColumnNames = () =>
  columnNames(authSchema.account).filter(
    (column) => !TRANSFORMED_ACCOUNT_COLUMNS.has(column),
  );

type AuthModel = keyof typeof authSchema;

type ForeignKeyPolicy = {
  column: string;
  referencedColumn: string;
  referencedModel: AuthModel;
};

type AuthTableAuditPolicy = {
  foreignKeys: readonly ForeignKeyPolicy[];
  preservedColumns: readonly string[];
  tableName: string;
};

type AuthAccessPolicy = {
  access: "denied" | "scoped";
  policies: readonly AuthPolicyRule[];
  tableName: string;
};

type AuthPolicyRule = {
  command: "ALL" | "SELECT" | "UPDATE";
  name: string;
  predicate: "deny" | "scoped-read" | "scoped-write";
};

const columnNames = (table: Table) =>
  Object.values(getColumns(table)).map(({ name }) => name);

const preservedColumnNames = (table: Table, introduced: ReadonlySet<string>) =>
  columnNames(table).filter((column) => !introduced.has(column));

/**
 * Total by construction: adding a table to `authSchema` fails typechecking
 * until its preservation and reachability policy is chosen here.
 */
export const AUTH_TABLE_AUDIT_POLICY = {
  account: {
    foreignKeys: [
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    // Better Auth 1.7 adds issuer. Microsoft account_id deliberately changes
    // from sub to a verified oid, so the census masks only that provider's
    // value while preserving Google and credential account IDs byte-for-byte.
    // The trusted identity projection below owns the Microsoft transition.
    preservedColumns: preservedAccountColumnNames(),
    tableName: getTableName(authSchema.account),
  },
  apikey: {
    foreignKeys: [
      {
        column: "reference_id",
        referencedColumn: "id",
        referencedModel: "user",
      },
    ],
    preservedColumns: columnNames(authSchema.apikey),
    tableName: getTableName(authSchema.apikey),
  },
  invitation: {
    foreignKeys: [
      {
        column: "organization_id",
        referencedColumn: "id",
        referencedModel: "organization",
      },
      { column: "inviter_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: columnNames(authSchema.invitation),
    tableName: getTableName(authSchema.invitation),
  },
  jwks: {
    foreignKeys: [],
    preservedColumns: columnNames(authSchema.jwks),
    tableName: getTableName(authSchema.jwks),
  },
  member: {
    foreignKeys: [
      {
        column: "organization_id",
        referencedColumn: "id",
        referencedModel: "organization",
      },
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: columnNames(authSchema.member),
    tableName: getTableName(authSchema.member),
  },
  oauthAccessToken: {
    foreignKeys: [
      {
        column: "client_id",
        referencedColumn: "client_id",
        referencedModel: "oauthClient",
      },
      {
        column: "session_id",
        referencedColumn: "id",
        referencedModel: "session",
      },
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
      {
        column: "refresh_id",
        referencedColumn: "id",
        referencedModel: "oauthRefreshToken",
      },
    ],
    preservedColumns: preservedColumnNames(
      authSchema.oauthAccessToken,
      INTRODUCED_OAUTH_COLUMNS.oauthAccessToken,
    ),
    tableName: getTableName(authSchema.oauthAccessToken),
  },
  oauthClient: {
    foreignKeys: [
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: preservedColumnNames(
      authSchema.oauthClient,
      INTRODUCED_OAUTH_COLUMNS.oauthClient,
    ),
    tableName: getTableName(authSchema.oauthClient),
  },
  oauthConsent: {
    foreignKeys: [
      {
        column: "client_id",
        referencedColumn: "client_id",
        referencedModel: "oauthClient",
      },
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: preservedColumnNames(
      authSchema.oauthConsent,
      INTRODUCED_OAUTH_COLUMNS.oauthConsent,
    ),
    tableName: getTableName(authSchema.oauthConsent),
  },
  oauthRefreshToken: {
    foreignKeys: [
      {
        column: "client_id",
        referencedColumn: "client_id",
        referencedModel: "oauthClient",
      },
      {
        column: "session_id",
        referencedColumn: "id",
        referencedModel: "session",
      },
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: preservedColumnNames(
      authSchema.oauthRefreshToken,
      INTRODUCED_OAUTH_COLUMNS.oauthRefreshToken,
    ),
    tableName: getTableName(authSchema.oauthRefreshToken),
  },
  organization: {
    foreignKeys: [],
    preservedColumns: columnNames(authSchema.organization),
    tableName: getTableName(authSchema.organization),
  },
  oauthClientAssertion: {
    foreignKeys: [],
    preservedColumns: columnNames(authSchema.oauthClientAssertion),
    tableName: getTableName(authSchema.oauthClientAssertion),
  },
  oauthClientResource: {
    foreignKeys: [
      {
        column: "client_id",
        referencedColumn: "client_id",
        referencedModel: "oauthClient",
      },
      {
        column: "resource_id",
        referencedColumn: "identifier",
        referencedModel: "oauthResource",
      },
    ],
    preservedColumns: columnNames(authSchema.oauthClientResource),
    tableName: getTableName(authSchema.oauthClientResource),
  },
  oauthResource: {
    foreignKeys: [],
    preservedColumns: columnNames(authSchema.oauthResource),
    tableName: getTableName(authSchema.oauthResource),
  },
  session: {
    foreignKeys: [
      {
        column: "origin_consent_id",
        referencedColumn: "id",
        referencedModel: "oauthConsent",
      },
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: columnNames(authSchema.session),
    tableName: getTableName(authSchema.session),
  },
  scimConnectionBinding: {
    foreignKeys: [
      {
        column: "provisioning_domain_id",
        referencedColumn: "id",
        referencedModel: "organization",
      },
    ],
    preservedColumns: columnNames(authSchema.scimConnectionBinding),
    tableName: getTableName(authSchema.scimConnectionBinding),
  },
  scimGroup: {
    foreignKeys: [
      {
        column: "provisioning_domain_id",
        referencedColumn: "id",
        referencedModel: "organization",
      },
    ],
    preservedColumns: columnNames(authSchema.scimGroup),
    tableName: getTableName(authSchema.scimGroup),
  },
  scimGroupMember: {
    foreignKeys: [
      {
        column: "group_id",
        referencedColumn: "id",
        referencedModel: "scimGroup",
      },
      {
        column: "scim_user_id",
        referencedColumn: "id",
        referencedModel: "scimUser",
      },
    ],
    preservedColumns: columnNames(authSchema.scimGroupMember),
    tableName: getTableName(authSchema.scimGroupMember),
  },
  scimIdentityTombstone: {
    foreignKeys: [
      {
        column: "provisioning_domain_id",
        referencedColumn: "id",
        referencedModel: "organization",
      },
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: columnNames(authSchema.scimIdentityTombstone),
    tableName: getTableName(authSchema.scimIdentityTombstone),
  },
  scimManagedConnection: {
    foreignKeys: [
      {
        column: "provisioning_domain_id",
        referencedColumn: "id",
        referencedModel: "organization",
      },
    ],
    preservedColumns: columnNames(authSchema.scimManagedConnection),
    tableName: getTableName(authSchema.scimManagedConnection),
  },
  scimManagedConnectionEvent: {
    foreignKeys: [
      {
        column: "connection_record_id",
        referencedColumn: "id",
        referencedModel: "scimManagedConnection",
      },
    ],
    preservedColumns: columnNames(authSchema.scimManagedConnectionEvent),
    tableName: getTableName(authSchema.scimManagedConnectionEvent),
  },
  scimManagedCredential: {
    foreignKeys: [
      {
        column: "connection_record_id",
        referencedColumn: "id",
        referencedModel: "scimManagedConnection",
      },
    ],
    preservedColumns: columnNames(authSchema.scimManagedCredential),
    tableName: getTableName(authSchema.scimManagedCredential),
  },
  scimProjectionGrant: {
    foreignKeys: [
      {
        column: "provisioning_domain_id",
        referencedColumn: "id",
        referencedModel: "organization",
      },
      {
        column: "scim_user_id",
        referencedColumn: "id",
        referencedModel: "scimUser",
      },
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: columnNames(authSchema.scimProjectionGrant),
    tableName: getTableName(authSchema.scimProjectionGrant),
  },
  scimSubject: {
    foreignKeys: [
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: columnNames(authSchema.scimSubject),
    tableName: getTableName(authSchema.scimSubject),
  },
  scimUser: {
    foreignKeys: [
      {
        column: "provisioning_domain_id",
        referencedColumn: "id",
        referencedModel: "organization",
      },
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: columnNames(authSchema.scimUser),
    tableName: getTableName(authSchema.scimUser),
  },
  ssoProvider: {
    foreignKeys: [
      {
        column: "organization_id",
        referencedColumn: "id",
        referencedModel: "organization",
      },
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: columnNames(authSchema.ssoProvider),
    tableName: getTableName(authSchema.ssoProvider),
  },
  twoFactor: {
    foreignKeys: [
      { column: "user_id", referencedColumn: "id", referencedModel: "user" },
    ],
    preservedColumns: columnNames(authSchema.twoFactor),
    tableName: getTableName(authSchema.twoFactor),
  },
  user: {
    foreignKeys: [],
    preservedColumns: columnNames(authSchema.user),
    tableName: getTableName(authSchema.user),
  },
  verification: {
    foreignKeys: [],
    preservedColumns: columnNames(authSchema.verification),
    tableName: getTableName(authSchema.verification),
  },
} as const satisfies Record<AuthModel, AuthTableAuditPolicy>;

const isAuthModel = (value: string): value is AuthModel =>
  Object.hasOwn(AUTH_TABLE_AUDIT_POLICY, value);

/**
 * Separate from table coverage on purpose. A 1.7-only table is audited but is
 * not expected in the baseline written by the 1.6 image. When `authSchema`
 * grows, this total map forces that preservation decision at compile time.
 */
const AUTH_BASELINE_DISPOSITION = {
  account: "preserve",
  apikey: "preserve",
  invitation: "preserve",
  jwks: "preserve",
  member: "preserve",
  oauthAccessToken: "preserve",
  oauthClient: "preserve",
  oauthClientAssertion: "introduced",
  oauthClientResource: "introduced",
  oauthConsent: "preserve",
  oauthRefreshToken: "preserve",
  oauthResource: "introduced",
  organization: "preserve",
  session: "preserve",
  scimConnectionBinding: "introduced",
  scimGroup: "introduced",
  scimGroupMember: "introduced",
  scimIdentityTombstone: "introduced",
  scimManagedConnection: "introduced",
  scimManagedConnectionEvent: "introduced",
  scimManagedCredential: "introduced",
  scimProjectionGrant: "introduced",
  scimSubject: "introduced",
  scimUser: "introduced",
  ssoProvider: "introduced",
  twoFactor: "preserve",
  user: "preserve",
  verification: "preserve",
} as const satisfies Record<AuthModel, "introduced" | "preserve">;

const isPreservedDisposition = (value: "introduced" | "preserve") =>
  value === "preserve";

export const AUTH_BASELINE_MODEL_NAMES = Object.keys(AUTH_BASELINE_DISPOSITION)
  .filter(isAuthModel)
  .filter((model) => isPreservedDisposition(AUTH_BASELINE_DISPOSITION[model]));
const AUTH_TABLE_POLICIES = Object.values(AUTH_TABLE_AUDIT_POLICY);

const PRESERVED_AUTH_TABLE_NAMES = AUTH_BASELINE_MODEL_NAMES.flatMap((model) =>
  isAuthModel(model) ? [AUTH_TABLE_AUDIT_POLICY[model].tableName] : [],
);

const AUTH_ACCESS_POLICY = {
  account: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.account.tableName,
  },
  apikey: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.apikey.tableName,
  },
  invitation: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.invitation.tableName,
  },
  jwks: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.jwks.tableName,
  },
  member: {
    access: "scoped",
    policies: [
      {
        command: "SELECT",
        name: "auth_member_select",
        predicate: "scoped-read",
      },
      {
        command: "UPDATE",
        name: "auth_member_update_last_active_workspace",
        predicate: "scoped-write",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.member.tableName,
  },
  oauthAccessToken: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.oauthAccessToken.tableName,
  },
  oauthClient: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.oauthClient.tableName,
  },
  oauthClientAssertion: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.oauthClientAssertion.tableName,
  },
  oauthClientResource: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.oauthClientResource.tableName,
  },
  oauthConsent: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.oauthConsent.tableName,
  },
  oauthRefreshToken: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.oauthRefreshToken.tableName,
  },
  oauthResource: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.oauthResource.tableName,
  },
  organization: {
    access: "scoped",
    policies: [
      {
        command: "SELECT",
        name: "auth_organization_select",
        predicate: "scoped-read",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.organization.tableName,
  },
  session: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.session.tableName,
  },
  scimConnectionBinding: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimConnectionBinding.tableName,
  },
  scimGroup: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimGroup.tableName,
  },
  scimGroupMember: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimGroupMember.tableName,
  },
  scimIdentityTombstone: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimIdentityTombstone.tableName,
  },
  scimManagedConnection: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimManagedConnection.tableName,
  },
  scimManagedConnectionEvent: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimManagedConnectionEvent.tableName,
  },
  scimManagedCredential: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimManagedCredential.tableName,
  },
  scimProjectionGrant: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimProjectionGrant.tableName,
  },
  scimSubject: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimSubject.tableName,
  },
  scimUser: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.scimUser.tableName,
  },
  ssoProvider: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.ssoProvider.tableName,
  },
  twoFactor: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.twoFactor.tableName,
  },
  user: {
    access: "scoped",
    policies: [
      {
        command: "SELECT",
        name: "auth_user_select",
        predicate: "scoped-read",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.user.tableName,
  },
  verification: {
    access: "denied",
    policies: [
      {
        command: "ALL",
        name: "auth_no_stella_access",
        predicate: "deny",
      },
    ],
    tableName: AUTH_TABLE_AUDIT_POLICY.verification.tableName,
  },
} as const satisfies Record<AuthModel, AuthAccessPolicy>;

const FUTURE_AUTH_TABLES = {
  OAUTH_CLIENT_ASSERTION: "oauth_client_assertion",
  OAUTH_CLIENT_RESOURCE: "oauth_client_resource",
  OAUTH_RESOURCE: "oauth_resource",
} as const;

const POST_BACKFILL_COLUMNS = {
  account: ["issuer"],
  oauth_access_token: ["resources"],
  oauth_client: ["application_type", "client_credentials_scopes"],
  oauth_consent: ["resources"],
  oauth_client_resource: ["client_id", "resource_id"],
  oauth_resource: ["identifier"],
  oauth_refresh_token: ["resources"],
} as const;

const POST_MIGRATION_COLUMNS = {
  account: ["issuer"],
  oauth_access_token: [
    "authorization_code_id",
    "confirmation",
    "requested_user_info_claims",
    "resources",
    "revoked",
  ],
  oauth_client: [
    "application_type",
    "backchannel_logout_session_required",
    "backchannel_logout_uri",
    "client_credentials_scopes",
    "client_discovery_id",
    "dpop_bound_access_tokens",
    "jwks",
    "jwks_uri",
    // Kept through the rollback window for the Better Auth 1.6 image.
    "public",
    "type",
  ],
  oauth_client_assertion: ["expires_at", "id"],
  oauth_client_resource: [
    "client_id",
    "created_at",
    "id",
    "metadata",
    "resource_id",
  ],
  oauth_consent: ["requested_user_info_claims", "resources"],
  oauth_refresh_token: [
    "authorization_code_id",
    "confirmation",
    "requested_user_info_claims",
    "resources",
    "rotated_at",
    "rotation_replay_expires_at",
    "rotation_replay_response",
  ],
  oauth_resource: [
    "access_token_ttl",
    "allowed_scopes",
    "created_at",
    "custom_claims",
    "disabled",
    "dpop_bound_access_tokens_required",
    "id",
    "identifier",
    "metadata",
    "name",
    "policy_version",
    "refresh_token_ttl",
    "signing_algorithm",
    "signing_key_id",
    "updated_at",
  ],
} as const;

export const BETTER_AUTH_AUDIT_CHECKS = {
  ACCOUNT_IDENTITY_COMPLETE: "account-identity-complete",
  ACCOUNT_IDENTITY_CONSTRAINTS: "account-identity-constraints",
  ACCOUNT_IDENTITY_MAPPING_COMPLETE: "account-identity-mapping-complete",
  ACCOUNT_IDENTITY_PROJECTED_UNIQUE: "account-identity-projected-unique",
  ACCOUNT_IDENTITIES_MATCH_TRUSTED_PROJECTION:
    "account-identities-match-trusted-projection",
  ACCOUNT_IDENTITY_UNIQUE: "account-identity-unique",
  ACCOUNT_ISSUERS_TRUSTED: "account-issuers-trusted",
  ACCOUNT_PROVIDERS_CLASSIFIED: "account-providers-classified",
  ACCOUNT_PROVIDERS_CURRENT: "account-providers-current",
  AUTH_FOREIGN_KEYS_REACHABLE: "auth-foreign-keys-reachable",
  AUTH_FOREIGN_KEYS_VALIDATED: "auth-foreign-keys-validated",
  AUTH_ACCESS_BOUNDARIES: "auth-access-boundaries",
  AUTH_ROWS_BASELINED: "auth-rows-baselined",
  AUTH_ROWS_PRESERVED: "auth-rows-preserved",
  CREDENTIAL_ACCOUNT_OWNERSHIP: "credential-account-ownership",
  CURRENT_SCHEMA_COMPLETE: "current-auth-schema-complete",
  FINAL_ACCOUNT_CONSTRAINTS: "final-account-constraints",
  FINAL_SCHEMA_COMPLETE: "final-auth-schema-complete",
  OAUTH_CLIENTS_CLASSIFIED: "oauth-clients-classified",
  OAUTH_CLIENT_RESOURCE_LINKS: "oauth-client-resource-links-complete",
  OAUTH_RESOURCE_REFERENCES: "oauth-resource-references-reachable",
  OAUTH_POLICY_MATCHES_TRUSTED_PROJECTION:
    "oauth-policy-matches-trusted-projection",
  OAUTH_POLICY_PROJECTED_VALID: "oauth-policy-projected-valid",
  OAUTH_POLICY_VALID: "oauth-policy-valid",
  POST_BACKFILL_SCHEMA_COMPLETE: "post-backfill-schema-complete",
  POST_MIGRATION_CONSTRAINTS: "post-migration-constraints",
} as const;

type BetterAuthAuditCheckName =
  (typeof BETTER_AUTH_AUDIT_CHECKS)[keyof typeof BETTER_AUTH_AUDIT_CHECKS];

const CHECKS_BY_MODE = {
  [BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION]: [
    BETTER_AUTH_AUDIT_CHECKS.CURRENT_SCHEMA_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_ACCESS_BOUNDARIES,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_REACHABLE,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_VALIDATED,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_PROVIDERS_CLASSIFIED,
    BETTER_AUTH_AUDIT_CHECKS.CREDENTIAL_ACCOUNT_OWNERSHIP,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_MAPPING_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_PROJECTED_UNIQUE,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_POLICY_PROJECTED_VALID,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_ROWS_BASELINED,
  ],
  [BETTER_AUTH_AUDIT_MODES.POST_BACKFILL]: [
    BETTER_AUTH_AUDIT_CHECKS.CURRENT_SCHEMA_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.POST_BACKFILL_SCHEMA_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_ACCESS_BOUNDARIES,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_REACHABLE,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_VALIDATED,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_PROVIDERS_CLASSIFIED,
    BETTER_AUTH_AUDIT_CHECKS.CREDENTIAL_ACCOUNT_OWNERSHIP,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_UNIQUE,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_ISSUERS_TRUSTED,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITIES_MATCH_TRUSTED_PROJECTION,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_POLICY_MATCHES_TRUSTED_PROJECTION,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_CLIENT_RESOURCE_LINKS,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_CLIENTS_CLASSIFIED,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_RESOURCE_REFERENCES,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_ROWS_PRESERVED,
  ],
  [BETTER_AUTH_AUDIT_MODES.POST_MIGRATION]: [
    BETTER_AUTH_AUDIT_CHECKS.CURRENT_SCHEMA_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.POST_BACKFILL_SCHEMA_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_ACCESS_BOUNDARIES,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_REACHABLE,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_VALIDATED,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_PROVIDERS_CLASSIFIED,
    BETTER_AUTH_AUDIT_CHECKS.CREDENTIAL_ACCOUNT_OWNERSHIP,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_UNIQUE,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_ISSUERS_TRUSTED,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITIES_MATCH_TRUSTED_PROJECTION,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_POLICY_MATCHES_TRUSTED_PROJECTION,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_CLIENT_RESOURCE_LINKS,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_CLIENTS_CLASSIFIED,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_RESOURCE_REFERENCES,
    BETTER_AUTH_AUDIT_CHECKS.FINAL_SCHEMA_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.FINAL_ACCOUNT_CONSTRAINTS,
    BETTER_AUTH_AUDIT_CHECKS.POST_MIGRATION_CONSTRAINTS,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_ROWS_PRESERVED,
  ],
  // The database as it stands today. The cutover's issuer checks (identity
  // complete, unique and trusted, and the final account constraints) and its
  // three-provider classification describe the table as the cutover left it;
  // Better Auth 1.7.3 retracted `issuer` and the provider set has grown since,
  // so providers are classified against the app's current set instead.
  [BETTER_AUTH_AUDIT_MODES.RESTORED_COPY]: [
    BETTER_AUTH_AUDIT_CHECKS.CURRENT_SCHEMA_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.POST_BACKFILL_SCHEMA_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_ACCESS_BOUNDARIES,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_REACHABLE,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_VALIDATED,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_PROVIDERS_CURRENT,
    BETTER_AUTH_AUDIT_CHECKS.CREDENTIAL_ACCOUNT_OWNERSHIP,
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_CONSTRAINTS,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_CLIENT_RESOURCE_LINKS,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_CLIENTS_CLASSIFIED,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_RESOURCE_REFERENCES,
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_POLICY_VALID,
    BETTER_AUTH_AUDIT_CHECKS.FINAL_SCHEMA_COMPLETE,
    BETTER_AUTH_AUDIT_CHECKS.POST_MIGRATION_CONSTRAINTS,
  ],
} as const satisfies Record<
  BetterAuthAuditMode,
  readonly BetterAuthAuditCheckName[]
>;

export type BetterAuthAuditCheck = {
  name: BetterAuthAuditCheckName;
  status: "failed" | "passed";
};

export type BetterAuthAuditBaseline = {
  accountIdentityProjection: {
    digest: string;
    rowCount: string;
  };
  accessPolicyDigest: string;
  formatVersion: 4;
  oauthPolicyProjection: {
    clientCount: string;
    digest: string;
    resourceCount: string;
  };
  tables: Record<
    string,
    {
      preservedColumns: readonly string[];
      primaryKeyDigest: string;
      rowContentDigest: string;
      rowCount: string;
    }
  >;
};

export type BetterAuthTrustedIdentityMap = {
  formatVersion: 1;
  microsoftAccounts: readonly {
    accountId: string;
    accountRowId: string;
    issuer: string;
    legacyAccountId: string;
  }[];
};

export type BetterAuthExpectedOAuthResource = {
  allowedScopes: readonly string[];
  identifier: string;
  name: string;
};

export type BetterAuthAuditReport = {
  checks: readonly BetterAuthAuditCheck[];
  mode: BetterAuthAuditMode;
  status: "failed" | "passed";
};

export class BetterAuthAuditError extends TaggedError("BetterAuthAuditError")<{
  cause?: unknown;
  code: "database-query-failed" | "invalid-baseline" | "invalid-identity-map";
  message: string;
}> {}

export type BetterAuthAuditDatabase = {
  execute: (statement: SQL) => Promise<unknown>;
};

type AuditRunResult = {
  baseline: BetterAuthAuditBaseline;
  report: BetterAuthAuditReport;
};

type AuditRowsResult = Result<unknown[], BetterAuthAuditError>;

const queryRows = async (
  database: BetterAuthAuditDatabase,
  statement: SQL,
): Promise<AuditRowsResult> => {
  const queried = await Result.tryPromise({
    try: async () => await database.execute(statement),
    catch: (cause) =>
      new BetterAuthAuditError({
        cause,
        code: "database-query-failed",
        message: "Better Auth audit database query failed",
      }),
  });
  if (Result.isError(queried)) {
    return queried;
  }
  return Result.ok(executedRows(queried.value));
};

const requiredString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const requiredBoolean = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : null;

const requiredStringArray = (value: unknown): readonly string[] | null =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? value
    : null;

const optionalStringArray = (value: unknown): readonly string[] | null =>
  value === null ? [] : requiredStringArray(value);

type AccountIdentityProjection = {
  collisionFree: boolean;
  digest: string;
  mappingComplete: boolean;
  rowCount: string;
};

const ACCOUNT_IDENTITY_PAGE_SIZE = 1000;

export const accountIdentityKeyDigest = (issuer: string, accountId: string) => {
  const hasher = createSha256();
  hasher.update(issuer);
  hasher.update("\0");
  hasher.update(accountId);
  return hasher.digest("hex");
};

export const updateAccountIdentityProjection = (
  hasher: Sha256Hasher,
  accountRowId: string,
  issuer: string,
  accountId: string,
) => {
  hasher.update(accountRowId);
  hasher.update("\0");
  hasher.update(issuer);
  hasher.update("\0");
  hasher.update(accountId);
  hasher.update("\0");
};

const readProjectedAccountIdentities = async (
  database: BetterAuthAuditDatabase,
  trustedIdentityMap: BetterAuthTrustedIdentityMap,
) => {
  const microsoftByAccountRowId = new Map(
    trustedIdentityMap.microsoftAccounts.map((identity) => [
      identity.accountRowId,
      identity,
    ]),
  );
  let mappingComplete =
    microsoftByAccountRowId.size ===
    trustedIdentityMap.microsoftAccounts.length;
  const seenMicrosoftAccountRowIds = new Set<string>();
  const projectionHasher = createSha256();
  const microsoftIdentityKeys = new Set(
    trustedIdentityMap.microsoftAccounts.map(({ accountId, issuer }) =>
      accountIdentityKeyDigest(issuer, accountId),
    ),
  );
  const collisionFree =
    microsoftIdentityKeys.size === trustedIdentityMap.microsoftAccounts.length;
  let after: string | null = null;
  let rowCount = 0n;

  const readNextPage = async (): Promise<
    Result<void, BetterAuthAuditError>
  > => {
    const statement =
      after === null
        ? sql`
            SELECT id AS "accountRowId",
                   account_id AS "accountId",
                   provider_id AS "providerId",
                   user_id AS "userId"
              FROM account
             ORDER BY id
             LIMIT ${ACCOUNT_IDENTITY_PAGE_SIZE}
          `
        : sql`
            SELECT id AS "accountRowId",
                   account_id AS "accountId",
                   provider_id AS "providerId",
                   user_id AS "userId"
              FROM account
             WHERE id > ${after}
             ORDER BY id
             LIMIT ${ACCOUNT_IDENTITY_PAGE_SIZE}
          `;
    const queried = await queryRows(database, statement);
    if (Result.isError(queried)) {
      return Result.err(queried.error);
    }

    for (const row of queried.value) {
      const accountRowId = isRecord(row)
        ? requiredString(row["accountRowId"])
        : null;
      const currentAccountId = isRecord(row)
        ? requiredString(row["accountId"])
        : null;
      const providerId = isRecord(row)
        ? requiredString(row["providerId"])
        : null;
      const userId = isRecord(row) ? requiredString(row["userId"]) : null;
      if (
        accountRowId === null ||
        currentAccountId === null ||
        providerId === null ||
        userId === null
      ) {
        return Result.err(
          new BetterAuthAuditError({
            code: "database-query-failed",
            message:
              "Better Auth account identity projection returned invalid data",
          }),
        );
      }

      let projectedIssuer = "local:invalid";
      let projectedAccountId = currentAccountId;
      const microsoftIdentity = microsoftByAccountRowId.get(accountRowId);
      switch (providerId) {
        case AUTH_PROVIDER_IDS.CREDENTIAL:
          projectedIssuer = ACCOUNT_ISSUERS.CREDENTIAL;
          projectedAccountId = userId;
          if (microsoftIdentity !== undefined) {
            mappingComplete = false;
          }
          break;
        case AUTH_PROVIDER_IDS.GOOGLE:
          projectedIssuer = ACCOUNT_ISSUERS.GOOGLE;
          if (microsoftIdentity !== undefined) {
            mappingComplete = false;
          }
          break;
        case AUTH_PROVIDER_IDS.MICROSOFT:
          // A row is mapped whether it still carries the legacy subject or
          // already the projected identity; the backfill is a fixed point and
          // its second pass audits rows it has already rewritten.
          if (
            microsoftIdentity === undefined ||
            (microsoftIdentity.legacyAccountId !== currentAccountId &&
              microsoftIdentity.accountId !== currentAccountId)
          ) {
            mappingComplete = false;
            break;
          }
          seenMicrosoftAccountRowIds.add(accountRowId);
          projectedIssuer = microsoftIdentity.issuer;
          projectedAccountId = microsoftIdentity.accountId;
          break;
        default:
          mappingComplete = false;
      }

      updateAccountIdentityProjection(
        projectionHasher,
        accountRowId,
        projectedIssuer,
        projectedAccountId,
      );
      after = accountRowId;
      rowCount += 1n;
    }
    return queried.value.length < ACCOUNT_IDENTITY_PAGE_SIZE
      ? Result.ok(undefined)
      : readNextPage();
  };
  const pagesRead = await readNextPage();
  if (Result.isError(pagesRead)) {
    return Result.err(pagesRead.error);
  }

  if (
    seenMicrosoftAccountRowIds.size !==
    trustedIdentityMap.microsoftAccounts.length
  ) {
    mappingComplete = false;
  }

  return Result.ok({
    collisionFree,
    digest: projectionHasher.digest("hex"),
    mappingComplete,
    rowCount: rowCount.toString(),
  } satisfies AccountIdentityProjection);
};

const readActualAccountIdentities = async (
  database: BetterAuthAuditDatabase,
) => {
  const projectionHasher = createSha256();
  let after: string | null = null;
  let rowCount = 0n;

  const readNextPage = async (): Promise<
    Result<void, BetterAuthAuditError>
  > => {
    const statement =
      after === null
        ? sql`
            SELECT id AS "accountRowId",
                   issuer,
                   account_id AS "accountId"
              FROM account
             ORDER BY id
             LIMIT ${ACCOUNT_IDENTITY_PAGE_SIZE}
          `
        : sql`
            SELECT id AS "accountRowId",
                   issuer,
                   account_id AS "accountId"
              FROM account
             WHERE id > ${after}
             ORDER BY id
             LIMIT ${ACCOUNT_IDENTITY_PAGE_SIZE}
          `;
    const queried = await queryRows(database, statement);
    if (Result.isError(queried)) {
      return Result.err(queried.error);
    }
    for (const row of queried.value) {
      const accountRowId = isRecord(row)
        ? requiredString(row["accountRowId"])
        : null;
      const issuer = isRecord(row) ? requiredString(row["issuer"]) : null;
      const accountId = isRecord(row) ? requiredString(row["accountId"]) : null;
      if (accountRowId === null || issuer === null || accountId === null) {
        return Result.err(
          new BetterAuthAuditError({
            code: "database-query-failed",
            message:
              "Better Auth account identity census returned invalid data",
          }),
        );
      }
      updateAccountIdentityProjection(
        projectionHasher,
        accountRowId,
        issuer,
        accountId,
      );
      after = accountRowId;
      rowCount += 1n;
    }
    return queried.value.length < ACCOUNT_IDENTITY_PAGE_SIZE
      ? Result.ok(undefined)
      : readNextPage();
  };
  const pagesRead = await readNextPage();
  if (Result.isError(pagesRead)) {
    return Result.err(pagesRead.error);
  }
  return Result.ok({
    digest: projectionHasher.digest("hex"),
    rowCount: rowCount.toString(),
  });
};

type OAuthPolicyProjection =
  BetterAuthAuditBaseline["oauthPolicyProjection"] & {
    valid: boolean;
  };

const OAUTH_POLICY_PAGE_SIZE = 1000;
// A client registered without an application type is treated by the provider
// as a web client; the audit and backfill project the same default so the
// stored policy matches the provider's own reading of the row.
export const DEFAULT_OAUTH_APPLICATION_TYPE = "web";

// Only a genuine SQL NULL takes the default; an absent or malformed value
// stays invalid so validation still rejects it.
export const readOAuthApplicationType = (row: Record<string, unknown>) =>
  row["applicationType"] === null
    ? DEFAULT_OAUTH_APPLICATION_TYPE
    : requiredString(row["applicationType"]);

const OAUTH_PROTOCOL_SCOPES = new Set([
  "email",
  "offline_access",
  "openid",
  "profile",
]);

export const updateOAuthPolicyValue = (
  hasher: Sha256Hasher,
  values: readonly string[],
) => {
  for (const value of values) {
    hasher.update(value);
    hasher.update("\0");
  }
};

const sortedUnique = (values: readonly string[]) =>
  [...new Set(values)].toSorted();

export const initializeOAuthPolicyProjection = (
  expectedResources: readonly BetterAuthExpectedOAuthResource[],
) => {
  const hasher = createSha256();
  const sortedResources = [...expectedResources].toSorted((left, right) =>
    compareCodeUnit(left.identifier, right.identifier),
  );
  let valid =
    sortedResources.length > 0 &&
    new Set(sortedResources.map(({ identifier }) => identifier)).size ===
      sortedResources.length;
  for (const resource of sortedResources) {
    const scopes = sortedUnique(resource.allowedScopes);
    valid &&=
      resource.identifier.length > 0 &&
      resource.name.length > 0 &&
      scopes.length > 0 &&
      scopes.length === resource.allowedScopes.length;
    updateOAuthPolicyValue(hasher, [
      "resource",
      resource.identifier,
      resource.name,
      ...scopes,
    ]);
  }
  return { hasher, resourceCount: BigInt(sortedResources.length), valid };
};

const readProjectedOAuthPolicy = async (
  database: BetterAuthAuditDatabase,
  expectedResources: readonly BetterAuthExpectedOAuthResource[],
) => {
  const initialized = initializeOAuthPolicyProjection(expectedResources);
  const resourceIdentifiers = expectedResources
    .map(({ identifier }) => identifier)
    .toSorted();
  let after: string | null = null;
  let clientCount = 0n;
  let valid = initialized.valid;

  const readNextPage = async (): Promise<
    Result<void, BetterAuthAuditError>
  > => {
    const statement =
      after === null
        ? sql`
            SELECT client_id AS "clientId",
                   type AS "applicationType",
                   scopes,
                   grant_types AS "grantTypes"
              FROM oauth_client
             ORDER BY client_id
             LIMIT ${OAUTH_POLICY_PAGE_SIZE}
          `
        : sql`
            SELECT client_id AS "clientId",
                   type AS "applicationType",
                   scopes,
                   grant_types AS "grantTypes"
              FROM oauth_client
             WHERE client_id > ${after}
             ORDER BY client_id
             LIMIT ${OAUTH_POLICY_PAGE_SIZE}
          `;
    const queried = await queryRows(database, statement);
    if (Result.isError(queried)) {
      return Result.err(queried.error);
    }
    for (const row of queried.value) {
      const clientId = isRecord(row) ? requiredString(row["clientId"]) : null;
      const applicationType = isRecord(row)
        ? readOAuthApplicationType(row)
        : null;
      const scopes = isRecord(row) ? optionalStringArray(row["scopes"]) : null;
      const grantTypes = isRecord(row)
        ? optionalStringArray(row["grantTypes"])
        : null;
      if (clientId === null || scopes === null || grantTypes === null) {
        return Result.err(
          new BetterAuthAuditError({
            code: "database-query-failed",
            message:
              "Better Auth OAuth policy projection returned invalid data",
          }),
        );
      }
      const classifiedApplicationType =
        applicationType === "native" || applicationType === "web"
          ? applicationType
          : "invalid";
      valid &&= classifiedApplicationType !== "invalid";
      const clientCredentialsScopes = grantTypes.includes("client_credentials")
        ? sortedUnique(
            scopes.filter((scope) => !OAUTH_PROTOCOL_SCOPES.has(scope)),
          )
        : [];
      updateOAuthPolicyValue(initialized.hasher, [
        "client",
        clientId,
        classifiedApplicationType,
        ...clientCredentialsScopes,
        "resources",
        ...resourceIdentifiers,
      ]);
      after = clientId;
      clientCount += 1n;
    }
    return queried.value.length < OAUTH_POLICY_PAGE_SIZE
      ? Result.ok(undefined)
      : readNextPage();
  };
  const pagesRead = await readNextPage();
  if (Result.isError(pagesRead)) {
    return Result.err(pagesRead.error);
  }

  return Result.ok({
    clientCount: clientCount.toString(),
    digest: initialized.hasher.digest("hex"),
    resourceCount: initialized.resourceCount.toString(),
    valid,
  } satisfies OAuthPolicyProjection);
};

/**
 * How the actual-policy census reads rows. The cutover phases reviewed every
 * row's shape, so a malformed row there is a query error. A restored copy of
 * the live database reads clients the way the provider does (a client from a
 * client metadata document may omit its application type), and a malformed
 * row fails the policy check instead of aborting the audit.
 */
const OAUTH_POLICY_READINGS = {
  CUTOVER: "cutover",
  RESTORED_COPY: "restored-copy",
} as const;

type OAuthPolicyReading =
  (typeof OAUTH_POLICY_READINGS)[keyof typeof OAUTH_POLICY_READINGS];

/**
 * A stored client's application type. The provider stores none for a client
 * whose metadata document omits it; elsewhere a missing type is malformed.
 */
const readStoredApplicationType = (
  row: Record<string, unknown>,
  reading: OAuthPolicyReading,
) =>
  reading === OAUTH_POLICY_READINGS.RESTORED_COPY &&
  row["applicationType"] === null &&
  typeof row["clientDiscoveryId"] === "string" &&
  row["clientDiscoveryId"] !== ""
    ? readOAuthApplicationType(row)
    : requiredString(row["applicationType"]);

const readActualOAuthPolicy = async (
  database: BetterAuthAuditDatabase,
  reading: OAuthPolicyReading,
) => {
  const malformedRowsFailPolicy =
    reading === OAUTH_POLICY_READINGS.RESTORED_COPY;
  let rowsWellFormed = true;
  const resourceRows = await queryRows(
    database,
    sql`
      SELECT identifier, name, allowed_scopes AS "allowedScopes"
        FROM oauth_resource
       ORDER BY identifier
    `,
  );
  if (Result.isError(resourceRows)) {
    return resourceRows;
  }
  const resources: BetterAuthExpectedOAuthResource[] = [];
  for (const row of resourceRows.value) {
    const identifier = isRecord(row) ? requiredString(row["identifier"]) : null;
    const name = isRecord(row) ? requiredString(row["name"]) : null;
    const allowedScopes = isRecord(row)
      ? requiredStringArray(row["allowedScopes"])
      : null;
    if (identifier === null || name === null || allowedScopes === null) {
      if (malformedRowsFailPolicy) {
        rowsWellFormed = false;
        continue;
      }
      return Result.err(
        new BetterAuthAuditError({
          code: "database-query-failed",
          message: "Better Auth OAuth resource census returned invalid data",
        }),
      );
    }
    resources.push({ allowedScopes, identifier, name });
  }

  const initialized = initializeOAuthPolicyProjection(resources);
  let after: string | null = null;
  let clientCount = 0n;
  let valid = initialized.valid;
  const readNextPage = async (): Promise<
    Result<void, BetterAuthAuditError>
  > => {
    const statement = sql`
      SELECT client.client_id AS "clientId",
             client.application_type AS "applicationType",
             ${
               malformedRowsFailPolicy
                 ? sql`client.client_discovery_id AS "clientDiscoveryId",`
                 : sql``
             }
             client.client_credentials_scopes AS "clientCredentialsScopes",
             ARRAY(
               SELECT link.resource_id
                 FROM oauth_client_resource link
                WHERE link.client_id = client.client_id
                ORDER BY link.resource_id
             ) AS "resourceIdentifiers"
        FROM oauth_client client
       ${after === null ? sql`` : sql`WHERE client.client_id > ${after}`}
       ORDER BY client.client_id
       LIMIT ${OAUTH_POLICY_PAGE_SIZE}
    `;
    const queried = await queryRows(database, statement);
    if (Result.isError(queried)) {
      return Result.err(queried.error);
    }
    for (const row of queried.value) {
      const clientId = isRecord(row) ? requiredString(row["clientId"]) : null;
      const applicationType = isRecord(row)
        ? readStoredApplicationType(row, reading)
        : null;
      const clientCredentialsScopes = isRecord(row)
        ? requiredStringArray(row["clientCredentialsScopes"])
        : null;
      const resourceIdentifiers = isRecord(row)
        ? requiredStringArray(row["resourceIdentifiers"])
        : null;
      if (
        clientId === null ||
        applicationType === null ||
        clientCredentialsScopes === null ||
        resourceIdentifiers === null
      ) {
        if (!malformedRowsFailPolicy) {
          return Result.err(
            new BetterAuthAuditError({
              code: "database-query-failed",
              message:
                "Better Auth OAuth client policy census returned invalid data",
            }),
          );
        }
        rowsWellFormed = false;
        if (clientId === null) {
          // No cursor to continue from; the policy has already failed.
          return Result.ok(undefined);
        }
        after = clientId;
        continue;
      }
      valid &&=
        (applicationType === "native" || applicationType === "web") &&
        sortedUnique(clientCredentialsScopes).length ===
          clientCredentialsScopes.length &&
        sortedUnique(resourceIdentifiers).length === resourceIdentifiers.length;
      updateOAuthPolicyValue(initialized.hasher, [
        "client",
        clientId,
        applicationType,
        ...clientCredentialsScopes.toSorted(),
        "resources",
        ...resourceIdentifiers.toSorted(),
      ]);
      after = clientId;
      clientCount += 1n;
    }
    return queried.value.length < OAUTH_POLICY_PAGE_SIZE
      ? Result.ok(undefined)
      : readNextPage();
  };
  const pagesRead = await readNextPage();
  if (Result.isError(pagesRead)) {
    return Result.err(pagesRead.error);
  }
  return Result.ok({
    clientCount: clientCount.toString(),
    digest: initialized.hasher.digest("hex"),
    resourceCount: initialized.resourceCount.toString(),
    valid: valid && rowsWellFormed,
  } satisfies OAuthPolicyProjection);
};

const tableInventoryStatement = sql`
  SELECT table_name AS "tableName"
    FROM information_schema.tables
   WHERE table_schema = 'public'
     AND table_type = 'BASE TABLE'
`;

const columnInventoryStatement = sql`
  SELECT table_name AS "tableName", column_name AS "columnName"
    FROM information_schema.columns
   WHERE table_schema = 'public'
`;

const PRIMARY_KEY_PAGE_SIZE = 1000;

const noForeignKeyOrphansStatement = (
  policies: readonly AuthTableAuditPolicy[],
) => {
  const orphanStatements = policies.flatMap((policy) =>
    policy.foreignKeys.map(({ column, referencedColumn, referencedModel }) => {
      const referenced = AUTH_TABLE_AUDIT_POLICY[referencedModel];
      return sql`
        EXISTS (
          SELECT 1
            FROM ${sql.identifier(policy.tableName)} child
            LEFT JOIN ${sql.identifier(referenced.tableName)} parent
              ON child.${sql.identifier(column)} = parent.${sql.identifier(referencedColumn)}
           WHERE child.${sql.identifier(column)} IS NOT NULL
             AND parent.${sql.identifier(referencedColumn)} IS NULL
        )
      `;
    }),
  );
  return sql`
    SELECT NOT (${sql.join(orphanStatements, sql` OR `)}) AS "passed"
  `;
};

const foreignKeysValidatedStatement = (
  policies: readonly AuthTableAuditPolicy[],
) => {
  const expectedForeignKeys = policies.flatMap((policy) =>
    policy.foreignKeys.map(({ column, referencedColumn, referencedModel }) => {
      const referenced = AUTH_TABLE_AUDIT_POLICY[referencedModel];
      return sql`(
        ${policy.tableName}::text,
        ${column}::text,
        ${referenced.tableName}::text,
        ${referencedColumn}::text
      )`;
    }),
  );
  return sql`
  WITH expected(child_table, child_column, parent_table, parent_column) AS (
    VALUES ${sql.join(expectedForeignKeys, sql`, `)}
  )
  SELECT NOT EXISTS (
    SELECT 1
      FROM expected
     WHERE NOT EXISTS (
       SELECT 1
         FROM pg_constraint constraint_record
         JOIN pg_class child ON child.oid = constraint_record.conrelid
         JOIN pg_namespace child_namespace
           ON child_namespace.oid = child.relnamespace
         JOIN pg_class parent ON parent.oid = constraint_record.confrelid
         JOIN pg_namespace parent_namespace
           ON parent_namespace.oid = parent.relnamespace
         JOIN pg_attribute child_attribute
           ON child_attribute.attrelid = child.oid
          AND child_attribute.attnum = constraint_record.conkey[1]
         JOIN pg_attribute parent_attribute
           ON parent_attribute.attrelid = parent.oid
          AND parent_attribute.attnum = constraint_record.confkey[1]
        WHERE constraint_record.contype = 'f'
          AND constraint_record.convalidated
          AND cardinality(constraint_record.conkey) = 1
          AND cardinality(constraint_record.confkey) = 1
          AND child_namespace.nspname = 'public'
          AND parent_namespace.nspname = 'public'
          AND child.relname = expected.child_table
          AND child_attribute.attname = expected.child_column
          AND parent.relname = expected.parent_table
          AND parent_attribute.attname = expected.parent_column
     )
  ) AS "passed"
  `;
};

/**
 * The maintained census entry for a policy: its pg-deparsed USING and WITH
 * CHECK text, kept in step with the migrated schema by the role privilege
 * census test. A policy the census does not list has no reviewed predicate.
 */
const censusPolicyPredicates = (tableName: string, policyName: string) => {
  const entry = ROLE_POLICY_CENSUS.find(
    ({ policy, schema, table }) =>
      schema === "public" && table === tableName && policy === policyName,
  );
  return entry === undefined
    ? { listed: false, using: null, withCheck: null }
    : { listed: true, using: entry.using, withCheck: entry.withCheck };
};

const accessBoundariesStatement = (includeFutureTables: boolean) => {
  const policies: readonly AuthAccessPolicy[] = Object.values(
    AUTH_ACCESS_POLICY,
  ).filter(
    ({ tableName }) =>
      includeFutureTables || PRESERVED_AUTH_TABLE_NAMES.includes(tableName),
  );
  const expectedTables = policies.map(
    ({ access, tableName }) => sql`(${tableName}::text, ${access}::text)`,
  );
  const expectedPolicies = policies.flatMap(
    ({ policies: policyRules, tableName }) =>
      policyRules.map(({ command, name, predicate }) => {
        const census = censusPolicyPredicates(tableName, name);
        return sql`(
          ${tableName}::text,
          ${name}::text,
          ${command}::text,
          ${predicate}::text,
          ${census.listed}::boolean,
          ${census.using}::text,
          ${census.withCheck}::text
        )`;
      }),
  );
  return sql`
    WITH expected_tables(table_name, access) AS (
      VALUES ${sql.join(expectedTables, sql`, `)}
    ),
    expected_policies(
      table_name,
      policy_name,
      command,
      predicate,
      census_listed,
      census_using,
      census_with_check
    ) AS (
      VALUES ${sql.join(expectedPolicies, sql`, `)}
    )
    SELECT
      NOT EXISTS (
        SELECT 1
          FROM expected_tables expected
          LEFT JOIN pg_namespace namespace
            ON namespace.nspname = 'public'
          LEFT JOIN pg_class table_record
            ON table_record.relnamespace = namespace.oid
           AND table_record.relname = expected.table_name
         WHERE table_record.oid IS NULL OR NOT table_record.relrowsecurity
      )
      AND NOT EXISTS (
        SELECT 1
          FROM expected_policies expected
         WHERE NOT EXISTS (
           SELECT 1
             FROM pg_policies policy
            WHERE policy.schemaname = 'public'
              AND policy.tablename = expected.table_name
              AND policy.policyname = expected.policy_name
              AND policy.permissive = 'PERMISSIVE'
              AND policy.cmd = expected.command
              AND policy.roles = ARRAY['stella']::name[]
              -- The exact reviewed predicate: a scoped policy widened to
              -- any other non-trivial expression no longer matches.
              AND expected.census_listed
              AND policy.qual IS NOT DISTINCT FROM expected.census_using
              AND policy.with_check IS NOT DISTINCT FROM
                    expected.census_with_check
              AND CASE expected.predicate
                    WHEN 'deny' THEN
                      policy.qual = 'false' AND policy.with_check = 'false'
                    WHEN 'scoped-read' THEN
                      policy.qual IS NOT NULL
                      AND policy.qual <> 'true'
                      AND policy.with_check IS NULL
                    WHEN 'scoped-write' THEN
                      policy.qual IS NOT NULL
                      AND policy.qual <> 'true'
                      AND policy.with_check = policy.qual
                    ELSE false
                  END
         )
      )
      AND NOT EXISTS (
        SELECT 1
          FROM pg_policies policy
          JOIN expected_tables expected
            ON expected.table_name = policy.tablename
         WHERE policy.schemaname = 'public'
           AND (
             policy.roles @> ARRAY['stella']::name[]
             OR policy.roles @> ARRAY['public']::name[]
           )
           AND NOT EXISTS (
             SELECT 1
               FROM expected_policies expected_policy
              WHERE expected_policy.table_name = policy.tablename
                AND expected_policy.policy_name = policy.policyname
           )
      )
      AND NOT EXISTS (
        SELECT 1
          FROM expected_tables expected
         WHERE expected.access = 'denied'
           AND (
             has_table_privilege(
               'stella',
               format('%I.%I', 'public', expected.table_name),
               'SELECT'
             )
             OR has_table_privilege(
               'stella',
               format('%I.%I', 'public', expected.table_name),
               'INSERT'
             )
             OR has_table_privilege(
               'stella',
               format('%I.%I', 'public', expected.table_name),
               'UPDATE'
             )
             OR has_table_privilege(
               'stella',
               format('%I.%I', 'public', expected.table_name),
               'DELETE'
             )
             OR has_table_privilege(
               'stella',
               format('%I.%I', 'public', expected.table_name),
               'TRUNCATE'
             )
             OR has_table_privilege(
               'stella',
               format('%I.%I', 'public', expected.table_name),
               'REFERENCES'
             )
             OR has_table_privilege(
               'stella',
               format('%I.%I', 'public', expected.table_name),
               'TRIGGER'
             )
           )
      ) AS "passed"
  `;
};

const accessPolicyInventoryStatement = sql`
  SELECT jsonb_build_array(
           table_record.relname,
           table_record.relrowsecurity,
           policy.policyname,
           policy.permissive,
           policy.cmd,
           policy.roles::text,
           policy.qual,
           policy.with_check
         )::text AS "fingerprintPart"
    FROM pg_class table_record
    JOIN pg_namespace namespace ON namespace.oid = table_record.relnamespace
    LEFT JOIN pg_policies policy
      ON policy.schemaname = namespace.nspname
     AND policy.tablename = table_record.relname
   WHERE namespace.nspname = 'public'
     AND table_record.relname IN (${sql.join(
       PRESERVED_AUTH_TABLE_NAMES.map((tableName) => sql`${tableName}`),
       sql`, `,
     )})
   ORDER BY table_record.relname, policy.policyname
`;

export const updateAccessPolicyDigest = (
  hasher: Sha256Hasher,
  fingerprintPart: string,
) => {
  hasher.update(fingerprintPart);
  hasher.update("\0");
};

const readAccessPolicyDigest = async (database: BetterAuthAuditDatabase) => {
  const queried = await queryRows(database, accessPolicyInventoryStatement);
  if (Result.isError(queried)) {
    return queried;
  }
  const hasher = createSha256();
  for (const row of queried.value) {
    const fingerprintPart = isRecord(row)
      ? requiredString(row["fingerprintPart"])
      : null;
    if (fingerprintPart === null) {
      return Result.err(
        new BetterAuthAuditError({
          code: "database-query-failed",
          message: "Better Auth access policy inventory returned invalid data",
        }),
      );
    }
    updateAccessPolicyDigest(hasher, fingerprintPart);
  }
  return Result.ok(hasher.digest("hex"));
};

const providersClassifiedStatement = sql`
  SELECT NOT EXISTS (
    SELECT 1
      FROM account
     WHERE provider_id NOT IN (
       ${AUTH_PROVIDER_IDS.CREDENTIAL},
       ${AUTH_PROVIDER_IDS.GOOGLE},
       ${AUTH_PROVIDER_IDS.MICROSOFT}
     )
  ) AS "passed"
`;

const credentialOwnershipStatement = sql`
  SELECT NOT EXISTS (
    SELECT 1
     FROM account
     WHERE provider_id = ${AUTH_PROVIDER_IDS.CREDENTIAL}
       AND account_id IS DISTINCT FROM user_id
  ) AS "passed"
`;

const nonMicrosoftProjectedIdentityUniqueStatement = sql`
  SELECT NOT EXISTS (
    SELECT 1
      FROM account
     WHERE provider_id <> ${AUTH_PROVIDER_IDS.MICROSOFT}
     GROUP BY
       CASE provider_id
         WHEN ${AUTH_PROVIDER_IDS.CREDENTIAL} THEN ${ACCOUNT_ISSUERS.CREDENTIAL}
         WHEN ${AUTH_PROVIDER_IDS.GOOGLE} THEN ${ACCOUNT_ISSUERS.GOOGLE}
         ELSE 'local:invalid'
       END,
       CASE provider_id
         WHEN ${AUTH_PROVIDER_IDS.CREDENTIAL} THEN user_id
         ELSE account_id
       END
    HAVING count(*) > 1
  ) AS "passed"
`;

const accountIdentityCompleteStatement = sql`
  SELECT NOT EXISTS (
    SELECT 1
      FROM account
     WHERE issuer IS NULL
        OR issuer = ''
        OR account_id = ''
  ) AS "passed"
`;

const accountIdentityUniqueStatement = sql`
  SELECT NOT EXISTS (
    SELECT 1
      FROM account
     GROUP BY issuer, account_id
    HAVING count(*) > 1
  ) AS "passed"
`;

const accountIssuersTrustedStatement = sql`
  SELECT NOT EXISTS (
    SELECT 1
      FROM account
     WHERE (provider_id = ${AUTH_PROVIDER_IDS.CREDENTIAL}
            AND issuer IS DISTINCT FROM ${ACCOUNT_ISSUERS.CREDENTIAL})
        OR (provider_id = ${AUTH_PROVIDER_IDS.GOOGLE}
            AND issuer IS DISTINCT FROM ${ACCOUNT_ISSUERS.GOOGLE})
        OR (provider_id = ${AUTH_PROVIDER_IDS.MICROSOFT}
            AND (issuer NOT LIKE ${`${escapeLike(ACCOUNT_ISSUERS.MICROSOFT_PREFIX)}%${escapeLike(ACCOUNT_ISSUERS.MICROSOFT_SUFFIX)}`}
                 OR account_id IS NOT DISTINCT FROM user_id))
  ) AS "passed"
`;

const oauthClientResourceLinksStatement = sql`
  SELECT NOT EXISTS (
    SELECT 1
      FROM oauth_client client
     WHERE NOT EXISTS (
       SELECT 1
         FROM oauth_client_resource link
        WHERE link.client_id = client.client_id
     )
  ) AS "passed"
`;

const oauthClientsClassifiedWhere = (unclassifiedType: SQL) => sql`
  SELECT NOT EXISTS (
    SELECT 1
      FROM oauth_client
     WHERE ${unclassifiedType}
        OR client_credentials_scopes IS NULL
        OR token_endpoint_auth_method IS NULL
  ) AS "passed"
`;

const oauthClientsClassifiedStatement = oauthClientsClassifiedWhere(
  sql`application_type NOT IN ('web', 'native') OR application_type IS NULL`,
);

// The provider stores no application type for a client whose metadata
// document omits it, and only for such a client (one with a discovery id; an
// empty id is none, as in readStoredApplicationType).
const liveOAuthClientsClassifiedStatement = oauthClientsClassifiedWhere(
  sql`application_type NOT IN ('web', 'native')
      OR (application_type IS NULL AND NULLIF(client_discovery_id, '') IS NULL)`,
);

const oauthResourceReferencesStatement = sql`
  SELECT NOT EXISTS (
    SELECT 1
      FROM oauth_client_resource link
      LEFT JOIN oauth_client client ON client.client_id = link.client_id
      LEFT JOIN oauth_resource resource ON resource.identifier = link.resource_id
     WHERE client.client_id IS NULL OR resource.identifier IS NULL
  )
  AND NOT EXISTS (
    SELECT 1
      FROM oauth_access_token token
      CROSS JOIN LATERAL
        unnest(coalesce(token.resources, ARRAY[]::text[])) requested(identifier)
      LEFT JOIN oauth_resource resource
        ON resource.identifier = requested.identifier
      LEFT JOIN oauth_client_resource link
        ON link.client_id = token.client_id
       AND link.resource_id = requested.identifier
     WHERE resource.identifier IS NULL OR link.client_id IS NULL
  )
  AND NOT EXISTS (
    SELECT 1
      FROM oauth_refresh_token token
      CROSS JOIN LATERAL
        unnest(coalesce(token.resources, ARRAY[]::text[])) requested(identifier)
      LEFT JOIN oauth_resource resource
        ON resource.identifier = requested.identifier
      LEFT JOIN oauth_client_resource link
        ON link.client_id = token.client_id
       AND link.resource_id = requested.identifier
     WHERE resource.identifier IS NULL OR link.client_id IS NULL
  )
  AND NOT EXISTS (
    SELECT 1
      FROM oauth_consent consent
      CROSS JOIN LATERAL
        unnest(coalesce(consent.resources, ARRAY[]::text[])) requested(identifier)
      LEFT JOIN oauth_resource resource
        ON resource.identifier = requested.identifier
      LEFT JOIN oauth_client_resource link
        ON link.client_id = consent.client_id
       AND link.resource_id = requested.identifier
     WHERE resource.identifier IS NULL OR link.client_id IS NULL
  ) AS "passed"
`;

/** A valid, total, non-expression unique index on exactly these columns. */
const uniqueIndexExists = (
  tableName: string,
  columns: readonly string[],
) => sql`
  EXISTS (
    SELECT 1
      FROM pg_index index_record
      JOIN pg_class table_record ON table_record.oid = index_record.indrelid
      JOIN pg_namespace namespace ON namespace.oid = table_record.relnamespace
     WHERE namespace.nspname = 'public'
       AND table_record.relname = ${tableName}
       AND index_record.indisunique
       AND index_record.indisvalid
       AND index_record.indpred IS NULL
       AND index_record.indexprs IS NULL
       AND (
         SELECT array_agg(attribute.attname ORDER BY key_position.ordinality)
           FROM unnest(index_record.indkey) WITH ORDINALITY key_position(attnum, ordinality)
           JOIN pg_attribute attribute
             ON attribute.attrelid = table_record.oid
            AND attribute.attnum = key_position.attnum
       ) = ARRAY[${sql.join(
         columns.map((column) => sql`${column}`),
         sql`, `,
       )}]::name[]
  )
`;

const finalAccountConstraintsStatement = sql`
  SELECT
    EXISTS (
      SELECT 1
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'account'
         AND column_name = 'issuer'
         AND is_nullable = 'NO'
    )
    AND ${uniqueIndexExists("account", ["issuer", "account_id"])} AS "passed"
`;

// Every account belongs to a provider the app signs in with today: a
// password, a social provider, or an SSO provider generation. An SSO account
// names its generation and keeps it after the provider row is removed, so the
// row itself is not required; no other account names one.
const accountProvidersCurrentStatement = sql`
  SELECT NOT EXISTS (
    SELECT 1
      FROM account
     WHERE NOT (
       (provider_id IN (${sql.join(
         [AUTH_CREDENTIAL_PROVIDER_ID, ...AUTH_SOCIAL_PROVIDER_IDS].map(
           (providerId) => sql`${providerId}`,
         ),
         sql`, `,
       )})
        AND sso_provider_id IS NULL)
       OR (provider_id ~ ${SSO_PROVIDER_ID_PATTERN}
           AND sso_provider_id IS NOT NULL)
     )
  ) AS "passed"
`;

// Better Auth 1.7.3 retracted `account.issuer`: accounts written since carry
// none, and one external identity is keyed by (provider_id, account_id), the
// pair the library links accounts by.
const accountIdentityConstraintsStatement = sql`
  SELECT ${uniqueIndexExists("account", ["provider_id", "account_id"])} AS "passed"
`;

const postMigrationConstraintsStatement = sql`
  WITH expected_resource_foreign_keys(
    child_column,
    parent_table,
    parent_column
  ) AS (
    VALUES
      ('client_id'::text, 'oauth_client'::text, 'client_id'::text),
      ('resource_id'::text, 'oauth_resource'::text, 'identifier'::text)
  )
  SELECT
    ${uniqueIndexExists(FUTURE_AUTH_TABLES.OAUTH_CLIENT_RESOURCE, [
      "client_id",
      "resource_id",
    ])}
    AND ${uniqueIndexExists(FUTURE_AUTH_TABLES.OAUTH_RESOURCE, ["identifier"])}
    AND NOT EXISTS (
      SELECT 1
        FROM expected_resource_foreign_keys expected
       WHERE NOT EXISTS (
         SELECT 1
           FROM pg_constraint constraint_record
           JOIN pg_class child ON child.oid = constraint_record.conrelid
           JOIN pg_namespace child_namespace
             ON child_namespace.oid = child.relnamespace
           JOIN pg_class parent ON parent.oid = constraint_record.confrelid
           JOIN pg_namespace parent_namespace
             ON parent_namespace.oid = parent.relnamespace
           JOIN pg_attribute child_attribute
             ON child_attribute.attrelid = child.oid
            AND child_attribute.attnum = constraint_record.conkey[1]
           JOIN pg_attribute parent_attribute
             ON parent_attribute.attrelid = parent.oid
            AND parent_attribute.attnum = constraint_record.confkey[1]
          WHERE constraint_record.contype = 'f'
            AND constraint_record.convalidated
            AND cardinality(constraint_record.conkey) = 1
            AND cardinality(constraint_record.confkey) = 1
            AND child_namespace.nspname = 'public'
            AND parent_namespace.nspname = 'public'
            AND child.relname = ${FUTURE_AUTH_TABLES.OAUTH_CLIENT_RESOURCE}
            AND child_attribute.attname = expected.child_column
            AND parent.relname = expected.parent_table
            AND parent_attribute.attname = expected.parent_column
       )
    )
    AND (
      SELECT count(*)
        FROM pg_constraint constraint_record
        JOIN pg_class child ON child.oid = constraint_record.conrelid
        JOIN pg_namespace namespace ON namespace.oid = child.relnamespace
       WHERE namespace.nspname = 'public'
         AND child.relname = ${FUTURE_AUTH_TABLES.OAUTH_CLIENT_RESOURCE}
         AND constraint_record.contype = 'f'
         AND constraint_record.convalidated
    ) = (SELECT count(*) FROM expected_resource_foreign_keys)
    AND EXISTS (
      SELECT 1
        FROM pg_constraint constraint_record
        JOIN pg_class child ON child.oid = constraint_record.conrelid
        JOIN pg_namespace namespace ON namespace.oid = child.relnamespace
       WHERE namespace.nspname = 'public'
         AND child.relname = ${FUTURE_AUTH_TABLES.OAUTH_CLIENT_ASSERTION}
         AND constraint_record.contype = 'p'
         AND constraint_record.convalidated
    )
    AND NOT EXISTS (
      SELECT 1
        FROM pg_constraint constraint_record
        JOIN pg_class child ON child.oid = constraint_record.conrelid
        JOIN pg_namespace namespace ON namespace.oid = child.relnamespace
       WHERE namespace.nspname = 'public'
         AND child.relname IN (
           ${FUTURE_AUTH_TABLES.OAUTH_CLIENT_RESOURCE},
           ${FUTURE_AUTH_TABLES.OAUTH_CLIENT_ASSERTION}
         )
         AND constraint_record.contype IN ('p', 'f', 'u')
         AND NOT constraint_record.convalidated
    ) AS "passed"
`;

const booleanCheck = async (
  database: BetterAuthAuditDatabase,
  name: BetterAuthAuditCheckName,
  statement: SQL,
) => {
  const queried = await queryRows(database, statement);
  if (Result.isError(queried)) {
    return queried;
  }
  const row = queried.value.at(0);
  const passed = isRecord(row) ? requiredBoolean(row["passed"]) : null;
  if (passed === null) {
    return Result.err(
      new BetterAuthAuditError({
        code: "database-query-failed",
        message: "Better Auth audit check returned an invalid result",
      }),
    );
  }
  return Result.ok({ name, status: passed ? "passed" : "failed" } as const);
};

const tableInventory = async (database: BetterAuthAuditDatabase) => {
  const queried = await queryRows(database, tableInventoryStatement);
  if (Result.isError(queried)) {
    return queried;
  }
  const names = new Set<string>();
  for (const row of queried.value) {
    if (!isRecord(row)) {
      return Result.err(
        new BetterAuthAuditError({
          code: "database-query-failed",
          message: "Better Auth table inventory returned an invalid row",
        }),
      );
    }
    const name = requiredString(row["tableName"]);
    if (name === null) {
      return Result.err(
        new BetterAuthAuditError({
          code: "database-query-failed",
          message: "Better Auth table inventory returned an invalid name",
        }),
      );
    }
    names.add(name);
  }
  return Result.ok(names);
};

const columnInventory = async (database: BetterAuthAuditDatabase) => {
  const queried = await queryRows(database, columnInventoryStatement);
  if (Result.isError(queried)) {
    return queried;
  }
  const columns = new Set<string>();
  for (const row of queried.value) {
    if (!isRecord(row)) {
      return Result.err(
        new BetterAuthAuditError({
          code: "database-query-failed",
          message: "Better Auth column inventory returned an invalid row",
        }),
      );
    }
    const tableName = requiredString(row["tableName"]);
    const columnName = requiredString(row["columnName"]);
    if (tableName === null || columnName === null) {
      return Result.err(
        new BetterAuthAuditError({
          code: "database-query-failed",
          message: "Better Auth column inventory returned an invalid name",
        }),
      );
    }
    columns.add(`${tableName}.${columnName}`);
  }
  return Result.ok(columns);
};

type UpdateTableCensusDigestsOptions = {
  primaryKeyHasher: Sha256Hasher;
  rowContentHasher: Sha256Hasher;
  primaryKey: string;
  rowContent: string;
};

export const updateTableCensusDigests = ({
  primaryKeyHasher,
  rowContentHasher,
  primaryKey,
  rowContent,
}: UpdateTableCensusDigestsOptions) => {
  primaryKeyHasher.update(primaryKey);
  primaryKeyHasher.update("\0");
  rowContentHasher.update(primaryKey);
  rowContentHasher.update("\0");
  rowContentHasher.update(rowContent);
  rowContentHasher.update("\0");
};

type ReadTableCensusOptions = {
  preservedColumns: readonly string[];
  tableName: string;
};

const readTableCensus = async (
  database: BetterAuthAuditDatabase,
  { preservedColumns, tableName }: ReadTableCensusOptions,
) => {
  const primaryKeyHasher = createSha256();
  const rowContentHasher = createSha256();
  const preservedValues = preservedColumns.map((column) =>
    tableName === AUTH_TABLE_AUDIT_POLICY.account.tableName &&
    column === "account_id"
      ? sql`CASE
              WHEN provider_id = ${AUTH_PROVIDER_IDS.MICROSOFT}
                THEN ${MICROSOFT_ACCOUNT_ID_CENSUS_SENTINEL}
              ELSE account_id
            END`
      : sql.identifier(column),
  );
  let after: string | null = null;
  let rowCount = 0n;
  const pages = {
    [Symbol.asyncIterator]: () => {
      let complete = false;
      return {
        next: async () => {
          if (complete) {
            return { done: true as const, value: undefined };
          }
          const statement =
            after === null
              ? sql`
                  SELECT id AS "primaryKey",
                         jsonb_build_array(${sql.join(preservedValues, sql`, `)})::text
                           AS "rowContent"
                    FROM ${sql.identifier(tableName)}
                   ORDER BY id
                   LIMIT ${PRIMARY_KEY_PAGE_SIZE}
                `
              : sql`
                  SELECT id AS "primaryKey",
                         jsonb_build_array(${sql.join(preservedValues, sql`, `)})::text
                           AS "rowContent"
                    FROM ${sql.identifier(tableName)}
                   WHERE id > ${after}
                   ORDER BY id
                   LIMIT ${PRIMARY_KEY_PAGE_SIZE}
                `;
          const queried = await queryRows(database, statement);
          complete =
            Result.isError(queried) ||
            queried.value.length < PRIMARY_KEY_PAGE_SIZE;
          return { done: false as const, value: queried };
        },
      };
    },
  };

  for await (const queried of pages) {
    if (Result.isError(queried)) {
      return queried;
    }
    let nextAfter: string | null = after;
    for (const row of queried.value) {
      const primaryKey = isRecord(row)
        ? requiredString(row["primaryKey"])
        : null;
      const rowContent = isRecord(row)
        ? requiredString(row["rowContent"])
        : null;
      // PostgreSQL's primary-key collation owns both ORDER BY and the cursor.
      // JavaScript lexical comparison can disagree for mixed-case text IDs.
      if (
        primaryKey === null ||
        rowContent === null ||
        (nextAfter !== null && primaryKey === nextAfter)
      ) {
        return Result.err(
          new BetterAuthAuditError({
            code: "database-query-failed",
            message: "Better Auth primary-key census returned invalid data",
          }),
        );
      }
      // PostgreSQL text cannot contain NUL, so this delimiter makes the
      // ordered stream unambiguous without retaining identifiers in memory.
      updateTableCensusDigests({
        primaryKeyHasher,
        rowContentHasher,
        primaryKey,
        rowContent,
      });
      nextAfter = primaryKey;
      rowCount += 1n;
    }
    after = nextAfter;
  }

  return Result.ok({
    preservedColumns,
    primaryKeyDigest: primaryKeyHasher.digest("hex"),
    rowContentDigest: rowContentHasher.digest("hex"),
    rowCount: rowCount.toString(),
  });
};

const readAuthCensus = async (
  database: BetterAuthAuditDatabase,
  baseline: BetterAuthAuditBaseline | null,
) => {
  const entries = new Map<string, BetterAuthAuditBaseline["tables"][string]>();
  const readModel = async (
    index: number,
  ): Promise<
    Result<BetterAuthAuditBaseline["tables"], BetterAuthAuditError>
  > => {
    const model = AUTH_BASELINE_MODEL_NAMES.at(index);
    if (model === undefined) {
      return Result.ok(Object.fromEntries(entries));
    }
    if (!isAuthModel(model)) {
      return Result.err(
        new BetterAuthAuditError({
          code: "database-query-failed",
          message: "Better Auth baseline policy contains an unknown model",
        }),
      );
    }
    const policy = AUTH_TABLE_AUDIT_POLICY[model];
    const census = await readTableCensus(database, {
      preservedColumns:
        baseline?.tables[model]?.preservedColumns ?? policy.preservedColumns,
      tableName: policy.tableName,
    });
    if (Result.isError(census)) {
      return census;
    }
    entries.set(model, census.value);
    return await readModel(index + 1);
  };

  return await readModel(0);
};

const check = (
  name: BetterAuthAuditCheckName,
  passed: boolean,
): BetterAuthAuditCheck => ({
  name,
  status: passed ? "passed" : "failed",
});

const report = (
  mode: BetterAuthAuditMode,
  checks: readonly BetterAuthAuditCheck[],
): BetterAuthAuditReport => ({
  checks,
  mode,
  status: checks.every(({ status }) => status === "passed")
    ? "passed"
    : "failed",
});

const createBaseline = (
  tables: BetterAuthAuditBaseline["tables"],
  accessPolicyDigest: string,
  accountIdentityProjection: BetterAuthAuditBaseline["accountIdentityProjection"],
  oauthPolicyProjection: BetterAuthAuditBaseline["oauthPolicyProjection"],
): BetterAuthAuditBaseline => ({
  accountIdentityProjection,
  accessPolicyDigest,
  formatVersion: 4,
  oauthPolicyProjection,
  tables,
});

const emptyBaseline = (): BetterAuthAuditBaseline =>
  createBaseline(
    Object.fromEntries(
      AUTH_BASELINE_MODEL_NAMES.map((model) => [
        model,
        {
          preservedColumns: AUTH_TABLE_AUDIT_POLICY[model].preservedColumns,
          primaryKeyDigest: "",
          rowContentDigest: "",
          rowCount: "0",
        },
      ]),
    ),
    "0".repeat(64),
    { digest: "0".repeat(64), rowCount: "0" },
    {
      clientCount: "0",
      digest: "0".repeat(64),
      resourceCount: "0",
    },
  );

type NamedAuditStatement = readonly [BetterAuthAuditCheckName, SQL];

const evaluateBooleanChecks = async (
  database: BetterAuthAuditDatabase,
  statements: readonly NamedAuditStatement[],
  checks: BetterAuthAuditCheck[],
  index = 0,
): Promise<Result<void, BetterAuthAuditError>> => {
  const statement = statements.at(index);
  if (statement === undefined) {
    return Result.ok(undefined);
  }
  const [name, query] = statement;
  const evaluated = await booleanCheck(database, name, query);
  if (Result.isError(evaluated)) {
    return evaluated;
  }
  checks.push(evaluated.value);
  return await evaluateBooleanChecks(database, statements, checks, index + 1);
};

const requiredTablePoliciesFor = (mode: BetterAuthAuditMode) =>
  mode === BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION
    ? AUTH_TABLE_POLICIES.filter(({ tableName }) =>
        PRESERVED_AUTH_TABLE_NAMES.includes(tableName),
      )
    : AUTH_TABLE_POLICIES;

/**
 * Push the schema checks a mode stands on. False means a later statement
 * would query a missing table or column, so the run reports and stops.
 */
const evaluateSchemaChecks = async (
  database: BetterAuthAuditDatabase,
  mode: BetterAuthAuditMode,
  checks: BetterAuthAuditCheck[],
): Promise<Result<boolean, BetterAuthAuditError>> => {
  const tables = await tableInventory(database);
  if (Result.isError(tables)) {
    return tables;
  }
  const currentSchemaComplete = requiredTablePoliciesFor(mode).every(
    ({ tableName }) => tables.value.has(tableName),
  );
  checks.push(
    check(
      BETTER_AUTH_AUDIT_CHECKS.CURRENT_SCHEMA_COMPLETE,
      currentSchemaComplete,
    ),
  );
  if (
    !currentSchemaComplete ||
    mode === BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION
  ) {
    return Result.ok(currentSchemaComplete);
  }

  const columns = await columnInventory(database);
  if (Result.isError(columns)) {
    return columns;
  }
  const futureTablesComplete = Object.values(FUTURE_AUTH_TABLES).every(
    (tableName) => tables.value.has(tableName),
  );
  const futureColumnsComplete = Object.entries(POST_BACKFILL_COLUMNS).every(
    ([tableName, requiredColumns]) =>
      requiredColumns.every((column) =>
        columns.value.has(`${tableName}.${column}`),
      ),
  );
  const postBackfillSchemaComplete =
    futureTablesComplete && futureColumnsComplete;
  checks.push(
    check(
      BETTER_AUTH_AUDIT_CHECKS.POST_BACKFILL_SCHEMA_COMPLETE,
      postBackfillSchemaComplete,
    ),
  );
  return Result.ok(postBackfillSchemaComplete);
};

const foreignKeyCheckStatements = (
  mode: BetterAuthAuditMode,
): readonly NamedAuditStatement[] => [
  [
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_REACHABLE,
    noForeignKeyOrphansStatement(requiredTablePoliciesFor(mode)),
  ],
  [
    BETTER_AUTH_AUDIT_CHECKS.AUTH_FOREIGN_KEYS_VALIDATED,
    foreignKeysValidatedStatement(requiredTablePoliciesFor(mode)),
  ],
];

const CREDENTIAL_OWNERSHIP_CHECK: NamedAuditStatement = [
  BETTER_AUTH_AUDIT_CHECKS.CREDENTIAL_ACCOUNT_OWNERSHIP,
  credentialOwnershipStatement,
];

const ACCOUNT_ISSUER_CHECK_STATEMENTS: readonly NamedAuditStatement[] = [
  [
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_COMPLETE,
    accountIdentityCompleteStatement,
  ],
  [
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_UNIQUE,
    accountIdentityUniqueStatement,
  ],
  [
    BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_ISSUERS_TRUSTED,
    accountIssuersTrustedStatement,
  ],
];

const oauthResourceCheckStatements = (
  clientsClassifiedStatement: SQL,
): readonly NamedAuditStatement[] => [
  [
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_CLIENT_RESOURCE_LINKS,
    oauthClientResourceLinksStatement,
  ],
  [
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_CLIENTS_CLASSIFIED,
    clientsClassifiedStatement,
  ],
  [
    BETTER_AUTH_AUDIT_CHECKS.OAUTH_RESOURCE_REFERENCES,
    oauthResourceReferencesStatement,
  ],
];

const POST_MIGRATION_CONSTRAINTS_CHECK: NamedAuditStatement = [
  BETTER_AUTH_AUDIT_CHECKS.POST_MIGRATION_CONSTRAINTS,
  postMigrationConstraintsStatement,
];

// The restored copy also reads the SSO generation each account names.
const RESTORED_COPY_COLUMNS = {
  ...POST_MIGRATION_COLUMNS,
  account: [...POST_MIGRATION_COLUMNS.account, "sso_provider_id"],
} as const satisfies Record<string, readonly string[]>;

/** Every column of the final 1.7 schema that a mode reads. */
const finalSchemaCheck = async (
  database: BetterAuthAuditDatabase,
  requiredColumnsByTable: Readonly<Record<string, readonly string[]>>,
): Promise<Result<BetterAuthAuditCheck, BetterAuthAuditError>> => {
  const columns = await columnInventory(database);
  if (Result.isError(columns)) {
    return columns;
  }
  return Result.ok(
    check(
      BETTER_AUTH_AUDIT_CHECKS.FINAL_SCHEMA_COMPLETE,
      Object.entries(requiredColumnsByTable).every(
        ([tableName, requiredColumns]) =>
          requiredColumns.every((column) =>
            columns.value.has(`${tableName}.${column}`),
          ),
      ),
    ),
  );
};

const requireEveryModeCheck = (
  mode: BetterAuthAuditMode,
  checks: readonly BetterAuthAuditCheck[],
): Result<void, BetterAuthAuditError> => {
  const evaluatedByName = new Set(checks.map(({ name }) => name));
  return CHECKS_BY_MODE[mode].every((name) => evaluatedByName.has(name))
    ? Result.ok(undefined)
    : Result.err(
        new BetterAuthAuditError({
          code: "database-query-failed",
          message: "Better Auth audit mode omitted a required check",
        }),
      );
};

/**
 * Audit a restored copy of the current database. Every check stands on the
 * database alone: there is no baseline to compare row sets, identity
 * projections or policy digests against, and no identity map.
 */
export const runBetterAuthRestoredCopyAudit = async (
  database: BetterAuthAuditDatabase,
): Promise<Result<BetterAuthAuditReport, BetterAuthAuditError>> => {
  const mode = BETTER_AUTH_AUDIT_MODES.RESTORED_COPY;
  const checks: BetterAuthAuditCheck[] = [];
  const schemaComplete = await evaluateSchemaChecks(database, mode, checks);
  if (Result.isError(schemaComplete)) {
    return schemaComplete;
  }
  if (!schemaComplete.value) {
    return Result.ok(report(mode, checks));
  }
  // The checks below read final-schema columns (an account's SSO generation,
  // a client's discovery id), so a missing one reports here instead of
  // ending the run on a query error.
  const finalSchema = await finalSchemaCheck(database, RESTORED_COPY_COLUMNS);
  if (Result.isError(finalSchema)) {
    return finalSchema;
  }
  checks.push(finalSchema.value);
  if (finalSchema.value.status === "failed") {
    return Result.ok(report(mode, checks));
  }

  const accessBoundaries = await booleanCheck(
    database,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_ACCESS_BOUNDARIES,
    accessBoundariesStatement(true),
  );
  if (Result.isError(accessBoundaries)) {
    return accessBoundaries;
  }
  checks.push(accessBoundaries.value);

  const statementsEvaluated = await evaluateBooleanChecks(
    database,
    [
      ...foreignKeyCheckStatements(mode),
      [
        BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_PROVIDERS_CURRENT,
        accountProvidersCurrentStatement,
      ],
      CREDENTIAL_OWNERSHIP_CHECK,
      [
        BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_CONSTRAINTS,
        accountIdentityConstraintsStatement,
      ],
      ...oauthResourceCheckStatements(liveOAuthClientsClassifiedStatement),
    ],
    checks,
  );
  if (Result.isError(statementsEvaluated)) {
    return statementsEvaluated;
  }

  const oauthPolicy = await readActualOAuthPolicy(
    database,
    OAUTH_POLICY_READINGS.RESTORED_COPY,
  );
  if (Result.isError(oauthPolicy)) {
    return oauthPolicy;
  }
  checks.push(
    check(BETTER_AUTH_AUDIT_CHECKS.OAUTH_POLICY_VALID, oauthPolicy.value.valid),
  );

  const constraintsEvaluated = await evaluateBooleanChecks(
    database,
    [POST_MIGRATION_CONSTRAINTS_CHECK],
    checks,
  );
  if (Result.isError(constraintsEvaluated)) {
    return constraintsEvaluated;
  }

  const complete = requireEveryModeCheck(mode, checks);
  if (Result.isError(complete)) {
    return complete;
  }
  return Result.ok(report(mode, checks));
};

type RunBetterAuthMigrationAuditOptions = {
  baseline: BetterAuthAuditBaseline | null;
  database: BetterAuthAuditDatabase;
  expectedOAuthResources: readonly BetterAuthExpectedOAuthResource[];
  mode: BetterAuthMigrationPhaseAuditMode;
  trustedIdentityMap: BetterAuthTrustedIdentityMap | null;
};

export const runBetterAuthMigrationAudit = async ({
  baseline,
  database,
  expectedOAuthResources,
  mode,
  trustedIdentityMap,
}: RunBetterAuthMigrationAuditOptions): Promise<
  Result<AuditRunResult, BetterAuthAuditError>
> => {
  const checks: BetterAuthAuditCheck[] = [];
  const schemaComplete = await evaluateSchemaChecks(database, mode, checks);
  if (Result.isError(schemaComplete)) {
    return schemaComplete;
  }
  if (!schemaComplete.value) {
    return Result.ok({
      baseline: emptyBaseline(),
      report: report(mode, checks),
    });
  }

  const accessPolicyDigest = await readAccessPolicyDigest(database);
  if (Result.isError(accessPolicyDigest)) {
    return accessPolicyDigest;
  }
  const accessBoundaries = await booleanCheck(
    database,
    BETTER_AUTH_AUDIT_CHECKS.AUTH_ACCESS_BOUNDARIES,
    accessBoundariesStatement(mode !== BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION),
  );
  if (Result.isError(accessBoundaries)) {
    return accessBoundaries;
  }
  checks.push(
    check(
      BETTER_AUTH_AUDIT_CHECKS.AUTH_ACCESS_BOUNDARIES,
      accessBoundaries.value.status === "passed" &&
        (mode === BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION ||
          (baseline !== null &&
            baseline.accessPolicyDigest === accessPolicyDigest.value)),
    ),
  );

  const commonChecksEvaluated = await evaluateBooleanChecks(
    database,
    [
      ...foreignKeyCheckStatements(mode),
      [
        BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_PROVIDERS_CLASSIFIED,
        providersClassifiedStatement,
      ],
      CREDENTIAL_OWNERSHIP_CHECK,
    ],
    checks,
  );
  if (Result.isError(commonChecksEvaluated)) {
    return commonChecksEvaluated;
  }

  let expectedAccountIdentityProjection: BetterAuthAuditBaseline["accountIdentityProjection"];
  let expectedOAuthPolicyProjection: BetterAuthAuditBaseline["oauthPolicyProjection"];
  if (mode === BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION) {
    if (trustedIdentityMap === null) {
      return Result.err(
        new BetterAuthAuditError({
          code: "invalid-identity-map",
          message:
            "Better Auth trusted identity map is required before migration",
        }),
      );
    }
    const projection = await readProjectedAccountIdentities(
      database,
      trustedIdentityMap,
    );
    if (Result.isError(projection)) {
      return projection;
    }
    const nonMicrosoftUnique = await booleanCheck(
      database,
      BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_PROJECTED_UNIQUE,
      nonMicrosoftProjectedIdentityUniqueStatement,
    );
    if (Result.isError(nonMicrosoftUnique)) {
      return nonMicrosoftUnique;
    }
    checks.push(
      check(
        BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_MAPPING_COMPLETE,
        projection.value.mappingComplete,
      ),
      check(
        BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITY_PROJECTED_UNIQUE,
        projection.value.mappingComplete &&
          projection.value.collisionFree &&
          nonMicrosoftUnique.value.status === "passed",
      ),
    );
    expectedAccountIdentityProjection = {
      digest: projection.value.digest,
      rowCount: projection.value.rowCount,
    };
    const oauthProjection = await readProjectedOAuthPolicy(
      database,
      expectedOAuthResources,
    );
    if (Result.isError(oauthProjection)) {
      return oauthProjection;
    }
    checks.push(
      check(
        BETTER_AUTH_AUDIT_CHECKS.OAUTH_POLICY_PROJECTED_VALID,
        oauthProjection.value.valid,
      ),
    );
    expectedOAuthPolicyProjection = {
      clientCount: oauthProjection.value.clientCount,
      digest: oauthProjection.value.digest,
      resourceCount: oauthProjection.value.resourceCount,
    };
  } else {
    if (baseline === null) {
      return Result.err(
        new BetterAuthAuditError({
          code: "invalid-baseline",
          message: "Better Auth audit baseline is required after migration",
        }),
      );
    }
    const actualProjection = await readActualAccountIdentities(database);
    if (Result.isError(actualProjection)) {
      return actualProjection;
    }
    expectedAccountIdentityProjection = baseline.accountIdentityProjection;
    checks.push(
      check(
        BETTER_AUTH_AUDIT_CHECKS.ACCOUNT_IDENTITIES_MATCH_TRUSTED_PROJECTION,
        actualProjection.value.digest ===
          baseline.accountIdentityProjection.digest &&
          actualProjection.value.rowCount ===
            baseline.accountIdentityProjection.rowCount,
      ),
    );
    const actualOAuthPolicy = await readActualOAuthPolicy(
      database,
      OAUTH_POLICY_READINGS.CUTOVER,
    );
    if (Result.isError(actualOAuthPolicy)) {
      return actualOAuthPolicy;
    }
    expectedOAuthPolicyProjection = baseline.oauthPolicyProjection;
    checks.push(
      check(
        BETTER_AUTH_AUDIT_CHECKS.OAUTH_POLICY_MATCHES_TRUSTED_PROJECTION,
        actualOAuthPolicy.value.valid &&
          actualOAuthPolicy.value.digest ===
            baseline.oauthPolicyProjection.digest &&
          actualOAuthPolicy.value.clientCount ===
            baseline.oauthPolicyProjection.clientCount &&
          actualOAuthPolicy.value.resourceCount ===
            baseline.oauthPolicyProjection.resourceCount,
      ),
    );
  }

  if (mode !== BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION) {
    const postBackfillChecksEvaluated = await evaluateBooleanChecks(
      database,
      [
        ...ACCOUNT_ISSUER_CHECK_STATEMENTS,
        ...oauthResourceCheckStatements(oauthClientsClassifiedStatement),
      ],
      checks,
    );
    if (Result.isError(postBackfillChecksEvaluated)) {
      return postBackfillChecksEvaluated;
    }
  }

  if (mode === BETTER_AUTH_AUDIT_MODES.POST_MIGRATION) {
    const finalSchema = await finalSchemaCheck(
      database,
      POST_MIGRATION_COLUMNS,
    );
    if (Result.isError(finalSchema)) {
      return finalSchema;
    }
    checks.push(finalSchema.value);
    const postMigrationChecksEvaluated = await evaluateBooleanChecks(
      database,
      [
        [
          BETTER_AUTH_AUDIT_CHECKS.FINAL_ACCOUNT_CONSTRAINTS,
          finalAccountConstraintsStatement,
        ],
        POST_MIGRATION_CONSTRAINTS_CHECK,
      ],
      checks,
    );
    if (Result.isError(postMigrationChecksEvaluated)) {
      return postMigrationChecksEvaluated;
    }
  }

  const census = await readAuthCensus(database, baseline);
  if (Result.isError(census)) {
    return census;
  }
  const nextBaseline = createBaseline(
    census.value,
    accessPolicyDigest.value,
    expectedAccountIdentityProjection,
    expectedOAuthPolicyProjection,
  );
  if (mode === BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION) {
    checks.push(check(BETTER_AUTH_AUDIT_CHECKS.AUTH_ROWS_BASELINED, true));
  } else {
    const preserved =
      baseline !== null &&
      AUTH_BASELINE_MODEL_NAMES.every((model) => {
        const expected = baseline.tables[model];
        const actual = census.value[model];
        return (
          expected !== undefined &&
          actual !== undefined &&
          expected.preservedColumns.length === actual.preservedColumns.length &&
          expected.preservedColumns.every(
            (column, index) => actual.preservedColumns.at(index) === column,
          ) &&
          expected.rowCount === actual.rowCount &&
          expected.primaryKeyDigest === actual.primaryKeyDigest &&
          expected.rowContentDigest === actual.rowContentDigest
        );
      });
    checks.push(check(BETTER_AUTH_AUDIT_CHECKS.AUTH_ROWS_PRESERVED, preserved));
  }

  const complete = requireEveryModeCheck(mode, checks);
  if (Result.isError(complete)) {
    return complete;
  }
  return Result.ok({ baseline: nextBaseline, report: report(mode, checks) });
};

const digestSchema = v.pipe(v.string(), v.regex(/^[a-f\d]{64}$/u));
const rowCountSchema = v.pipe(v.string(), v.regex(/^\d+$/u));

const tableCensusSchema = (model: AuthModel) => {
  const allowedColumns = new Set<string>(
    AUTH_TABLE_AUDIT_POLICY[model].preservedColumns,
  );
  return v.strictObject({
    preservedColumns: v.pipe(
      v.array(v.string()),
      v.minLength(1),
      v.check(
        (columns) => new Set(columns).size === columns.length,
        "Preserved columns must be unique",
      ),
      v.check(
        (columns) => columns.includes("id"),
        "Preserved columns must include id",
      ),
      v.check(
        (columns) => columns.every((column) => allowedColumns.has(column)),
        "Preserved columns must be reviewed",
      ),
    ),
    primaryKeyDigest: digestSchema,
    rowContentDigest: digestSchema,
    rowCount: rowCountSchema,
  });
};

const betterAuthAuditBaselineSchema: v.GenericSchema<
  unknown,
  BetterAuthAuditBaseline
> = v.strictObject({
  accountIdentityProjection: v.strictObject({
    digest: digestSchema,
    rowCount: rowCountSchema,
  }),
  accessPolicyDigest: digestSchema,
  formatVersion: v.literal(4),
  oauthPolicyProjection: v.strictObject({
    clientCount: rowCountSchema,
    digest: digestSchema,
    resourceCount: rowCountSchema,
  }),
  tables: v.strictObject(
    Object.fromEntries(
      AUTH_BASELINE_MODEL_NAMES.map((model) => [
        model,
        tableCensusSchema(model),
      ]),
    ),
  ),
});

const GUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MICROSOFT_ISSUER_PATTERN =
  /^https:\/\/login\.microsoftonline\.com\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/v2\.0$/u;
const nonEmptyStringSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(512),
);
export const MAX_MICROSOFT_IDENTITY_MAPPINGS = 100_000;

const betterAuthTrustedIdentityMapSchema: v.GenericSchema<
  unknown,
  BetterAuthTrustedIdentityMap
> = v.strictObject({
  formatVersion: v.literal(1),
  microsoftAccounts: v.pipe(
    v.array(
      v.strictObject({
        accountId: v.pipe(v.string(), v.regex(GUID_PATTERN)),
        accountRowId: nonEmptyStringSchema,
        issuer: v.pipe(v.string(), v.regex(MICROSOFT_ISSUER_PATTERN)),
        legacyAccountId: nonEmptyStringSchema,
      }),
    ),
    v.maxLength(MAX_MICROSOFT_IDENTITY_MAPPINGS),
    v.check(
      (accounts) =>
        new Set(accounts.map(({ accountRowId }) => accountRowId)).size ===
        accounts.length,
      "Microsoft account row IDs must be unique",
    ),
    v.check(
      (accounts) =>
        new Set(
          accounts.map(({ accountId, issuer }) => `${issuer}\0${accountId}`),
        ).size === accounts.length,
      "Microsoft account identities must be unique",
    ),
  ),
});

export const parseBetterAuthAuditBaseline = (
  value: unknown,
): Result<BetterAuthAuditBaseline, BetterAuthAuditError> => {
  const invalidBaseline = () =>
    Result.err(
      new BetterAuthAuditError({
        code: "invalid-baseline",
        message: "Better Auth audit baseline is invalid",
      }),
    );
  const parsed = v.safeParse(betterAuthAuditBaselineSchema, value);
  return parsed.success ? Result.ok(parsed.output) : invalidBaseline();
};

export const parseBetterAuthTrustedIdentityMap = (
  value: unknown,
): Result<BetterAuthTrustedIdentityMap, BetterAuthAuditError> => {
  const parsed = v.safeParse(betterAuthTrustedIdentityMapSchema, value);
  return parsed.success
    ? Result.ok(parsed.output)
    : Result.err(
        new BetterAuthAuditError({
          code: "invalid-identity-map",
          message: "Better Auth trusted identity map is invalid",
        }),
      );
};

export const renderBetterAuthAuditReport = (
  value: BetterAuthAuditReport,
): string => `${JSON.stringify(value)}\n`;

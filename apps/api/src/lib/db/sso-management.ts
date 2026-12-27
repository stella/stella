import { panic, Result, TaggedError } from "better-result";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  ne,
  notExists,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { randomBytes } from "node:crypto";

import {
  DEFAULT_OIDC_SCOPES,
  domainTxtInstruction,
  identifySsoBrand,
  normalizeSsoDomain,
  ORGANIZATION_SSO_CAPPED_LISTS,
  SSO_DOMAIN_TXT_VALUE_PREFIX,
} from "@stll/api-contract/sso";
import type {
  AccountSsoSignInResponse,
  OrganizationSsoCappedList,
  OrganizationSsoDomainSummary,
  OrganizationSsoPolicyRequirement,
  OrganizationSsoProviderSummary,
  OrganizationSsoProvisioningMode,
  OrganizationSsoSettingsResponse,
  PublicSsoProviderOption,
  SsoProtocol,
} from "@stll/api-contract/sso";
import { ORGANIZATION_LOGO_RULES } from "@stll/auth-model";
import { declareFingerprintFields } from "@stll/errors";
import { slugify } from "@stll/text-normalize";

import {
  account,
  member,
  organization,
  organizationSsoDomain,
  organizationSsoPolicy,
  ssoProvider,
} from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import type { OidcDiscovery } from "@/api/lib/auth/sso-discovery";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/db/audit-recording";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import { leadingRows } from "@/api/lib/db/leading-rows";
import { countOrganizationActiveSeats } from "@/api/lib/db/member-admission/member-limits";
import {
  readBounded,
  readCapped,
  readLeading,
} from "@/api/lib/db/read-bounded";
import type { CappedReadResult } from "@/api/lib/db/read-bounded";
import {
  encodeNewSsoOidcConfig,
  encodeNewSsoSamlConfig,
  parseSsoOidcConfig,
  SAML_NAME_ID_FORMAT,
} from "@/api/lib/db/sso-provider-config";
import type { SamlNameIdFormat } from "@/api/lib/db/sso-provider-config";
import {
  listOrganizationPendingSsoMembers,
  toPendingMemberSummary,
} from "@/api/lib/db/sso-provisioning";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";

const MAX_SSO_PROVIDERS_PER_ORG = 50;
/** An organization without a policy row does not require SSO. */
const DEFAULT_ORGANIZATION_SSO_REQUIREMENT: OrganizationSsoPolicyRequirement =
  "optional";
const MAX_SSO_DOMAINS_PER_ORG = 100;
/** SSO identities and SSO-requiring memberships one account sign-in read holds. */
const MAX_ACCOUNT_SSO_ROWS = 200;

/** Entra ID's SAML issuer: its security token service, one per tenant. */
const ENTRA_SAML_ISSUER =
  /^https:\/\/sts\.windows\.net\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/$/iu;
/** Okta's SAML issuer: one per app integration. */
const OKTA_SAML_ISSUER = /^http:\/\/www\.okta\.com\/[A-Za-z0-9]+$/u;
/** Google Workspace's SAML issuer: one per Workspace account. */
const GOOGLE_SAML_ISSUER =
  /^https:\/\/accounts\.google\.com\/o\/saml2\?idpid=[A-Za-z0-9]+$/u;

/** The identity provider product a SAML issuer belongs to. */
type SamlProviderFamily = "entra" | "okta" | "google" | "other";

const samlProviderFamily = (issuer: string): SamlProviderFamily => {
  if (ENTRA_SAML_ISSUER.test(issuer)) {
    return "entra";
  }
  if (OKTA_SAML_ISSUER.test(issuer)) {
    return "okta";
  }
  if (GOOGLE_SAML_ISSUER.test(issuer)) {
    return "google";
  }
  return "other";
};

/**
 * The plugin's SAML attribute mapping for Entra ID: the claim URIs Entra ID
 * sends by default. Other issuers keep the plugin's defaults (`email`,
 * `givenName`, `surname`, `displayName`).
 */
const ENTRA_SAML_MAPPING = {
  email: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  firstName: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
  lastName: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname",
  name: "http://schemas.microsoft.com/identity/claims/displayname",
} as const;

type SamlFamilySettings = {
  /**
   * The Name ID format the AuthnRequest asks for and the SP metadata
   * advertises. The Name ID is the account's key, so it must name the person
   * for good; the email address comes from the email attribute.
   */
  identifierFormat: SamlNameIdFormat;
  /** The attribute mapping; null keeps the plugin's defaults. */
  mapping: typeof ENTRA_SAML_MAPPING | null;
};

/**
 * What a settings-created SAML provider asks each identity provider family
 * for, and how it reads the attributes.
 *
 * - Entra ID honours the requested format over the app's own Name ID setting
 *   and, asked for `persistent`, "issues the NameID claim as a pairwise
 *   identifier", one that "can be revoked, but is never reassigned" (single
 *   sign-on SAML protocol). That holds with the app's default claims, whose
 *   Name ID is the user principal name, so an admin need not change it.
 * - Okta requires the app's Name ID format to match a requested one; its
 *   guide sets `Persistent` with the immutable Okta user ID.
 * - Google Workspace offers the primary email as its only built-in Name ID,
 *   in the email-address format its guide sets.
 * - Any other provider is asked for a persistent identifier, as its guide
 *   says.
 */
const SAML_FAMILY_SETTINGS = {
  entra: {
    identifierFormat: SAML_NAME_ID_FORMAT.persistent,
    mapping: ENTRA_SAML_MAPPING,
  },
  okta: { identifierFormat: SAML_NAME_ID_FORMAT.persistent, mapping: null },
  google: { identifierFormat: SAML_NAME_ID_FORMAT.emailAddress, mapping: null },
  other: { identifierFormat: SAML_NAME_ID_FORMAT.persistent, mapping: null },
} as const satisfies Record<SamlProviderFamily, SamlFamilySettings>;

export class SsoManagementError extends TaggedError("sso_management_error")<{
  message: string;
  reason:
    | "invalid_config"
    | "provider_not_found"
    | "provider_already_exists"
    | "last_provider_while_required"
    | "sso_provider_in_use_while_required"
    | "sso_provider_limit_reached"
    | "sso_domain_limit_reached"
    | "sso_provider_required"
    | "sso_members_not_signed_in"
    | "domain_already_exists"
    | "domain_not_found"
    | "domain_verified_elsewhere";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type SsoManagementDb = Pick<
  PgAsyncDatabase<PgQueryResultHKT>,
  "select" | "insert" | "update" | "delete" | "execute" | "transaction"
>;

type ProviderUrlBuilders = {
  callbackUrlFor: (providerId: string) => string;
  acsUrlFor: (providerId: string) => string;
  spMetadataUrlFor: (providerId: string) => string;
  launchUrlFor: (providerId: string) => string;
};

const splitDomains = (raw: string): string[] =>
  raw
    .split(",")
    .map((entry) => normalizeSsoDomain(entry))
    .filter((entry) => entry.length > 0);

const generateProviderId = (displayName: string): string => {
  const slug = slugify(displayName, {
    charset: "ascii",
    separator: "-",
    maxLength: 32,
    fallback: "idp",
  });
  return `sso_${slug}_${randomBytes(4).toString("hex")}`;
};

const parseOidcSummaryFields = (
  oidcConfigJson: string | null,
): {
  clientId: string | null;
  hasClientSecret: boolean;
  discoveryEndpoint: string | null;
  scopes: string[];
} => {
  const parsed =
    oidcConfigJson === null ? null : parseSsoOidcConfig(oidcConfigJson);
  if (parsed === null || parsed.isErr()) {
    return {
      clientId: null,
      hasClientSecret: false,
      discoveryEndpoint: null,
      scopes: [],
    };
  }
  // A provider stored without its endpoints still shows what it holds.
  const { config } = parsed.value;
  return {
    clientId: config.clientId ?? null,
    hasClientSecret:
      config.clientSecret !== undefined && config.clientSecret.length > 0,
    discoveryEndpoint: config.discoveryEndpoint ?? null,
    scopes:
      config.scopes === undefined
        ? [...DEFAULT_OIDC_SCOPES]
        : config.scopes.filter(
            (entry): entry is string => typeof entry === "string",
          ),
  };
};

const protocolOfProvider = (row: {
  oidcConfig: string | null;
  samlConfig: string | null;
}): SsoProtocol =>
  row.samlConfig !== null && row.oidcConfig === null ? "saml" : "oidc";

const toProviderSummary = (
  row: typeof ssoProvider.$inferSelect,
  urls: ProviderUrlBuilders,
): OrganizationSsoProviderSummary => {
  const protocol = protocolOfProvider(row);
  const oidc = parseOidcSummaryFields(row.oidcConfig);
  return {
    id: row.id,
    providerId: row.providerId,
    displayName: row.displayName,
    protocol,
    issuer: row.issuer,
    domains: splitDomains(row.domain),
    clientId: oidc.clientId,
    hasClientSecret: oidc.hasClientSecret,
    discoveryEndpoint: oidc.discoveryEndpoint,
    scopes: oidc.scopes,
    callbackUrl: urls.callbackUrlFor(row.providerId),
    acsUrl: protocol === "saml" ? urls.acsUrlFor(row.providerId) : null,
    spMetadataUrl:
      protocol === "saml" ? urls.spMetadataUrlFor(row.providerId) : null,
    launchUrl: urls.launchUrlFor(row.providerId),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
};

const toDomainSummary = (
  row: typeof organizationSsoDomain.$inferSelect,
): OrganizationSsoDomainSummary => {
  const { txtHost, txtValue } = domainTxtInstruction(
    row.domain,
    row.verificationToken,
  );
  return {
    id: row.id,
    domain: row.domain,
    status: row.verifiedAt === null ? "pending" : "verified",
    txtHost,
    txtValue,
    verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
    lastCheckedAt: row.lastCheckedAt ? row.lastCheckedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
};

/**
 * How many of the organization's members have no account bound to any of its
 * identity providers yet: each must sign in through SSO once before the
 * organization can require it. With no provider, every member counts.
 */
const countMembersWithoutSsoAccount = async (
  db: Pick<SsoManagementDb, "select">,
  organizationId: SafeId<"organization">,
): Promise<number> => {
  const rows = await db
    .select({ total: count() })
    .from(member)
    .where(
      and(
        eq(member.organizationId, organizationId),
        notExists(
          db
            .select({ bound: sql`1` })
            .from(account)
            .innerJoin(ssoProvider, eq(account.ssoProviderId, ssoProvider.id))
            .where(
              and(
                eq(account.userId, member.userId),
                eq(ssoProvider.organizationId, organizationId),
              ),
            ),
        ),
      ),
    );
  return rows.at(0)?.total ?? 0;
};

type MemberBoundOnlyToProviderOptions = {
  organizationId: SafeId<"organization">;
  ssoProviderId: string;
};

/**
 * Whether some member is bound to this provider and to no other one of the
 * organization. Another provider refuses an account it is not bound to, so
 * such a member cannot sign in through SSO once this one is gone.
 */
const hasMemberBoundOnlyToProvider = async (
  tx: OrganizationSsoTx,
  { organizationId, ssoProviderId }: MemberBoundOnlyToProviderOptions,
): Promise<boolean> => {
  const otherAccount = alias(account, "other_account");
  const rows = await tx
    .select({ id: member.id })
    .from(member)
    .innerJoin(
      account,
      and(
        eq(account.userId, member.userId),
        eq(account.ssoProviderId, ssoProviderId),
      ),
    )
    .where(
      and(
        eq(member.organizationId, organizationId),
        notExists(
          tx
            .select({ bound: sql`1` })
            .from(otherAccount)
            .innerJoin(
              ssoProvider,
              eq(otherAccount.ssoProviderId, ssoProvider.id),
            )
            .where(
              and(
                eq(otherAccount.userId, member.userId),
                eq(ssoProvider.organizationId, organizationId),
                ne(ssoProvider.id, ssoProviderId),
              ),
            ),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

type RequiredSsoAccountOptions = {
  userId: SafeId<"user">;
  accountId: string;
};

/**
 * Whether this account is its member's only one at an organization that
 * requires SSO, so that without it they could not sign in there. The caller
 * holds the account row; the organization is held from here until the
 * transaction ends, so neither its requirement nor its providers change
 * between this answer and what the caller does with it.
 */
export const isOnlyAccountForRequiredSso = async (
  tx: Transaction,
  { userId, accountId }: RequiredSsoAccountOptions,
): Promise<boolean> => {
  const owned = and(eq(account.userId, userId), eq(account.id, accountId));
  const provider = (
    await tx
      .select({ organizationId: ssoProvider.organizationId })
      .from(account)
      .innerJoin(ssoProvider, eq(account.ssoProviderId, ssoProvider.id))
      .where(owned)
      .limit(1)
  ).at(0);
  if (provider === undefined) {
    return false;
  }
  const organizationId = brandPersistedOrganizationId(provider.organizationId);
  await withAggregateLock({
    tx,
    aggregate: "organization",
    id: organizationId,
    mode: "no key update",
  });
  const otherAccount = alias(account, "other_account");
  const otherProvider = alias(ssoProvider, "other_provider");
  const rows = await tx
    .select({ id: account.id })
    .from(account)
    .innerJoin(ssoProvider, eq(account.ssoProviderId, ssoProvider.id))
    .innerJoin(
      member,
      and(
        eq(member.userId, account.userId),
        eq(member.organizationId, ssoProvider.organizationId),
      ),
    )
    .innerJoin(
      organizationSsoPolicy,
      eq(organizationSsoPolicy.organizationId, ssoProvider.organizationId),
    )
    .where(
      and(
        owned,
        eq(ssoProvider.organizationId, organizationId),
        eq(organizationSsoPolicy.requirement, "required"),
        notExists(
          tx
            .select({ bound: sql`1` })
            .from(otherAccount)
            .innerJoin(
              otherProvider,
              eq(otherAccount.ssoProviderId, otherProvider.id),
            )
            .where(
              and(
                eq(otherAccount.userId, userId),
                ne(otherAccount.id, accountId),
                eq(otherProvider.organizationId, organizationId),
              ),
            ),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

/**
 * What the settings page shows. A list above its cap shows its leading rows,
 * so the page still opens and rows can be removed from it; `truncatedLists`
 * names it.
 */
export const readOrganizationSsoSettings = async (
  db: SsoManagementDb,
  organizationId: SafeId<"organization">,
  urls: ProviderUrlBuilders,
): Promise<Omit<OrganizationSsoSettingsResponse, "scimTokens">> => {
  const [
    policyRows,
    providerRead,
    domainRead,
    activeSeatCount,
    pendingRead,
    membersWithoutSsoCount,
  ] = await withAggregateTransaction(
    db,
    async (tx) =>
      await Promise.all([
        tx
          .select({
            requirement: organizationSsoPolicy.requirement,
            provisioningMode: organizationSsoPolicy.provisioningMode,
            seatLimit: organizationSsoPolicy.seatLimit,
          })
          .from(organizationSsoPolicy)
          .where(eq(organizationSsoPolicy.organizationId, organizationId))
          .limit(1),
        readCapped(
          tx
            .select()
            .from(ssoProvider)
            .where(eq(ssoProvider.organizationId, organizationId))
            .orderBy(asc(ssoProvider.createdAt)),
          MAX_SSO_PROVIDERS_PER_ORG,
        ),
        readCapped(
          tx
            .select()
            .from(organizationSsoDomain)
            .where(eq(organizationSsoDomain.organizationId, organizationId))
            .orderBy(asc(organizationSsoDomain.domain)),
          MAX_SSO_DOMAINS_PER_ORG,
        ),
        countOrganizationActiveSeats(tx, organizationId),
        listOrganizationPendingSsoMembers(tx, organizationId),
        countMembersWithoutSsoAccount(tx, organizationId),
      ]),
  );
  const policy = policyRows.at(0);
  const reads = {
    providers: providerRead,
    domains: domainRead,
    pendingMembers: pendingRead,
  } satisfies Record<OrganizationSsoCappedList, CappedReadResult<unknown>>;
  return {
    requirement: policy?.requirement ?? DEFAULT_ORGANIZATION_SSO_REQUIREMENT,
    provisioningMode: policy?.provisioningMode ?? "invite_only",
    seatLimit: policy?.seatLimit ?? null,
    activeSeatCount,
    membersWithoutSsoCount,
    providers: leadingRows(providerRead).map((row) =>
      toProviderSummary(row, urls),
    ),
    domains: leadingRows(domainRead).map(toDomainSummary),
    pendingMembers: leadingRows(pendingRead).map(toPendingMemberSummary),
    truncatedLists: ORGANIZATION_SSO_CAPPED_LISTS.filter(
      (list) => reads[list].type === "partial",
    ),
  };
};

type OrganizationSsoTx = Pick<SsoManagementDb, "select">;

/** Refuses a provider for a domain the organization has not verified. */
const requireVerifiedDomains = async (
  tx: OrganizationSsoTx,
  organizationId: SafeId<"organization">,
  domains: readonly string[],
): Promise<Result<void, SsoManagementError>> => {
  const verifiedRows = await tx
    .select({ domain: organizationSsoDomain.domain })
    .from(organizationSsoDomain)
    .where(
      and(
        eq(organizationSsoDomain.organizationId, organizationId),
        isNotNull(organizationSsoDomain.verifiedAt),
        inArray(organizationSsoDomain.domain, domains),
      ),
    )
    .limit(domains.length);
  const verified = new Set(verifiedRows.map((row) => row.domain));
  const unverified = domains.filter((domain) => !verified.has(domain));
  return unverified.length === 0
    ? Result.ok()
    : Result.err(
        new SsoManagementError({
          message: `Verify domain ownership via DNS TXT before binding: ${unverified.join(", ")}`,
          reason: "invalid_config",
        }),
      );
};

/** Refuses one more provider at the cap; the caller holds the organization's lock. */
const requireRoomForProvider = async (
  tx: OrganizationSsoTx,
  organizationId: SafeId<"organization">,
): Promise<Result<void, SsoManagementError>> => {
  const existing = await readBounded(
    tx
      .select({ id: ssoProvider.id })
      .from(ssoProvider)
      .where(eq(ssoProvider.organizationId, organizationId))
      .orderBy(asc(ssoProvider.id)),
    MAX_SSO_PROVIDERS_PER_ORG - 1,
  );
  return existing.type === "complete"
    ? Result.ok()
    : Result.err(
        new SsoManagementError({
          message: `An organization can configure at most ${MAX_SSO_PROVIDERS_PER_ORG} SSO providers`,
          reason: "sso_provider_limit_reached",
        }),
      );
};

export type CreateOrganizationOidcProviderParams = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  displayName: string;
  /** What the provider's discovery document said; the provider is stored from it alone. */
  discovery: OidcDiscovery;
  clientId: string;
  clientSecret: string;
  domains: readonly string[];
  scopes?: readonly string[];
  urls: ProviderUrlBuilders;
  recordAuditEvent: AuditRecorder;
};

export const createOrganizationOidcProvider = async (
  db: SsoManagementDb,
  params: CreateOrganizationOidcProviderParams,
): Promise<Result<OrganizationSsoProviderSummary, SsoManagementError>> => {
  const { discovery } = params;
  const normalizedDomains = [
    ...new Set(params.domains.map((domain) => normalizeSsoDomain(domain))),
  ].filter((domain) => domain.length > 0);

  if (normalizedDomains.length === 0) {
    return Result.err(
      new SsoManagementError({
        message: "At least one valid domain is required",
        reason: "invalid_config",
      }),
    );
  }

  const scopes =
    params.scopes !== undefined && params.scopes.length > 0
      ? [...new Set(params.scopes)]
      : [...DEFAULT_OIDC_SCOPES];

  const oidcConfig = encodeNewSsoOidcConfig({
    issuer: discovery.issuer,
    pkce: true,
    clientId: params.clientId.trim(),
    clientSecret: params.clientSecret,
    discoveryEndpoint: discovery.discoveryEndpoint,
    authorizationEndpoint: discovery.authorizationEndpoint,
    tokenEndpoint: discovery.tokenEndpoint,
    jwksEndpoint: discovery.jwksUri,
    // No user-info endpoint: without one the plugin reads the profile and the
    // address's verification from the signed ID token. A user-info response
    // is unsigned, and Entra ID's carries neither email_verified nor xms_edov.
    tokenEndpointAuthentication: discovery.tokenEndpointAuthentication,
    // The ID token claims the plugin reads, where discovery found they
    // differ from its defaults (an Entra ID tenant's `xms_edov`).
    ...(discovery.claimMapping === undefined
      ? {}
      : { mapping: discovery.claimMapping }),
    scopes,
    overrideUserInfo: false,
    allowIdpInitiated: false,
  });

  if (oidcConfig.isErr()) {
    return Result.err(
      new SsoManagementError({
        message: oidcConfig.error.message,
        reason: "invalid_config",
      }),
    );
  }

  return await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: params.organizationId,
      mode: "update",
    });

    const verified = await requireVerifiedDomains(
      tx,
      params.organizationId,
      normalizedDomains,
    );
    if (verified.isErr()) {
      return Result.err(verified.error);
    }
    const room = await requireRoomForProvider(tx, params.organizationId);
    if (room.isErr()) {
      return Result.err(room.error);
    }

    const [inserted] = await tx
      .insert(ssoProvider)
      .values({
        id: Bun.randomUUIDv7(),
        providerId: generateProviderId(params.displayName),
        displayName: params.displayName.trim(),
        organizationId: params.organizationId,
        issuer: discovery.issuer,
        domain: normalizedDomains.join(","),
        oidcConfig: oidcConfig.value,
        samlConfig: null,
        userId: params.userId,
      })
      .returning();
    if (inserted === undefined) {
      return panic("Inserting an SSO provider returned no row");
    }

    const summary = toProviderSummary(inserted, params.urls);
    await params.recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: summary.id,
      metadata: {
        setting: "sso_provider",
        providerId: summary.providerId,
        issuer: summary.issuer,
        domains: summary.domains,
      },
    });
    return Result.ok(summary);
  });
};

export type CreateOrganizationSamlProviderParams = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  providerId?: string;
  displayName: string;
  issuer: string;
  entryPoint: string;
  cert: string;
  domains: readonly string[];
  urls: ProviderUrlBuilders;
  recordAuditEvent: AuditRecorder;
};

/** The same refusal for other values and for another organization's ID. */
const providerAlreadyExists = () =>
  new SsoManagementError({
    message: "A sign-in connection with this ID already exists",
    reason: "provider_already_exists",
  });

type SamlConnectionValues = Pick<
  typeof ssoProvider.$inferSelect,
  | "providerId"
  | "displayName"
  | "organizationId"
  | "issuer"
  | "domain"
  | "oidcConfig"
  | "samlConfig"
>;

/**
 * Whether a stored provider is the connection a repeated save asks for. The
 * SAML configuration holds the sign-in address, certificate and entity IDs.
 */
const holdsSameSamlConnection = (
  stored: SamlConnectionValues,
  requested: SamlConnectionValues,
): boolean =>
  stored.providerId === requested.providerId &&
  stored.displayName === requested.displayName &&
  stored.organizationId === requested.organizationId &&
  stored.issuer === requested.issuer &&
  stored.domain === requested.domain &&
  stored.oidcConfig === requested.oidcConfig &&
  stored.samlConfig === requested.samlConfig;

/**
 * Stores a SAML connection. A repeat with the same values answers with the
 * stored connection and records no second audit event.
 */
export const createOrganizationSamlProvider = async (
  db: SsoManagementDb,
  params: CreateOrganizationSamlProviderParams,
): Promise<Result<OrganizationSsoProviderSummary, SsoManagementError>> => {
  const normalizedIssuer = params.issuer.trim();
  const normalizedEntryPoint = params.entryPoint.trim();
  const normalizedCert = params.cert.trim();
  const normalizedDomains = [
    ...new Set(params.domains.map((domain) => normalizeSsoDomain(domain))),
  ].filter((domain) => domain.length > 0);

  if (normalizedDomains.length === 0) {
    return Result.err(
      new SsoManagementError({
        message: "At least one valid domain is required",
        reason: "invalid_config",
      }),
    );
  }

  const providerId =
    params.providerId?.trim() || generateProviderId(params.displayName);
  const acsUrl = params.urls.acsUrlFor(providerId);
  const family: SamlFamilySettings =
    SAML_FAMILY_SETTINGS[samlProviderFamily(normalizedIssuer)];
  const samlConfig = encodeNewSsoSamlConfig({
    issuer: normalizedIssuer,
    entryPoint: normalizedEntryPoint,
    cert: normalizedCert,
    callbackUrl: acsUrl,
    wantAssertionsSigned: true,
    overrideUserInfo: false,
    allowIdpInitiated: false,
    identifierFormat: family.identifierFormat,
    ...(family.mapping === null ? {} : { mapping: family.mapping }),
    idpMetadata: {
      entityID: normalizedIssuer,
      singleSignOnService: [
        {
          Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect",
          Location: normalizedEntryPoint,
        },
      ],
      cert: normalizedCert,
    },
    spMetadata: {
      entityID: params.urls.spMetadataUrlFor(providerId),
    },
  });

  if (samlConfig.isErr()) {
    return Result.err(
      new SsoManagementError({
        message: samlConfig.error.message,
        reason: "invalid_config",
      }),
    );
  }

  return await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: params.organizationId,
      mode: "update",
    });

    const verified = await requireVerifiedDomains(
      tx,
      params.organizationId,
      normalizedDomains,
    );
    if (verified.isErr()) {
      return Result.err(verified.error);
    }

    const requested = {
      providerId,
      displayName: params.displayName.trim(),
      organizationId: params.organizationId,
      issuer: normalizedIssuer,
      domain: normalizedDomains.join(","),
      oidcConfig: null,
      samlConfig: samlConfig.value,
    };
    const [stored] = await tx
      .select()
      .from(ssoProvider)
      .where(eq(ssoProvider.providerId, providerId))
      .limit(1);
    if (stored !== undefined) {
      return holdsSameSamlConnection(stored, requested)
        ? Result.ok(toProviderSummary(stored, params.urls))
        : Result.err(providerAlreadyExists());
    }

    const room = await requireRoomForProvider(tx, params.organizationId);
    if (room.isErr()) {
      return Result.err(room.error);
    }

    const [inserted] = await tx
      .insert(ssoProvider)
      .values({
        ...requested,
        id: Bun.randomUUIDv7(),
        userId: params.userId,
      })
      .onConflictDoNothing({ target: ssoProvider.providerId })
      .returning();

    // The organization's lock serialises its own saves, so only another
    // organization can have taken the ID since the read above.
    if (inserted === undefined) {
      return Result.err(providerAlreadyExists());
    }

    await params.recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: inserted.id,
      metadata: {
        setting: "sso_provider",
        providerId: inserted.providerId,
        protocol: "saml",
        issuer: inserted.issuer,
        domains: normalizedDomains,
      },
    });

    return Result.ok(toProviderSummary(inserted, params.urls));
  });
};

export const deleteOrganizationSsoProvider = async (
  db: SsoManagementDb,
  params: {
    organizationId: SafeId<"organization">;
    providerId: string;
    recordAuditEvent: AuditRecorder;
  },
): Promise<Result<{ id: string; providerId: string }, SsoManagementError>> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: params.organizationId,
      mode: "update",
    });

    const existing = await tx
      .select({ id: ssoProvider.id, providerId: ssoProvider.providerId })
      .from(ssoProvider)
      .where(eq(ssoProvider.organizationId, params.organizationId));

    const target = existing.find(
      (row) =>
        row.providerId === params.providerId || row.id === params.providerId,
    );
    if (target === undefined) {
      return Result.err(
        new SsoManagementError({
          message: "SSO provider not found",
          reason: "provider_not_found",
        }),
      );
    }

    const policy = await tx
      .select({ requirement: organizationSsoPolicy.requirement })
      .from(organizationSsoPolicy)
      .where(eq(organizationSsoPolicy.organizationId, params.organizationId))
      .limit(1);
    if (policy.at(0)?.requirement === "required") {
      if (existing.length === 1) {
        return Result.err(
          new SsoManagementError({
            message:
              "Disable required SSO before removing the organization's last identity provider",
            reason: "last_provider_while_required",
          }),
        );
      }
      if (
        await hasMemberBoundOnlyToProvider(tx, {
          organizationId: params.organizationId,
          ssoProviderId: target.id,
        })
      ) {
        return Result.err(
          new SsoManagementError({
            message:
              "Disable required SSO before removing an identity provider that is some member's only way to sign in",
            reason: "sso_provider_in_use_while_required",
          }),
        );
      }
    }

    await tx
      .delete(ssoProvider)
      .where(
        and(
          eq(ssoProvider.organizationId, params.organizationId),
          eq(ssoProvider.id, target.id),
        ),
      );
    await params.recordAuditEvent(tx, {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: target.id,
      metadata: { setting: "sso_provider", providerId: target.providerId },
    });

    return Result.ok(target);
  });

export const updateOrganizationSsoRequirement = async (
  db: SsoManagementDb,
  params: {
    organizationId: SafeId<"organization">;
    requirement?: OrganizationSsoPolicyRequirement;
    provisioningMode?: OrganizationSsoProvisioningMode;
    seatLimit?: number | null;
    recordAuditEvent: AuditRecorder;
  },
): Promise<
  Result<
    {
      requirement: OrganizationSsoPolicyRequirement;
      provisioningMode: OrganizationSsoProvisioningMode;
      seatLimit: number | null;
    },
    SsoManagementError
  >
> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: params.organizationId,
      mode: "update",
    });

    const existing = await tx
      .select({
        organizationId: organizationSsoPolicy.organizationId,
        requirement: organizationSsoPolicy.requirement,
        provisioningMode: organizationSsoPolicy.provisioningMode,
        seatLimit: organizationSsoPolicy.seatLimit,
      })
      .from(organizationSsoPolicy)
      .where(eq(organizationSsoPolicy.organizationId, params.organizationId))
      .limit(1);
    const current = existing.at(0);

    // The preconditions guard the switch to required SSO. A policy that
    // already requires it keeps its new-member mode and seat limit editable.
    if (
      params.requirement === "required" &&
      current?.requirement !== "required"
    ) {
      const providers = await tx
        .select({ id: ssoProvider.id })
        .from(ssoProvider)
        .where(eq(ssoProvider.organizationId, params.organizationId));
      if (providers.length === 0) {
        return Result.err(
          new SsoManagementError({
            message:
              "Configure at least one SSO identity provider before requiring SSO",
            reason: "sso_provider_required",
          }),
        );
      }
      const withoutSso = await countMembersWithoutSsoAccount(
        tx,
        params.organizationId,
      );
      if (withoutSso > 0) {
        return Result.err(
          new SsoManagementError({
            message:
              "All existing organization members must have a bound SSO account before requiring SSO",
            reason: "sso_members_not_signed_in",
          }),
        );
      }
    }

    // `current` was read under the organization lock: a field the caller
    // omits keeps the value the last committed update left.
    const nextRequirement =
      params.requirement ??
      current?.requirement ??
      DEFAULT_ORGANIZATION_SSO_REQUIREMENT;
    const nextProvisioningMode =
      params.provisioningMode ?? current?.provisioningMode ?? "invite_only";
    const nextSeatLimit =
      params.seatLimit !== undefined
        ? params.seatLimit
        : (current?.seatLimit ?? null);

    const now = new Date();
    if (current === undefined) {
      await tx.insert(organizationSsoPolicy).values({
        organizationId: params.organizationId,
        requirement: nextRequirement,
        provisioningMode: nextProvisioningMode,
        seatLimit: nextSeatLimit,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      const write = replayWrite(
        organizationSsoPolicy,
        {
          requirement: nextRequirement,
          provisioningMode: nextProvisioningMode,
          seatLimit: nextSeatLimit,
        },
        { modifiedAt: { column: organizationSsoPolicy.updatedAt, value: now } },
      );
      await tx
        .update(organizationSsoPolicy)
        .set(write.set)
        .where(
          and(
            eq(organizationSsoPolicy.organizationId, params.organizationId),
            write.setWhere,
          ),
        );
    }

    const next = {
      requirement: nextRequirement,
      provisioningMode: nextProvisioningMode,
      seatLimit: nextSeatLimit,
    };
    await params.recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: params.organizationId,
      metadata: { setting: "sso_policy", ...next },
    });
    return Result.ok(next);
  });

export const createOrganizationSsoDomain = async (
  db: SsoManagementDb,
  params: {
    organizationId: SafeId<"organization">;
    domain: string;
    createdBy: SafeId<"user">;
    recordAuditEvent: AuditRecorder;
  },
): Promise<Result<OrganizationSsoDomainSummary, SsoManagementError>> => {
  const domain = normalizeSsoDomain(params.domain);
  const verificationToken = `${SSO_DOMAIN_TXT_VALUE_PREFIX}${randomBytes(24).toString("base64url")}`;

  return await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: params.organizationId,
      mode: "update",
    });

    const listed = await tx
      .select({ id: organizationSsoDomain.id })
      .from(organizationSsoDomain)
      .where(
        and(
          eq(organizationSsoDomain.organizationId, params.organizationId),
          eq(organizationSsoDomain.domain, domain),
        ),
      )
      .limit(1);
    if (listed.length > 0) {
      return Result.err(
        new SsoManagementError({
          message: "This domain is already listed for the organization",
          reason: "domain_already_exists",
        }),
      );
    }

    const existing = await readBounded(
      tx
        .select({ id: organizationSsoDomain.id })
        .from(organizationSsoDomain)
        .where(eq(organizationSsoDomain.organizationId, params.organizationId))
        .orderBy(asc(organizationSsoDomain.id)),
      MAX_SSO_DOMAINS_PER_ORG - 1,
    );
    if (existing.type === "overflow") {
      return Result.err(
        new SsoManagementError({
          message: `An organization can list at most ${MAX_SSO_DOMAINS_PER_ORG} SSO domains`,
          reason: "sso_domain_limit_reached",
        }),
      );
    }

    // The organization's lock serialises its own additions, so the domain is
    // still unlisted here.
    const [inserted] = await tx
      .insert(organizationSsoDomain)
      .values({
        id: Bun.randomUUIDv7(),
        organizationId: params.organizationId,
        domain,
        verificationToken,
        verifiedAt: null,
        lastCheckedAt: null,
        createdBy: params.createdBy,
      })
      .returning();
    if (inserted === undefined) {
      return panic("Inserting an SSO domain returned no row");
    }

    await params.recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: inserted.id,
      metadata: { setting: "sso_domain", domain: inserted.domain },
    });
    return Result.ok(toDomainSummary(inserted));
  });
};

export const readOrganizationSsoDomain = async (
  db: SsoManagementDb,
  params: {
    organizationId: SafeId<"organization">;
    domainId: string;
  },
): Promise<typeof organizationSsoDomain.$inferSelect | null> => {
  const rows = await db
    .select()
    .from(organizationSsoDomain)
    .where(
      and(
        eq(organizationSsoDomain.organizationId, params.organizationId),
        eq(organizationSsoDomain.id, params.domainId),
      ),
    )
    .limit(1);
  return rows.at(0) ?? null;
};

/** Whether the organization holds a DNS-verified claim on `domain`. */
export const isOrganizationVerifiedDomain = async (
  db: Pick<SsoManagementDb, "select">,
  params: {
    organizationId: SafeId<"organization">;
    domain: string;
  },
): Promise<boolean> => {
  const rows = await db
    .select({ id: organizationSsoDomain.id })
    .from(organizationSsoDomain)
    .where(
      and(
        eq(organizationSsoDomain.organizationId, params.organizationId),
        eq(organizationSsoDomain.domain, normalizeSsoDomain(params.domain)),
        isNotNull(organizationSsoDomain.verifiedAt),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

export const recordOrganizationSsoDomainCheck = async (
  db: SsoManagementDb,
  params: {
    organizationId: SafeId<"organization">;
    domainId: string;
    verified: boolean;
    checkedAt: Date;
    recordAuditEvent: AuditRecorder;
  },
): Promise<Result<OrganizationSsoDomainSummary, SsoManagementError>> => {
  const updated = await Result.tryPromise({
    try: async () => {
      const write = replayWrite(
        organizationSsoDomain,
        {
          lastCheckedAt: params.checkedAt,
          ...(params.verified ? { verifiedAt: params.checkedAt } : {}),
        },
        {
          modifiedAt: {
            column: organizationSsoDomain.updatedAt,
            value: params.checkedAt,
          },
        },
      );
      return await withAggregateTransaction(db, async (tx) => {
        // Before the domain's row, as every other settings change takes them:
        // the audit entry refers to the organization.
        await withAggregateLock({
          tx,
          aggregate: "organization",
          id: params.organizationId,
          mode: "update",
        });
        const [checked] = await tx
          .update(organizationSsoDomain)
          .set(write.set)
          .where(
            and(
              eq(organizationSsoDomain.organizationId, params.organizationId),
              eq(organizationSsoDomain.id, params.domainId),
              write.setWhere,
            ),
          )
          .returning();
        if (checked !== undefined && params.verified) {
          await params.recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: checked.id,
            metadata: {
              setting: "sso_domain",
              domain: checked.domain,
              status: "verified",
            },
          });
        }
        return checked;
      });
    },
    catch: (error: unknown) => error,
  });

  if (updated.isErr()) {
    if (isPgError(updated.error, PG_ERROR.UNIQUE_VIOLATION)) {
      return Result.err(
        new SsoManagementError({
          message: "This domain is already verified by another organization",
          reason: "domain_verified_elsewhere",
        }),
      );
    }
    return panic("Failed to verify SSO domain", { cause: updated.error });
  }

  const row = updated.value;
  if (row === undefined) {
    return Result.err(
      new SsoManagementError({
        message: "Domain not found",
        reason: "domain_not_found",
      }),
    );
  }

  return Result.ok(toDomainSummary(row));
};

export const deleteOrganizationSsoDomain = async (
  db: SsoManagementDb,
  params: {
    organizationId: SafeId<"organization">;
    domainId: string;
    recordAuditEvent: AuditRecorder;
  },
): Promise<Result<{ id: string; domain: string }, SsoManagementError>> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: params.organizationId,
      mode: "update",
    });

    const deleted = await tx
      .delete(organizationSsoDomain)
      .where(
        and(
          eq(organizationSsoDomain.organizationId, params.organizationId),
          eq(organizationSsoDomain.id, params.domainId),
        ),
      )
      .returning({
        id: organizationSsoDomain.id,
        domain: organizationSsoDomain.domain,
      });

    const row = deleted.at(0);
    if (row === undefined) {
      return Result.err(
        new SsoManagementError({
          message: "Domain not found",
          reason: "domain_not_found",
        }),
      );
    }

    await params.recordAuditEvent(tx, {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: row.id,
      metadata: { setting: "sso_domain", domain: row.domain },
    });
    return Result.ok(row);
  });

type PublicOrganizationIdentity = Pick<
  PublicSsoProviderOption,
  "organizationName" | "organizationLogo"
>;

const NO_PUBLIC_ORGANIZATION_IDENTITY = {
  organizationName: null,
  organizationLogo: null,
} as const satisfies PublicOrganizationIdentity;

/**
 * An uploaded logo as the sign-in screen may show it: only a raster data URL
 * the upload rules admit, so a value stored before those rules (or an SVG)
 * never reaches an unauthenticated page.
 */
const publicOrganizationLogo = (logo: string | null): string | null =>
  logo !== null &&
  logo.length <= ORGANIZATION_LOGO_RULES.maxLength &&
  ORGANIZATION_LOGO_RULES.pattern.test(logo)
    ? logo
    : null;

/**
 * The name and logo a sign-in screen shows for an organization. Callers read
 * it only for an organization with a verified domain (or for its own
 * member), the same bar email-domain discovery already sets.
 */
const readPublicOrganizationIdentity = async (
  db: Pick<SsoManagementDb, "select">,
  organizationId: SafeId<"organization">,
): Promise<PublicOrganizationIdentity> => {
  const rows = await db
    .select({ name: organization.name, logo: organization.logo })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  // The provider and domain rows reference the organization by foreign key.
  const row =
    rows.at(0) ?? panic("SSO organization row missing for its provider");
  return {
    organizationName: row.name,
    organizationLogo: publicOrganizationLogo(row.logo),
  };
};

const toPublicSsoProviderOption = (
  provider: typeof ssoProvider.$inferSelect,
  identity: PublicOrganizationIdentity,
): PublicSsoProviderOption => ({
  providerId: provider.providerId,
  displayName: provider.displayName,
  protocol: protocolOfProvider(provider),
  brand: identifySsoBrand(provider.issuer),
  organizationName: identity.organizationName,
  organizationLogo: identity.organizationLogo,
});

export const discoverVerifiedSsoProvidersByDomain = async (
  db: SsoManagementDb,
  rawDomain: string,
): Promise<PublicSsoProviderOption[]> => {
  const domain = normalizeSsoDomain(rawDomain);
  if (domain.length === 0) {
    return [];
  }

  const verifiedRows = await db
    .select({ organizationId: organizationSsoDomain.organizationId })
    .from(organizationSsoDomain)
    .where(
      and(
        eq(organizationSsoDomain.domain, domain),
        isNotNull(organizationSsoDomain.verifiedAt),
      ),
    )
    .limit(1);

  const verifiedOrgId = verifiedRows.at(0)?.organizationId;
  if (verifiedOrgId === undefined) {
    return [];
  }

  // The query picks the domain's providers, so the cap never hides one behind
  // the organization's others. Both creates store normalized domains joined
  // by a bare comma.
  const matching = await readLeading(
    db
      .select()
      .from(ssoProvider)
      .where(
        and(
          eq(ssoProvider.organizationId, verifiedOrgId),
          sql`${domain} = any(string_to_array(${ssoProvider.domain}, ','))`,
        ),
      )
      .orderBy(asc(ssoProvider.createdAt)),
    MAX_SSO_PROVIDERS_PER_ORG,
  );
  if (matching.length === 0) {
    return [];
  }
  const identity = await readPublicOrganizationIdentity(
    db,
    brandPersistedOrganizationId(verifiedOrgId),
  );
  return matching.map((provider) =>
    toPublicSsoProviderOption(provider, identity),
  );
};

export const discoverSsoProviderById = async (
  db: SsoManagementDb,
  providerId: string,
): Promise<PublicSsoProviderOption[]> => {
  const providers = await db
    .select()
    .from(ssoProvider)
    .where(eq(ssoProvider.providerId, providerId))
    .limit(1);
  const provider = providers.at(0);
  if (provider === undefined) {
    return [];
  }

  const verifiedDomains = await db
    .select({ id: organizationSsoDomain.id })
    .from(organizationSsoDomain)
    .where(
      and(
        eq(organizationSsoDomain.organizationId, provider.organizationId),
        isNotNull(organizationSsoDomain.verifiedAt),
      ),
    )
    .limit(1);
  const identity =
    verifiedDomains.length === 0
      ? NO_PUBLIC_ORGANIZATION_IDENTITY
      : await readPublicOrganizationIdentity(
          db,
          brandPersistedOrganizationId(provider.organizationId),
        );
  return [toPublicSsoProviderOption(provider, identity)];
};

export const listOrganizationSsoProvidersForMember = async (
  db: SsoManagementDb,
  params: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
  },
): Promise<PublicSsoProviderOption[]> =>
  await withAggregateTransaction(db, async (tx) => {
    const membership = await tx
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, params.organizationId),
          eq(member.userId, params.userId),
        ),
      )
      .limit(1);

    if (membership.length === 0) {
      return [];
    }

    // The ones that take this member in come first, so the cap never hides
    // them.
    const memberIsBound = exists(
      tx
        .select({ bound: sql`1` })
        .from(account)
        .where(
          and(
            eq(account.userId, params.userId),
            eq(account.ssoProviderId, ssoProvider.id),
          ),
        ),
    );
    const providers = await readLeading(
      tx
        .select()
        .from(ssoProvider)
        .where(eq(ssoProvider.organizationId, params.organizationId))
        .orderBy(desc(memberIsBound), asc(ssoProvider.createdAt)),
      MAX_SSO_PROVIDERS_PER_ORG,
    );

    const identity = await readPublicOrganizationIdentity(
      tx,
      params.organizationId,
    );
    return providers.map((provider) =>
      toPublicSsoProviderOption(provider, identity),
    );
  });

/**
 * How SSO shapes one account's sign-in: each SSO identity with its provider
 * and the organization that manages it, and the organizations the account
 * belongs to that admit only a session their own provider created.
 */
export const readAccountSsoSignIn = async (
  db: SsoManagementDb,
  params: { userId: SafeId<"user"> },
): Promise<AccountSsoSignInResponse> => {
  const [identityRead, requiredRead] = await withAggregateTransaction(
    db,
    async (tx) =>
      await Promise.all([
        readBounded(
          tx
            .select({
              accountId: account.id,
              providerId: ssoProvider.providerId,
              displayName: ssoProvider.displayName,
              issuer: ssoProvider.issuer,
              organizationName: organization.name,
            })
            .from(account)
            .innerJoin(ssoProvider, eq(ssoProvider.id, account.ssoProviderId))
            .innerJoin(
              organization,
              eq(organization.id, ssoProvider.organizationId),
            )
            .where(eq(account.userId, params.userId))
            .orderBy(asc(account.createdAt)),
          MAX_ACCOUNT_SSO_ROWS,
        ),
        readBounded(
          tx
            .select({ id: organization.id, name: organization.name })
            .from(member)
            .innerJoin(
              organizationSsoPolicy,
              and(
                eq(organizationSsoPolicy.organizationId, member.organizationId),
                eq(organizationSsoPolicy.requirement, "required"),
              ),
            )
            .innerJoin(organization, eq(organization.id, member.organizationId))
            .where(eq(member.userId, params.userId))
            .orderBy(asc(organization.name)),
          MAX_ACCOUNT_SSO_ROWS,
        ),
      ]),
  );
  const identities =
    identityRead.type === "complete"
      ? identityRead.rows
      : panic("Account SSO identity list exceeded bounded cap");
  const requiredOrganizations =
    requiredRead.type === "complete"
      ? requiredRead.rows
      : panic("Account SSO requirement list exceeded bounded cap");
  return {
    identities: identities.map(({ issuer, ...identity }) => ({
      ...identity,
      brand: identifySsoBrand(issuer),
    })),
    requiredOrganizations,
  };
};

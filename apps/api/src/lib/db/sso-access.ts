import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import {
  account,
  invitation,
  member,
  oauthConsent,
  organization,
  organizationSsoPolicy,
  session,
  ssoProvider,
} from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import type { MemberAuthentication } from "@/api/lib/auth/member-authorization";
import type { SafeId } from "@/api/lib/branded-types";
import { liveSessionPredicate } from "@/api/lib/db/session-liveness";
import { typedPgArray } from "@/api/lib/search/sql";

/**
 * The one SSO decision. Every surface that admits a member of an
 * organization (member routes, the organization plugin's endpoints, OAuth
 * grant issuance and event streams) builds its check from the predicates
 * here, so none of them can admit a session another refuses.
 *
 * An organization with a `required` policy admits only a session one of its
 * providers created. Provider rows never change issuer or organization (a
 * trigger refuses it), so the session's provider row id names one provider
 * generation: deleting or replacing a provider ends what its sessions reach.
 */

export const SSO_ACCESS_STATUS = {
  outsideScope: "outside_scope",
  /** The organization does not require SSO. */
  notRequired: "not_required",
  /** One of the organization's providers created this browser session. */
  satisfied: "satisfied",
  /** The organization requires SSO and none of its providers created the session. */
  signInRequired: "sign_in_required",
  /** A credential the requirement is not evaluated for yet. */
  notEvaluated: "not_evaluated",
} as const;

/** Whether the organization's SSO requirement admits this caller. */
export type SsoAccess = {
  status: (typeof SSO_ACCESS_STATUS)[keyof typeof SSO_ACCESS_STATUS];
};

/** Whether the organization requires SSO; reads the policy row by key. */
const organizationRequiresSso = (
  organizationId: SQLWrapper | SafeId<"organization">,
): SQL =>
  sql`exists (
    select 1 from ${organizationSsoPolicy}
    where ${organizationSsoPolicy.organizationId} = ${organizationId}
      and ${organizationSsoPolicy.requirement} = 'required'
  )`;

/**
 * Whether a recorded provider row (a session's or an account's) belongs to
 * the organization.
 */
export const providerOfOrganization = (
  sessionProviderId: SQLWrapper,
  organizationId: SQLWrapper | SafeId<"organization">,
): SQL =>
  sql`exists (
    select 1 from ${ssoProvider}
    where ${ssoProvider.id} = ${sessionProviderId}
      and ${ssoProvider.organizationId} = ${organizationId}
  )`;

/** Resolve the origin in the session read. A missing binding leaves the source id intact. */
export const sessionScopeColumns = {
  ssoProviderId: session.ssoProviderId,
  originConsentId: session.originConsentId,
  scopeOrganizationId: sql<string | null>`case
    when ${session.ssoProviderId} is not null and ${session.originConsentId} is null then (
      select ${ssoProvider.organizationId} from ${ssoProvider}
      where ${ssoProvider.id} = ${session.ssoProviderId}
        and exists (
          select 1 from ${account}
          where ${account.userId} = ${session.userId}
            and ${account.ssoProviderId} = ${ssoProvider.id}
            and ${account.providerId} = ${ssoProvider.providerId}
        )
    )
    when ${session.originConsentId} is not null and ${session.ssoProviderId} is null then (
      select ${oauthConsent.referenceId} from ${oauthConsent}
      where ${oauthConsent.id} = ${session.originConsentId}
        and ${oauthConsent.userId} = ${session.userId}
    )
  end`,
};

/** Intersect with membership, liveness and the target's sign-in requirements. */
export const sessionScopeAllowsOrganization = (
  organizationId: SQLWrapper | SafeId<"organization">,
) =>
  sql<boolean>`case
    when ${session.ssoProviderId} is null and ${session.originConsentId} is null then true
    else coalesce((${sessionScopeColumns.scopeOrganizationId}) = ${organizationId}, false)
  end`;

/**
 * A boolean condition on a joined `session` row: the organization admits it.
 * The caller keeps its own liveness and membership conditions.
 */
export const ssoAdmitsSession = (organizationId: SQLWrapper): SQL<boolean> =>
  sql<boolean>`(${sessionScopeAllowsOrganization(organizationId)} and
    (not ${organizationRequiresSso(organizationId)} or ${providerOfOrganization(session.ssoProviderId, organizationId)}))`;

const constantStatus = (
  status: SsoAccess["status"],
): SQL<SsoAccess["status"]> => sql<SsoAccess["status"]>`${status}::text`;

/**
 * The organization's SSO requirement against the caller, as one column of
 * the member lookup: the policy row and the session and provider rows are
 * each read by primary key, and the provider's sealed configuration is never
 * selected. A browser session satisfies a requirement only while it is live.
 */
export const ssoAccessColumn = (
  authentication: MemberAuthentication,
): SQL<SsoAccess["status"]> => {
  switch (authentication.kind) {
    case "app_grant":
    case "credential":
      return constantStatus(SSO_ACCESS_STATUS.notEvaluated);
    case "browser_session":
      // The member lookup already requires this live session. Scope also
      // applies in organizations where signing in by SSO is optional.
      return sql<SsoAccess["status"]>`(
        select case
          when not ${sessionScopeAllowsOrganization(member.organizationId)}
            then ${SSO_ACCESS_STATUS.outsideScope}::text
          when not ${organizationRequiresSso(member.organizationId)}
            then ${SSO_ACCESS_STATUS.notRequired}::text
          when ${session.ssoProviderId} is not null
            then ${SSO_ACCESS_STATUS.satisfied}::text
          else ${SSO_ACCESS_STATUS.signInRequired}::text
        end from ${session}
        where ${session.id} = ${authentication.sessionId}
          and ${session.userId} = ${member.userId}
      )`;
    default:
      authentication satisfies never;
      return panic("Unhandled member authentication");
  }
};

const SSO_ACCESS_STATUSES: readonly string[] = Object.values(SSO_ACCESS_STATUS);

const isSsoAccessStatus = (status: string): status is SsoAccess["status"] =>
  SSO_ACCESS_STATUSES.includes(status);

/** The column read back; an unknown value refuses rather than admits. */
export const ssoAccessOf = (status: string): SsoAccess => ({
  status: isSsoAccessStatus(status) ? status : SSO_ACCESS_STATUS.signInRequired,
});

type SsoDecisionDb = Pick<Transaction, "execute">;

/** Deleted provider rows still leave their generation on surviving identities and sessions. */
export const hasCompanyHistory = ({
  userId,
}: {
  userId: SafeId<"user">;
}) => sql<boolean>`exists(
  select 1 from ${account} where ${account.userId} = ${userId} and ${account.ssoProviderId} is not null
  union all
  select 1 from ${session} where ${session.userId} = ${userId} and ${session.ssoProviderId} is not null
)`;

type AccountGrantLookup = {
  userId: SafeId<"user">;
  organizationId: string;
  clientId: string;
  /** Refresh tokens identify the current consent by client, user and organization. */
  source: { kind: "refresh" } | { kind: "access"; grantId: string | undefined };
};

export const needsIndependentApproval = (
  lookup: AccountGrantLookup,
) => sql<boolean>`(
  ${hasCompanyHistory(lookup)} and not exists(
    select 1 from ${oauthConsent}
    where ${oauthConsent.clientId} = ${lookup.clientId}
      and ${oauthConsent.userId} = ${lookup.userId}
      and ${oauthConsent.referenceId} = ${lookup.organizationId}
      and ${oauthConsent.independentAt} is not null
      ${lookup.source.kind === "access" ? sql`and ${oauthConsent.id} = ${lookup.source.grantId ?? null}` : sql``}
  )
)`;

type SessionSsoLookup = {
  authority: "organization" | "account" | "refresh" | "service";
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** The session the access derives from; null when none is left. */
  sessionId: string | null;
  /**
   * `live`: the session must still be live (an interactive request).
   * `recorded`: its row must still exist, live or expired, so a grant minted
   * from it keeps the provenance it was minted with until the row is gone.
   */
  session: "live" | "recorded";
};

/**
 * The organization's SSO decision for a session outside the member lookup:
 * the organization plugin's endpoints and OAuth grant issuance. A session
 * that is gone, or none, never satisfies a requirement.
 */
export const readSessionSsoAccess = async (
  db: SsoDecisionDb,
  {
    organizationId,
    userId,
    sessionId,
    session: liveness,
    authority,
  }: SessionSsoLookup,
): Promise<SsoAccess> => {
  const live =
    liveness === "live"
      ? sql`and ${liveSessionPredicate(new Date(), session)}`
      : sql``;
  const rows = await db.execute<{ status: string }>(sql`
    select case
      when ${
        authority === "refresh" || authority === "service"
          ? sql`false`
          : sql`not exists(
        select 1 from ${session}
        where ${session.id} = ${sessionId} and ${session.userId} = ${userId}
          ${live}
          and ${authority === "account" ? sql`${session.ssoProviderId} is null and ${session.originConsentId} is null` : sessionScopeAllowsOrganization(organizationId)}
      )`
      } then ${SSO_ACCESS_STATUS.outsideScope}::text
      when not ${organizationRequiresSso(organizationId)}
        then ${SSO_ACCESS_STATUS.notRequired}::text
      when exists (
        select 1 from ${session}
        where ${session.id} = ${sessionId}
          and ${session.userId} = ${userId}
          ${live}
          and ${providerOfOrganization(session.ssoProviderId, organizationId)}
      ) then ${SSO_ACCESS_STATUS.satisfied}::text
      else ${SSO_ACCESS_STATUS.signInRequired}::text
    end as status
  `);
  const status = rows.at(0)?.status;
  return status === undefined
    ? panic("The SSO decision returned no row")
    : ssoAccessOf(status);
};

/** The organizations one request can act on, as it names them. */
export type SsoRequestLookup = Omit<
  SessionSsoLookup,
  "organizationId" | "session" | "authority"
> & {
  /** Named by id, including the session's active organization. */
  organizationIds: readonly SafeId<"organization">[];
  /** Named by slug. */
  organizationSlugs: readonly string[];
  /** Named through an invitation the request answers or cancels. */
  invitationIds: readonly string[];
  /** Resolve indirect targets against a bound session before checking the firm's SSO policy. */
  onlyOrganizationId?: SafeId<"organization">;
};

/**
 * Whether any organization the request names, by id, by slug or through an
 * invitation, requires SSO and refuses the session, in one statement. Only an
 * organization the user is a member of refuses: for any other the endpoint's
 * own membership check answers, so the refusal never tells a non-member
 * that an organization exists or requires SSO.
 */
export const ssoRefusesSessionInAny = async (
  db: SsoDecisionDb,
  {
    organizationIds,
    organizationSlugs,
    invitationIds,
    onlyOrganizationId,
    userId,
    sessionId,
  }: SsoRequestLookup,
): Promise<boolean> => {
  if (
    organizationIds.length + organizationSlugs.length + invitationIds.length ===
    0
  ) {
    return false;
  }
  const requested = sql`requested.organization_id`;
  const rows = await db.execute<{ refused: boolean }>(sql`
    with requested(organization_id) as (
      select unnest(${typedPgArray(organizationIds, "text")})
      union
      select ${organization.id} from ${organization}
      where ${organization.slug} = any(${typedPgArray(organizationSlugs, "text")})
      union
      select ${invitation.organizationId} from ${invitation}
      where ${invitation.id} = any(${typedPgArray(invitationIds, "text")})
    )
    select exists (
      select 1
      from requested
      where ${
        onlyOrganizationId === undefined
          ? sql`${organizationRequiresSso(requested)}
        and exists (
          select 1 from ${member}
          where ${member.organizationId} = ${requested}
            and ${member.userId} = ${userId}
        )
        and not exists (
          select 1 from ${session}
          where ${session.id} = ${sessionId}
            and ${session.userId} = ${userId}
            and ${liveSessionPredicate(new Date(), session)}
            and ${providerOfOrganization(session.ssoProviderId, requested)}
        )`
          : sql`${requested} <> ${onlyOrganizationId}`
      }
    ) as refused
  `);
  return rows.at(0)?.refused ?? panic("The SSO decision returned no row");
};

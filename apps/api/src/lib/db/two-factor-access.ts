import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import { TWO_FACTOR_ACCESS_STATUS } from "@stll/api-contract/two-factor-policy";
import type { TwoFactorAccessStatus } from "@stll/api-contract/two-factor-policy";

import {
  account,
  invitation,
  member,
  organization,
  organizationTwoFactorPolicy,
  session,
  twoFactor,
  user,
} from "@/api/db/auth-schema";
import type { MemberAuthentication } from "@/api/lib/auth/member-authorization";
import type { SafeId } from "@/api/lib/branded-types";
import { liveSessionPredicate } from "@/api/lib/db/session-liveness";
import { providerOfOrganization } from "@/api/lib/db/sso-access";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { typedPgArray } from "@/api/lib/search/sql";

/**
 * The one two-factor decision. Every surface that admits a member of an
 * organization (member routes, app tokens, MCP, the organization plugin's
 * endpoints, OAuth grant issuance and event streams) builds its check from
 * the predicates here, so none of them can admit a caller another refuses.
 *
 * An organization with a `required` policy admits a member when:
 *
 * - the account has a verified authenticator app (`enrolled`), whatever
 *   the credential; or
 * - the organization's own identity provider signed the member in
 *   (`sso_covered`): for a browser session, the provider recorded on that
 *   live session; for a credential, which carries no session, an identity
 *   the account holds from one of the organization's providers. A grant
 *   is decided again against its own session when it is issued or
 *   refreshed (`readSessionTwoFactorAccess`).
 *
 * Every other member is `setup_required`: the organization refuses them
 * until they set up two-factor. Setting it up goes through the account's
 * own security endpoints, which no organization decision gates, so no
 * member can be refused the way out.
 */

/** Whether the organization's two-factor requirement admits this caller. */
export type TwoFactorAccess = { status: TwoFactorAccessStatus };

/** Whether the organization requires two-factor; reads the policy row by key. */
const organizationRequiresTwoFactor = (
  organizationId: SQLWrapper | SafeId<"organization">,
): SQL =>
  sql`exists (
    select 1 from ${organizationTwoFactorPolicy}
    where ${organizationTwoFactorPolicy.organizationId} = ${organizationId}
      and ${organizationTwoFactorPolicy.requirement} = 'required'
  )`;

/**
 * Whether the organization's member has finished setting up an
 * authenticator app: the flag the sign-in challenge reads, and a verified
 * secret behind it. Only a member's account is decided, so the account is
 * read through the organization's membership.
 */
const memberHasVerifiedTwoFactor = ({
  userId,
  organizationId,
}: {
  userId: SQLWrapper | SafeId<"user">;
  organizationId: SQLWrapper | SafeId<"organization">;
}): SQL =>
  sql`(exists (
    select 1 from ${user}
    inner join ${member} on ${member.userId} = ${user.id}
      and ${member.organizationId} = ${organizationId}
    where ${user.id} = ${userId}
      and ${user.twoFactorEnabled}
  ) and exists (
    select 1 from ${twoFactor}
    where ${twoFactor.userId} = ${userId}
      and ${twoFactor.verified}
  ))`;

/** Whether the account holds an identity from one of the organization's providers. */
const accountHasOrganizationSsoIdentity = (
  userId: SQLWrapper | SafeId<"user">,
  organizationId: SQLWrapper | SafeId<"organization">,
): SQL =>
  sql`exists (
    select 1 from ${account}
    where ${account.userId} = ${userId}
      and ${providerOfOrganization(account.ssoProviderId, organizationId)}
  )`;

type SessionCoverage = {
  sessionId: SQLWrapper | string | null;
  userId: SQLWrapper | SafeId<"user">;
  organizationId: SQLWrapper | SafeId<"organization">;
  /**
   * `live`: the session must still be live (an interactive request).
   * `recorded`: its row must still exist, live or expired, so a grant minted
   * from it keeps the provenance it was minted with until the row is gone.
   */
  liveness: "live" | "recorded";
};

/** Whether one of the organization's providers created the session. */
const sessionCreatedByOrganizationProvider = ({
  sessionId,
  userId,
  organizationId,
  liveness,
}: SessionCoverage): SQL => {
  const live =
    liveness === "live"
      ? sql`and ${liveSessionPredicate(new Date(), session)}`
      : sql``;
  return sql`exists (
    select 1 from ${session}
    where ${session.id} = ${sessionId}
      and ${session.userId} = ${userId}
      ${live}
      and ${providerOfOrganization(session.ssoProviderId, organizationId)}
  )`;
};

const statusCase = ({
  organizationId,
  userId,
  ssoCovered,
}: {
  organizationId: SQLWrapper | SafeId<"organization">;
  userId: SQLWrapper | SafeId<"user">;
  ssoCovered: SQL;
}): SQL<TwoFactorAccessStatus> =>
  sql<TwoFactorAccessStatus>`case
    when not ${organizationRequiresTwoFactor(organizationId)}
      then ${TWO_FACTOR_ACCESS_STATUS.notRequired}::text
    when ${memberHasVerifiedTwoFactor({ userId, organizationId })}
      then ${TWO_FACTOR_ACCESS_STATUS.enrolled}::text
    when ${ssoCovered}
      then ${TWO_FACTOR_ACCESS_STATUS.ssoCovered}::text
    else ${TWO_FACTOR_ACCESS_STATUS.setupRequired}::text
  end`;

/**
 * The organization's two-factor requirement against the caller, as one
 * column of the member lookup: every row it reads is read by key.
 */
export const twoFactorAccessColumn = (
  authentication: MemberAuthentication,
): SQL<TwoFactorAccessStatus> => {
  switch (authentication.kind) {
    case "credential":
      return statusCase({
        organizationId: member.organizationId,
        userId: member.userId,
        ssoCovered: accountHasOrganizationSsoIdentity(
          member.userId,
          member.organizationId,
        ),
      });
    case "browser_session":
      return statusCase({
        organizationId: member.organizationId,
        userId: member.userId,
        ssoCovered: sessionCreatedByOrganizationProvider({
          sessionId: authentication.sessionId,
          userId: member.userId,
          organizationId: member.organizationId,
          liveness: "live",
        }),
      });
    default:
      authentication satisfies never;
      return panic("Unhandled member authentication");
  }
};

const TWO_FACTOR_ACCESS_STATUSES: readonly string[] = Object.values(
  TWO_FACTOR_ACCESS_STATUS,
);

const isTwoFactorAccessStatus = (
  status: string,
): status is TwoFactorAccessStatus =>
  TWO_FACTOR_ACCESS_STATUSES.includes(status);

/** The column read back; an unknown value refuses rather than admits. */
export const twoFactorAccessOf = (status: string): TwoFactorAccess => ({
  status: isTwoFactorAccessStatus(status)
    ? status
    : TWO_FACTOR_ACCESS_STATUS.setupRequired,
});

/** Whether the access refuses the organization to the caller. */
export const twoFactorRefuses = (access: TwoFactorAccess): boolean => {
  switch (access.status) {
    case TWO_FACTOR_ACCESS_STATUS.notRequired:
    case TWO_FACTOR_ACCESS_STATUS.enrolled:
    case TWO_FACTOR_ACCESS_STATUS.ssoCovered:
      return false;
    case TWO_FACTOR_ACCESS_STATUS.setupRequired:
      return true;
    default:
      access.status satisfies never;
      return panic("Unhandled two-factor access state");
  }
};

/**
 * A boolean condition on a joined `session` row: the organization's
 * two-factor requirement admits it. The caller keeps its own liveness and
 * membership conditions.
 */
export const twoFactorAdmitsSession = (
  organizationId: SQLWrapper,
): SQL<boolean> =>
  sql<boolean>`(not ${organizationRequiresTwoFactor(organizationId)}
    or ${memberHasVerifiedTwoFactor({ userId: session.userId, organizationId })}
    or ${providerOfOrganization(session.ssoProviderId, organizationId)})`;

// Any connection or transaction, the policy module's schema-free one too.
type TwoFactorDecisionDb = Pick<PgAsyncDatabase<PgQueryResultHKT>, "execute">;

export type SessionTwoFactorLookup = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** The session the access derives from; null when none is left. */
  sessionId: string | null;
  session: SessionCoverage["liveness"];
};

/**
 * The organization's two-factor decision for one session outside the
 * member lookup: OAuth consent and grant issuance, and the decision an
 * administrator's own session must pass before requiring two-factor. A
 * session that is gone, or none, is never covered by single sign-on.
 */
export const readSessionTwoFactorAccess = async (
  db: TwoFactorDecisionDb,
  {
    organizationId,
    userId,
    sessionId,
    session: liveness,
  }: SessionTwoFactorLookup,
): Promise<TwoFactorAccess> => {
  const rows = await db.execute<{ status: string }>(sql`
    select ${statusCase({
      organizationId,
      userId,
      ssoCovered: sessionCreatedByOrganizationProvider({
        sessionId,
        userId,
        organizationId,
        liveness,
      }),
    })} as status
  `);
  const status = rows.at(0)?.status;
  return status === undefined
    ? panic("The two-factor decision returned no row")
    : twoFactorAccessOf(status);
};

/**
 * The same decision as if the organization already required two-factor:
 * whether the session would keep the organization once it does. Requiring
 * two-factor asks it of the administrator's own session first.
 */
export const readSessionTwoFactorCoverage = async (
  db: TwoFactorDecisionDb,
  {
    organizationId,
    userId,
    sessionId,
  }: Omit<SessionTwoFactorLookup, "session">,
): Promise<boolean> => {
  const rows = await db.execute<{ covered: boolean }>(sql`
    select (${memberHasVerifiedTwoFactor({ userId, organizationId })}
      or ${sessionCreatedByOrganizationProvider({
        sessionId,
        userId,
        organizationId,
        liveness: "live",
      })}) as covered
  `);
  return (
    rows.at(0)?.covered ?? panic("The two-factor coverage returned no row")
  );
};

/** The organizations one request names, see `SsoRequestLookup`. */
export type TwoFactorRequestLookup = {
  userId: SafeId<"user">;
  sessionId: string | null;
  organizationIds: readonly SafeId<"organization">[];
  organizationSlugs: readonly string[];
  invitationIds: readonly string[];
};

/**
 * The organization, among those the request names by id, by slug or
 * through an invitation, that requires two-factor and refuses the session,
 * in one statement; null when none does. Only an organization the user is a
 * member of refuses, so the refusal never tells a non-member that an
 * organization exists.
 */
export const twoFactorRefusingOrganization = async (
  db: TwoFactorDecisionDb,
  {
    organizationIds,
    organizationSlugs,
    invitationIds,
    userId,
    sessionId,
  }: TwoFactorRequestLookup,
): Promise<SafeId<"organization"> | null> => {
  if (
    organizationIds.length + organizationSlugs.length + invitationIds.length ===
    0
  ) {
    return null;
  }
  const requested = sql`requested.organization_id`;
  const rows = await db.execute<{ organization_id: string }>(sql`
    with requested(organization_id) as (
      select unnest(${typedPgArray(organizationIds, "text")})
      union
      select ${organization.id} from ${organization}
      where ${organization.slug} = any(${typedPgArray(organizationSlugs, "text")})
      union
      select ${invitation.organizationId} from ${invitation}
      where ${invitation.id} = any(${typedPgArray(invitationIds, "text")})
    )
    select requested.organization_id
    from requested
    where ${organizationRequiresTwoFactor(requested)}
      and exists (
        select 1 from ${member}
        where ${member.organizationId} = ${requested}
          and ${member.userId} = ${userId}
      )
      and not ${memberHasVerifiedTwoFactor({ userId, organizationId: requested })}
      and not ${sessionCreatedByOrganizationProvider({
        sessionId,
        userId,
        organizationId: requested,
        liveness: "live",
      })}
    order by requested.organization_id
    limit 1
  `);
  const refused = rows.at(0)?.organization_id;
  return refused === undefined ? null : brandPersistedOrganizationId(refused);
};

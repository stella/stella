import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { TWO_FACTOR_ACCESS_STATUS } from "@stll/api-contract/two-factor-policy";
import type { TwoFactorAccessStatus } from "@stll/api-contract/two-factor-policy";

import {
  account,
  invitation,
  member,
  oauthConsent,
  organization,
  organizationTrustedIssuer,
  organizationTwoFactorPolicy,
  session,
  twoFactor,
  user,
} from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import type { MemberAuthentication } from "@/api/lib/auth/member-authorization";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  hasRecentAdministratorSignIn,
  liveSessionPredicate,
} from "@/api/lib/db/session-liveness";
import { providerOfOrganization } from "@/api/lib/db/sso-access";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { typedPgArray } from "@/api/lib/search/sql";
import { isRecord } from "@/api/lib/type-guards";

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
 *   live session; for an app's token, the provider recorded on the session
 *   that granted it, as when it was issued or refreshed
 *   (`readSessionTwoFactorAccess`); for any other credential, which
 *   carries no session, an identity the account holds from one of the
 *   organization's providers.
 *
 * - an app's token came from Claude auto-connect through an issuer the
 *   organization still trusts (`auto_connect`): its administrators let that
 *   issuer's members in without the requirement, and no longer trusting the
 *   issuer ends it for every such token at once.
 *
 * Every other member is `setup_required`: the organization refuses them
 * until they set up two-factor. Setting it up goes through the account's
 * own security endpoints, which no organization decision gates, so no
 * member can be refused the way out.
 */

/**
 * The tables the predicates below read, each under a name of its own. The
 * predicates are composed into queries that already read `member`, `session`
 * and `user` (the member lookup, the event streams), and a column of the
 * caller's row passed in must never bind to a row of the predicate's own
 * table of the same name.
 */
const policyRow = alias(organizationTwoFactorPolicy, "two_factor_policy_row");
const enrolledUser = alias(user, "two_factor_enrolled_user");
const enrolledMember = alias(member, "two_factor_enrolled_member");
const enrolledFactor = alias(twoFactor, "two_factor_enrolled_factor");
const ssoAccount = alias(account, "two_factor_sso_account");
const coveringSession = alias(session, "two_factor_covering_session");
const grantConsent = alias(oauthConsent, "two_factor_grant_consent");
const exemptingIssuer = alias(
  organizationTrustedIssuer,
  "two_factor_exempting_issuer",
);

/**
 * The session that granted an app token: the one its signed `sid` names,
 * else the one its grant recorded at its latest authorization. The
 * provider drops `sid` from a refreshed token once that browser session
 * has expired, while the grant itself still stands.
 */
const appGrantSession = ({
  sessionId,
  grantId,
  userId,
  organizationId,
}: {
  sessionId: string | null;
  grantId: string | null;
  userId: SQLWrapper;
  organizationId: SQLWrapper;
}): SQL | string | null => {
  if (sessionId !== null || grantId === null) {
    return sessionId;
  }
  return sql`(
    select ${grantConsent.grantingSessionId} from ${oauthConsent} as ${grantConsent}
    where ${grantConsent.id} = ${grantId}
      and ${grantConsent.userId} = ${userId}
      and ${grantConsent.referenceId} = ${organizationId}
  )`;
};

/** Whether the organization's two-factor requirement admits this caller. */
export type TwoFactorAccess = { status: TwoFactorAccessStatus };

/** Whether the organization requires two-factor; reads the policy row by key. */
const organizationRequiresTwoFactor = (
  organizationId: SQLWrapper | SafeId<"organization">,
): SQL =>
  sql`exists (
    select 1 from ${organizationTwoFactorPolicy} as ${policyRow}
    where ${policyRow.organizationId} = ${organizationId}
      and ${policyRow.requirement} = 'required'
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
    select 1 from ${user} as ${enrolledUser}
    inner join ${member} as ${enrolledMember}
      on ${enrolledMember.userId} = ${enrolledUser.id}
      and ${enrolledMember.organizationId} = ${organizationId}
    where ${enrolledUser.id} = ${userId}
      and ${enrolledUser.twoFactorEnabled}
  ) and exists (
    select 1 from ${twoFactor} as ${enrolledFactor}
    where ${enrolledFactor.userId} = ${userId}
      and ${enrolledFactor.verified}
  ))`;

/** Whether the account holds an identity from one of the organization's providers. */
const accountHasOrganizationSsoIdentity = (
  userId: SQLWrapper | SafeId<"user">,
  organizationId: SQLWrapper | SafeId<"organization">,
): SQL =>
  sql`exists (
    select 1 from ${account} as ${ssoAccount}
    where ${ssoAccount.userId} = ${userId}
      and ${providerOfOrganization(ssoAccount.ssoProviderId, organizationId)}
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
      ? sql`and ${liveSessionPredicate(new Date(), coveringSession)}`
      : sql``;
  return sql`exists (
    select 1 from ${session} as ${coveringSession}
    where ${coveringSession.id} = ${sessionId}
      and ${coveringSession.userId} = ${userId}
      ${live}
      and ${providerOfOrganization(coveringSession.ssoProviderId, organizationId)}
  )`;
};

/**
 * Whether the auto-connect issuer an app's token names is still one the
 * organization trusts; a token that names none is never exempt.
 */
const autoConnectIssuerStillTrusted = (
  trustedIssuerId: string | null,
  organizationId: SQLWrapper,
): SQL =>
  trustedIssuerId === null
    ? sql`false`
    : sql`exists (
        select 1 from ${organizationTrustedIssuer} as ${exemptingIssuer}
        where ${exemptingIssuer.id} = ${trustedIssuerId}
          and ${exemptingIssuer.organizationId} = ${organizationId}
      )`;

const statusCase = ({
  organizationId,
  userId,
  ssoCovered,
  autoConnect = sql`false`,
}: {
  organizationId: SQLWrapper | SafeId<"organization">;
  userId: SQLWrapper | SafeId<"user">;
  ssoCovered: SQL;
  autoConnect?: SQL;
}): SQL<TwoFactorAccessStatus> =>
  sql<TwoFactorAccessStatus>`case
    when not ${organizationRequiresTwoFactor(organizationId)}
      then ${TWO_FACTOR_ACCESS_STATUS.notRequired}::text
    when ${memberHasVerifiedTwoFactor({ userId, organizationId })}
      then ${TWO_FACTOR_ACCESS_STATUS.enrolled}::text
    when ${ssoCovered}
      then ${TWO_FACTOR_ACCESS_STATUS.ssoCovered}::text
    when ${autoConnect}
      then ${TWO_FACTOR_ACCESS_STATUS.autoConnect}::text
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
    case "app_grant":
      return statusCase({
        organizationId: member.organizationId,
        userId: member.userId,
        ssoCovered: sessionCreatedByOrganizationProvider({
          sessionId: appGrantSession({
            sessionId: authentication.sessionId,
            grantId: authentication.grantId,
            userId: member.userId,
            organizationId: member.organizationId,
          }),
          userId: member.userId,
          organizationId: member.organizationId,
          liveness: "recorded",
        }),
        autoConnect: autoConnectIssuerStillTrusted(
          authentication.autoConnectIssuerId,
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
    case TWO_FACTOR_ACCESS_STATUS.autoConnect:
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

type TwoFactorDecisionDb = Pick<Transaction, "execute">;

/** The first row's column, under either driver's `execute` shape. */
const firstColumn = (result: unknown, column: string): unknown => {
  const row = executedRows(result).at(0);
  return isRecord(row) ? row[column] : undefined;
};

/** The decision one `status` row carries; no row is a defect, not a pass. */
const decidedStatus = (result: unknown): TwoFactorAccess => {
  const status = firstColumn(result, "status");
  return typeof status === "string"
    ? twoFactorAccessOf(status)
    : panic("The two-factor decision returned no row");
};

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
  const rows = await db.execute(sql`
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
  return decidedStatus(rows);
};

/**
 * The decision for work the server starts for a member, which carries no
 * session: read in the caller's transaction, so it sees the requirement the
 * transaction's locks have settled.
 */
export const readCredentialTwoFactorAccess = async (
  db: TwoFactorDecisionDb,
  {
    organizationId,
    userId,
  }: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
  },
): Promise<TwoFactorAccess> => {
  const rows = await db.execute(sql`
    select ${statusCase({
      organizationId,
      userId,
      ssoCovered: accountHasOrganizationSsoIdentity(userId, organizationId),
    })} as status
  `);
  return decidedStatus(rows);
};

/** Read sign-in time and factor coverage from the same live session snapshot. */
export const readTwoFactorAdministration = async (
  db: Pick<Transaction, "select">,
  {
    organizationId,
    userId,
    sessionId,
  }: Omit<SessionTwoFactorLookup, "session">,
  now: Date,
) => {
  if (sessionId === null) {
    return "sign_in_required";
  }
  const [current] = await db
    .select({
      id: session.id,
      createdAt: session.createdAt,
      originConsentId: session.originConsentId,
      covered: sql<boolean>`(${memberHasVerifiedTwoFactor({ userId, organizationId })}
      or ${providerOfOrganization(session.ssoProviderId, organizationId)})`,
    })
    .from(session)
    .where(
      and(
        eq(session.id, sessionId),
        eq(session.userId, userId),
        liveSessionPredicate(now),
      ),
    )
    .limit(1);
  if (!current || !hasRecentAdministratorSignIn(current, now)) {
    return "sign_in_required";
  }
  return current.covered ? "covered" : "not_covered";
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
  const rows = await db.execute(sql`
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
  const refused = firstColumn(rows, "organization_id");
  return typeof refused === "string"
    ? brandPersistedOrganizationId(refused)
    : null;
};

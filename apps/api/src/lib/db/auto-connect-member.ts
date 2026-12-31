import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

// The constants come from the contract: the owner connection's import graph,
// which background workers share, stays clear of request-bound auditing.
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import { AUTO_CONNECT_MEMBER_REFUSAL } from "@stll/api-contract/auto-connect";
import type { AutoConnectMemberRefusal } from "@stll/api-contract/auto-connect";

import { member, user } from "@/api/db/auth-schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import {
  isOrganizationVerifiedDomain,
  type SsoManagementDb,
} from "@/api/lib/db/sso-management";
import {
  provisionSsoMemberOnSignIn,
  readOrganizationProvisioningPolicy,
} from "@/api/lib/db/sso-provisioning";
import type { SsoProvisioningOutcome } from "@/api/lib/db/sso-provisioning";
import { emailColumnMatches } from "@/api/lib/email/normalized-email";
import type { NormalizedEmail } from "@/api/lib/email/normalized-email";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

/**
 * Who an auto-connect assertion signs in. Claude vouches only that the
 * address belongs to a member of its own organization, and whoever runs an
 * issuer can put any address in it, so stella signs an address in only on a
 * domain the stella organization verified by DNS, and only into that
 * organization. A person who is not a member yet joins the way the
 * organization's SSO admits new members (`organization_sso_policy`): never
 * when it is invite only, which is also the default.
 *
 * Every refusal is decided before anything is written: an account is
 * created, or an unconfirmed one reset, only for someone the organization
 * goes on to admit or to hold for approval.
 */

export type AutoConnectMemberOutcome =
  | { status: "member"; userId: SafeId<"user"> }
  | { status: "refused"; reason: AutoConnectMemberRefusal };

const refused = (
  reason: AutoConnectMemberRefusal,
): AutoConnectMemberOutcome => ({
  status: "refused",
  reason,
});

const emailDomain = (email: NormalizedEmail): string =>
  email.slice(email.lastIndexOf("@") + 1);

type ResolveAutoConnectMemberParams = {
  organizationId: SafeId<"organization">;
  email: NormalizedEmail;
  /** The issuer the assertion came through, for the audit trail. */
  issuer: string;
  /**
   * Create the account for an address no account holds yet, with the
   * address marked verified (its domain is), answering its id. It runs only
   * when the organization admits new members.
   */
  createAccount: (email: NormalizedEmail) => Promise<SafeId<"user">>;
  /**
   * Mark an existing account's unconfirmed address confirmed, through the
   * write that resets the access it held before (the same access reset
   * every other way of confirming an address runs).
   */
  confirmAddress: (
    userId: SafeId<"user">,
    email: NormalizedEmail,
  ) => Promise<void>;
  /** The organization's audit trail, acting as the person admitted. */
  auditAs: (userId: SafeId<"user">) => AuditRecorder;
};

type ExistingAccount = { id: SafeId<"user">; emailVerified: boolean };

const readAccount = async (
  db: SsoManagementDb,
  email: NormalizedEmail,
): Promise<ExistingAccount | undefined> => {
  // oxlint-disable-next-line security-guards/no-unscoped-user-query -- the account an assertion's address names, looked up only once its domain is one this organization verified; membership in the organization is decided next, by the SSO provisioning owner
  const row = (
    await db
      .select({ id: user.id, emailVerified: user.emailVerified })
      .from(user)
      .where(emailColumnMatches(user.email, email))
      .limit(1)
  ).at(0);
  return row === undefined
    ? undefined
    : { id: brandPersistedUserId(row.id), emailVerified: row.emailVerified };
};

const isMember = async (
  db: SsoManagementDb,
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
): Promise<boolean> =>
  (
    await db
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      )
      .limit(1)
  ).length > 0;

/**
 * Create the account, or, when a concurrent first assertion for the same
 * address created it first (the unique address refuses the second), the
 * account that one created.
 */
const createOrReadAccount = async (
  db: SsoManagementDb,
  email: NormalizedEmail,
  createAccount: ResolveAutoConnectMemberParams["createAccount"],
): Promise<{ userId: SafeId<"user">; created: boolean }> => {
  const created = await Result.tryPromise(
    async () => await createAccount(email),
  );
  if (Result.isOk(created)) {
    return { userId: created.value, created: true };
  }
  const concurrent = await readAccount(db, email);
  return concurrent === undefined
    ? await Promise.reject(created.error)
    : { userId: concurrent.id, created: false };
};

export const resolveAutoConnectMember = async (
  db: SsoManagementDb,
  {
    organizationId,
    email,
    issuer,
    createAccount,
    confirmAddress,
    auditAs,
  }: ResolveAutoConnectMemberParams,
): Promise<AutoConnectMemberOutcome> => {
  const verifiedDomain = await isOrganizationVerifiedDomain(db, {
    organizationId,
    domain: emailDomain(email),
  });
  if (!verifiedDomain) {
    return refused(AUTO_CONNECT_MEMBER_REFUSAL.emailOutsideVerifiedDomains);
  }
  const existing = await readAccount(db, email);
  const alreadyMember =
    existing !== undefined && (await isMember(db, organizationId, existing.id));
  if (!alreadyMember) {
    const { provisioningMode } = await readOrganizationProvisioningPolicy(
      db,
      organizationId,
    );
    if (provisioningMode === "invite_only") {
      return refused(AUTO_CONNECT_MEMBER_REFUSAL.inviteOnly);
    }
  }

  let userId: SafeId<"user">;
  let accountCreated = false;
  if (existing === undefined) {
    ({ userId, created: accountCreated } = await createOrReadAccount(
      db,
      email,
      createAccount,
    ));
  } else {
    userId = existing.id;
    if (!existing.emailVerified) {
      await confirmAddress(userId, email);
    }
  }

  const recordOutcome = async (
    tx: Parameters<AuditRecorder>[0],
    outcome: SsoProvisioningOutcome,
  ): Promise<void> => {
    const recordAuditEvent = auditAs(userId);
    if (accountCreated) {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.AUTO_CONNECT_ACCOUNT_CREATED,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        metadata: { setting: "auto_connect", issuer, userId },
      });
    }
    if (outcome.status === "activated") {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.AUTO_CONNECT_MEMBER_ACTIVATED,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        metadata: {
          setting: "auto_connect",
          issuer,
          userId,
          memberId: outcome.memberId,
        },
      });
    }
  };
  const outcome = await provisionSsoMemberOnSignIn(db, {
    organizationId,
    userId,
    route: { type: "auto_connect" },
    recordOutcome,
  });
  switch (outcome.status) {
    case "already_member":
    case "activated":
      return { status: "member", userId };
    case "invite_only":
      return refused(AUTO_CONNECT_MEMBER_REFUSAL.inviteOnly);
    case "pending":
      return refused(AUTO_CONNECT_MEMBER_REFUSAL.membershipPending);
    case "provider_removed":
      return panic("Auto-connect signs in through no provider");
    default:
      outcome satisfies never;
      return panic("Unhandled SSO provisioning outcome");
  }
};

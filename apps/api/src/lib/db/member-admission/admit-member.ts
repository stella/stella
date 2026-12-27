import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  member,
  organizationMemberRemoval,
  organizationSsoPendingMember,
  user,
} from "@/api/db/auth-schema";
import { seedDefaultSkills } from "@/api/lib/agent-skills/default-skills";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/db/audit-recording";
import type { AuditEvent, AuditRecorder } from "@/api/lib/db/audit-recording";
import { readReachedMemberLimit } from "@/api/lib/db/member-admission/member-limits";
import type { ReachedMemberLimit } from "@/api/lib/db/member-admission/member-limits";
import type { SsoManagementDb } from "@/api/lib/db/sso-management";
import type { TransitionTransaction } from "@/api/lib/db/transitions";
import type { MemberRole } from "@/api/lib/member-roles";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";

/**
 * The one owner of adding a person to an organization that already exists.
 * Every rule that holds for all of them (the account still exists, the member
 * limits, what a new member starts with, which requests are settled, the audit
 * entry) is decided here, in the transaction that writes the membership.
 *
 * Not through here: the founder of a new organization, written with it, and the
 * review, smoke and monitoring stores, which each write the only member of
 * their own organization.
 */

export type AdmissionTx = SsoManagementDb & TransitionTransaction;

const LOCKED = Symbol("member-admission.locked");

/** Proof that the account and the organization are held for an admission. */
export type LockedAdmission = {
  readonly [LOCKED]: true;
  readonly organizationId: SafeId<"organization">;
  readonly userId: SafeId<"user">;
  /** Null once the account is deleted. */
  readonly account: { email: string; name: string } | null;
};

type LockAdmissionOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /**
   * What keeps the account from being deleted meanwhile. A directory request
   * already holds the person's `scim_subject` row, which account deletion
   * takes first; every other route takes the account's own row.
   *
   * The directory also holds the organization by a write of its own: one
   * request can remove a person before it adds the next, and an aggregate lock
   * on the organization cannot follow the ones a removal takes.
   */
  heldBy:
    | { type: "account" }
    /**
     * The account's own row too. Accepting then waits for the invitation, which
     * the deletion of its sender's account can hold while it writes rows that
     * refer to the organization, so the organization is held in the mode that
     * lets such rows be written. Admissions still exclude each other.
     */
    | { type: "invited_account" }
    | { type: "directory_subject"; holdOrganization: () => Promise<unknown> };
};

/**
 * Take the person, then the organization. The person comes first because
 * account deletion starts with them (their `scim_subject` rows, then the
 * account row): it finds everything written here, or this finds the account
 * deleted. An admission never takes the organization's legal hold fence, which
 * account deletion holds while it waits for an organization the person owns.
 */
export const lockAdmission = async (
  tx: AdmissionTx,
  { organizationId, userId, heldBy }: LockAdmissionOptions,
): Promise<LockedAdmission> => {
  if (heldBy.type !== "directory_subject") {
    await withAggregateLock({
      tx,
      aggregate: "account",
      id: userId,
      mode: "share",
    });
  }
  const account =
    // oxlint-disable-next-line security-guards/no-unscoped-user-query -- the one person asking to be admitted, whose membership is decided after this read; every caller names them from a completed sign-in, their stored request or the directory's own entry
    (
      await tx
        .select({
          email: user.email,
          name: user.name,
          deletedAt: user.deletedAt,
        })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)
    ).at(0);
  if (heldBy.type === "directory_subject") {
    await heldBy.holdOrganization();
  } else {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: organizationId,
      mode: heldBy.type === "invited_account" ? "no key update" : "update",
    });
  }
  return {
    [LOCKED]: true,
    organizationId,
    userId,
    account:
      account?.deletedAt === null
        ? { email: account.email, name: account.name }
        : null,
  };
};

export type AdmissionRoute =
  | { type: "company_sign_in"; ssoProviderId: string }
  /**
   * Their owners write these two admissions' audit entries, in the same
   * transaction: auto-connect's after the account's, and the reviewer's
   * decision.
   */
  | { type: "auto_connect" }
  | { type: "approval" }
  | { type: "directory"; connectionId: string }
  | {
      type: "invitation";
      role: MemberRole;
      /** When an administrator last sent it. */
      invitedAt: Date;
      recordAuditEvent: AuditRecorder;
    };

export type AdmissionOutcome =
  | { status: "admitted"; memberId: string; role: MemberRole }
  /** The role stays as it is, also when an invitation names another one. */
  | { status: "already_member"; memberId: string; role: string }
  | {
      status: "refused";
      reason:
        "account_deleted" | "removed_by_administrator" | ReachedMemberLimit;
    };

/** Whether this way in is an administrator's decision made after the removal. */
const letsBackIn = (route: AdmissionRoute, removedAt: Date): boolean => {
  switch (route.type) {
    // A removal deletes the requests that were waiting, so the one approved
    // here was made after it.
    case "approval":
      return true;
    // A removal cancels the invitations to the person's address. One to an
    // address they took on since is still open, and only its age tells.
    case "invitation":
      return route.invitedAt >= removedAt;
    case "company_sign_in":
    case "auto_connect":
    case "directory":
      return false;
    default:
      route satisfies never;
      return panic("Unhandled admission route");
  }
};

type AdmissionAudit = { recordAuditEvent: AuditRecorder; event: AuditEvent };

const admissionAudit = (
  { organizationId, userId }: LockedAdmission,
  route: AdmissionRoute,
  memberId: string,
): AdmissionAudit | null => {
  const added = (metadata: { ssoProviderId: string } | null): AuditEvent => ({
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    metadata: {
      change: "member-added",
      route: route.type,
      memberId,
      userId,
      ...metadata,
    },
  });
  switch (route.type) {
    case "company_sign_in":
      return {
        recordAuditEvent: createBackgroundAuditRecorder({
          organizationId,
          workspaceId: null,
          userId,
          execution: {
            performer: { type: "user", id: userId },
            trigger: { type: "system", source: "company_sign_in" },
          },
        }),
        event: added({ ssoProviderId: route.ssoProviderId }),
      };
    case "auto_connect":
    case "approval":
      return null;
    case "directory":
      return {
        recordAuditEvent: createBackgroundAuditRecorder({
          organizationId,
          workspaceId: null,
          userId: TENANT_SYSTEM_ACTOR.scimDirectory,
          execution: {
            performer: { type: "service", id: route.connectionId, name: null },
            trigger: { type: "system", source: "directory_provisioning" },
          },
        }),
        event: added(null),
      };
    case "invitation":
      return { recordAuditEvent: route.recordAuditEvent, event: added(null) };
    default:
      route satisfies never;
      return panic("Unhandled admission route");
  }
};

type AdmitMemberOptions = {
  admission: LockedAdmission;
  route: AdmissionRoute;
  now: Date;
};

export const admitMember = async (
  tx: AdmissionTx,
  { admission, route, now }: AdmitMemberOptions,
): Promise<AdmissionOutcome> => {
  const { organizationId, userId } = admission;
  if (admission.account === null) {
    return { status: "refused", reason: "account_deleted" };
  }
  const [existing] = await tx
    .select({ id: member.id, role: member.role })
    .from(member)
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    )
    .limit(1);
  if (existing !== undefined) {
    return {
      status: "already_member",
      memberId: existing.id,
      role: existing.role,
    };
  }
  // After the membership, in a statement of its own: whoever is found without
  // one is read here as the removal that ended it left them.
  const removalOfPerson = and(
    eq(organizationMemberRemoval.organizationId, organizationId),
    eq(organizationMemberRemoval.userId, userId),
  );
  const [removal] = await tx
    .select({ removedAt: organizationMemberRemoval.removedAt })
    .from(organizationMemberRemoval)
    .where(removalOfPerson)
    .limit(1);
  if (removal !== undefined && !letsBackIn(route, removal.removedAt)) {
    return { status: "refused", reason: "removed_by_administrator" };
  }
  const limit = await readReachedMemberLimit(tx, organizationId);
  if (limit !== null) {
    return { status: "refused", reason: limit };
  }
  if (removal !== undefined) {
    await tx.delete(organizationMemberRemoval).where(removalOfPerson);
  }

  const memberId = Bun.randomUUIDv7();
  const role = route.type === "invitation" ? route.role : "member";
  await tx.insert(member).values({
    id: memberId,
    organizationId,
    userId,
    role,
    createdAt: now,
  });
  await seedDefaultSkills({ organizationId, userId, tx });
  // An approval settles its own request, as reviewed. Any other way in leaves
  // an open request with nothing to decide.
  if (route.type !== "approval") {
    await tx
      .delete(organizationSsoPendingMember)
      .where(
        and(
          eq(organizationSsoPendingMember.organizationId, organizationId),
          eq(organizationSsoPendingMember.userId, userId),
          eq(organizationSsoPendingMember.status, "pending"),
        ),
      );
  }
  const audit = admissionAudit(admission, route, memberId);
  if (audit !== null) {
    await audit.recordAuditEvent(tx, audit.event);
  }
  return { status: "admitted", memberId, role };
};

import type {
  DBAdapter,
  DBTransactionAdapter,
} from "@better-auth/core/db/adapter";
import { APIError } from "better-auth/api";
import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import { invitation, member, organization } from "@/api/db/auth-schema";
import { contextStore } from "@/api/lib/async-context/context-stores";
import { requireAuthAdapterTransaction } from "@/api/lib/auth/auth-adapter-transaction";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockMatterCreationMembers,
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/db/audit-recording";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import {
  admitMember,
  lockAdmission,
} from "@/api/lib/db/member-admission/admit-member";
import type {
  AdmissionOutcome,
  AdmissionTx,
  LockedAdmission,
} from "@/api/lib/db/member-admission/admit-member";
import type { MemberRole } from "@/api/lib/member-roles";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";

/**
 * The organization plugin's own writes to invitations and memberships. Each
 * holds the organization before it touches the row, as every admission does,
 * and is recorded in the audit log in the transaction that makes it.
 */

const INVITATION_MODEL = "invitation";
const MEMBER_MODEL = "member";
const OPEN_INVITATION = { field: "status", value: "pending" } as const;

type Acceptance = {
  invitationId: string;
  role: MemberRole;
  admission: LockedAdmission;
};

const acceptanceInProgress = contextStore<{ current: Acceptance | null }>(
  "auth.invitation-acceptance",
);

/** Runs one acceptance; `holdAcceptance` fills in who is joining what. */
export const withAcceptance = async <Value>(
  run: () => Promise<Value>,
): Promise<Value> => await acceptanceInProgress.run({ current: null }, run);

type HoldAcceptanceOptions = {
  invitationId: string;
  role: MemberRole;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** Takes the person and the organization before the invitation is touched. */
export const holdAcceptance = async ({
  invitationId,
  role,
  organizationId,
  userId,
}: HoldAcceptanceOptions): Promise<void> => {
  const acceptance =
    acceptanceInProgress.getStore() ??
    panic("An invitation is accepted in its own transaction");
  acceptance.current = {
    invitationId,
    role,
    admission: await lockAdmission(requireAuthAdapterTransaction(), {
      organizationId,
      userId,
      heldBy: { type: "invited_account" },
    }),
  };
};

type MembershipChange = {
  organizationId: SafeId<"organization">;
  /** Accountable when nobody signed in made the change. */
  subjectUserId: SafeId<"user">;
};

type RefusedAcceptance = {
  tx: AdmissionTx;
  organizationId: SafeId<"organization">;
  /** An invitation from before a removal is answered as one no longer open. */
  reason: Exclude<
    Extract<AdmissionOutcome, { status: "refused" }>["reason"],
    "removed_by_administrator"
  >;
};

export type MembershipWriteDependencies = {
  /** Records as whoever makes the request, or the service without one. */
  auditRecorderFor: (change: MembershipChange) => AuditRecorder;
  /** What the endpoint answers when the person cannot join. */
  admissionRefusal: (refused: RefusedAcceptance) => Promise<APIError>;
};

type AuditRecorderFor = MembershipWriteDependencies["auditRecorderFor"];

type InvitationChange = "created" | "resent" | "rejected" | "cancelled";

const INVITATION_CHANGE_BY_STATUS = new Map<unknown, InvitationChange>([
  ["rejected", "rejected"],
  ["canceled", "cancelled"],
]);

type StoredInvitation = {
  id: string;
  organizationId: string;
  inviterId: string;
  role: string | null;
};

type Where = Parameters<DBTransactionAdapter["update"]>[0]["where"];

const idIn = (where: Where): string => {
  const id = where.find(({ field }) => field === "id")?.value;
  return typeof id === "string"
    ? id
    : panic("The organization plugin writes one row, by its id");
};

const invitationNotOpen = () =>
  new APIError("BAD_REQUEST", {
    code: "INVITATION_NOT_FOUND",
    message: "Invitation not found",
  });

const holdOrganization = async (organizationId: SafeId<"organization">) => {
  await withAggregateLock({
    tx: requireAuthAdapterTransaction(),
    aggregate: "organization",
    id: organizationId,
    mode: "share",
  });
};

/**
 * By the database's clock, as the removal is that an invitation must be younger
 * than: the servers that write the two may disagree about the time.
 */
const sentNow = async (organizationId: SafeId<"organization">) => {
  const [clock] = await requireAuthAdapterTransaction()
    .select({
      now: sql`clock_timestamp()`.mapWith(invitation.createdAt),
    })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  return clock?.now ?? panic("The held organization is missing");
};

const recordInvitation = async (
  auditRecorderFor: AuditRecorderFor,
  change: InvitationChange,
  { id, organizationId, inviterId, role }: StoredInvitation,
) => {
  const invitedTo = brandPersistedOrganizationId(organizationId);
  await auditRecorderFor({
    organizationId: invitedTo,
    subjectUserId: brandPersistedUserId(inviterId),
  })(requireAuthAdapterTransaction(), {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: invitedTo,
    metadata: { change: `invitation-${change}`, invitationId: id, role },
  });
};

type ChangeInvitationOptions<Value> = {
  auditRecorderFor: AuditRecorderFor;
  invitationId: string;
  change: InvitationChange;
  /** Writes the invitation only while it is open; null when it is not. */
  write: (organizationId: SafeId<"organization">) => Promise<Value | null>;
};

const changeInvitation = async <Value>({
  auditRecorderFor,
  invitationId,
  change,
  write,
}: ChangeInvitationOptions<Value>): Promise<Value> => {
  const [stored] = await requireAuthAdapterTransaction()
    .select({
      id: invitation.id,
      organizationId: invitation.organizationId,
      inviterId: invitation.inviterId,
      role: invitation.role,
    })
    .from(invitation)
    .where(eq(invitation.id, invitationId))
    .limit(1);
  if (stored === undefined) {
    throw invitationNotOpen();
  }
  const organizationId = brandPersistedOrganizationId(stored.organizationId);
  await holdOrganization(organizationId);
  const written = await write(organizationId);
  if (written === null) {
    throw invitationNotOpen();
  }
  await recordInvitation(auditRecorderFor, change, stored);
  return written;
};

/** The one way an invitation makes a member; answers with their membership. */
const completeAcceptance = async (
  { auditRecorderFor, admissionRefusal }: MembershipWriteDependencies,
  { invitationId, role, admission }: Acceptance,
): Promise<string> => {
  const { organizationId, userId } = admission;
  const tx = requireAuthAdapterTransaction();
  const recordAuditEvent = auditRecorderFor({
    organizationId,
    subjectUserId: userId,
  });
  // This transaction has marked the invitation accepted, so nobody sends it
  // again meanwhile.
  const [accepted] = await tx
    .select({ invitedAt: invitation.createdAt })
    .from(invitation)
    .where(eq(invitation.id, invitationId))
    .limit(1);
  if (accepted === undefined) {
    throw invitationNotOpen();
  }
  const outcome = await admitMember(tx, {
    admission,
    route: {
      type: "invitation",
      role,
      invitedAt: accepted.invitedAt,
      recordAuditEvent,
    },
    now: new Date(),
  });
  if (outcome.status === "refused") {
    if (outcome.reason === "removed_by_administrator") {
      throw invitationNotOpen();
    }
    throw await admissionRefusal({
      tx,
      organizationId,
      reason: outcome.reason,
    });
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    metadata: {
      change: "invitation-accepted",
      invitationId,
      memberId: outcome.memberId,
      role,
      memberRole: outcome.role,
    },
  });
  return outcome.memberId;
};

type ChangeMemberRoleOptions<Value> = {
  auditRecorderFor: AuditRecorderFor;
  memberId: string;
  role: string;
  write: () => Promise<Value | null>;
};

const changeMemberRole = async <Value>({
  auditRecorderFor,
  memberId,
  role,
  write,
}: ChangeMemberRoleOptions<Value>): Promise<Value | null> => {
  const tx = requireAuthAdapterTransaction();
  const [stored] = await tx
    .select({ organizationId: member.organizationId, userId: member.userId })
    .from(member)
    .where(eq(member.id, memberId))
    .limit(1);
  if (stored === undefined) {
    return null;
  }
  const organizationId = brandPersistedOrganizationId(stored.organizationId);
  const userId = brandPersistedUserId(stored.userId);
  // The person first, as every admission: the deletion of their account holds
  // it before it takes their membership and the organizations they own.
  await withAggregateLock({
    tx,
    aggregate: "account",
    id: userId,
    mode: "share",
  });
  await holdOrganization(organizationId);
  await lockMatterCreationMembers({ tx, organizationId, userIds: [userId] });
  // Read under the row's lock: of two changes at once, each names the role it
  // really replaced.
  const [previous] = await tx
    .select({ role: member.role })
    .from(member)
    .where(eq(member.id, memberId))
    .limit(1);
  const updated = await write();
  if (previous === undefined || updated === null || previous.role === role) {
    return updated;
  }
  await auditRecorderFor({ organizationId, subjectUserId: userId })(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    metadata: {
      change: "member-role-changed",
      memberId,
      userId,
      previousRole: previous.role,
      role,
    },
  });
  return updated;
};

type MembershipWritesOptions = {
  adapter: DBTransactionAdapter;
  inTransaction: <Value>(
    write: (bound: DBTransactionAdapter) => Promise<Value>,
  ) => Promise<Value>;
  dependencies: MembershipWriteDependencies;
};

const membershipWrites = ({
  adapter,
  inTransaction,
  dependencies,
}: MembershipWritesOptions): Pick<
  DBTransactionAdapter,
  "create" | "update" | "incrementOne"
> => {
  const { auditRecorderFor } = dependencies;
  return {
    create: async <T extends Record<string, unknown>, R = T>(
      args: Parameters<typeof adapter.create<T, R>>[0],
    ): Promise<R> => {
      if (args.model === MEMBER_MODEL) {
        const acceptance = acceptanceInProgress.getStore();
        // The founder of a new organization is written with it.
        if (acceptance === undefined) {
          return await adapter.create<T, R>(args);
        }
        const memberId = await completeAcceptance(
          dependencies,
          acceptance.current ??
            panic("An invitation is accepted under its locks"),
        );
        return (
          (await adapter.findOne<R>({
            model: MEMBER_MODEL,
            where: [{ field: "id", value: memberId }],
          })) ?? panic("The accepted member is missing")
        );
      }
      if (args.model !== INVITATION_MODEL) {
        return await adapter.create<T, R>(args);
      }
      return await inTransaction(async (bound) => {
        const organizationId = args.data["organizationId"];
        if (typeof organizationId !== "string") {
          return panic("An invitation names its organization");
        }
        await holdOrganization(brandPersistedOrganizationId(organizationId));
        const created = await bound.create<T, R & StoredInvitation>({
          ...args,
          data: {
            ...args.data,
            createdAt: await sentNow(
              brandPersistedOrganizationId(organizationId),
            ),
          },
        });
        await recordInvitation(auditRecorderFor, "created", created);
        return created;
      });
    },
    update: async <T>(
      args: Parameters<typeof adapter.update<T>>[0],
    ): Promise<T | null> => {
      if (args.model === INVITATION_MODEL) {
        return await inTransaction(
          async (bound) =>
            await changeInvitation({
              auditRecorderFor,
              invitationId: idIn(args.where),
              change: "resent",
              // Sending it again is inviting again, so it counts from now.
              write: async (organizationId: SafeId<"organization">) =>
                await bound.update<T>({
                  ...args,
                  update: {
                    ...args.update,
                    createdAt: await sentNow(organizationId),
                  },
                  where: [...args.where, OPEN_INVITATION],
                }),
            }),
        );
      }
      const role: unknown = args.update["role"];
      if (args.model !== MEMBER_MODEL || typeof role !== "string") {
        return await adapter.update<T>(args);
      }
      return await inTransaction(
        async (bound) =>
          await changeMemberRole({
            auditRecorderFor,
            memberId: idIn(args.where),
            role,
            write: async () => await bound.update<T>(args),
          }),
      );
    },
    incrementOne: async <T>(
      args: Parameters<typeof adapter.incrementOne<T>>[0],
    ): Promise<T | null> => {
      const change = INVITATION_CHANGE_BY_STATUS.get(args.set?.["status"]);
      // An acceptance holds its locks already and is recorded with the
      // membership it makes.
      if (args.model !== INVITATION_MODEL || change === undefined) {
        return await adapter.incrementOne<T>(args);
      }
      return await inTransaction(
        async (bound) =>
          await changeInvitation({
            auditRecorderFor,
            invitationId: idIn(args.where),
            change,
            write: async () =>
              await bound.incrementOne<T>({
                ...args,
                where: [...args.where, OPEN_INVITATION],
              }),
          }),
      );
    },
  };
};

export const withMembershipWrites = (
  adapter: DBAdapter,
  dependencies: MembershipWriteDependencies,
): DBAdapter => ({
  ...adapter,
  ...membershipWrites({
    adapter,
    inTransaction: async (write) =>
      await withAggregateTransaction(adapter, write),
    dependencies,
  }),
  transaction: async (callback) =>
    await withAggregateTransaction(
      adapter,
      async (bound) =>
        await callback({
          ...bound,
          ...membershipWrites({
            adapter: bound,
            inTransaction: async (write) => await write(bound),
            dependencies,
          }),
        }),
    ),
});

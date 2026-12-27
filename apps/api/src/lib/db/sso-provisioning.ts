import { panic, Result, TaggedError } from "better-result";
import { and, asc, count, eq } from "drizzle-orm";

import type {
  OrganizationSsoPendingMemberSummary,
  OrganizationSsoProvisioningMode,
  SsoPendingMemberReason,
} from "@stll/api-contract/sso";
import { declareFingerprintFields } from "@stll/errors";

import {
  member,
  organizationSsoPendingMember,
  organizationSsoPolicy,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/db/audit-recording";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import { readCapped } from "@/api/lib/db/read-bounded";
import type { SsoManagementDb } from "@/api/lib/db/sso-management";
import { defineTransitions, transition } from "@/api/lib/db/transitions";
import type { TransitionTransaction } from "@/api/lib/db/transitions";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";

const MAX_PENDING_MEMBERS_PER_ORG = 200;

export const SSO_PENDING_MEMBER_TRANSITIONS = defineTransitions(
  organizationSsoPendingMember,
  {
    pending: ["approved", "rejected", "pending"],
    approved: [],
    rejected: ["pending"],
  },
  { terminal: ["approved"] },
);

export type SsoProvisioningTx = SsoManagementDb & TransitionTransaction;
const noopTransitionAudit = async () => {
  await Promise.resolve();
};

export class SsoProvisioningError extends TaggedError(
  "sso_provisioning_error",
)<{
  message: string;
  reason: "pending_not_found" | "seat_limit_reached" | "already_reviewed";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type SsoProvisioningOutcome =
  | { status: "already_member" }
  | { status: "invite_only" }
  | { status: "activated"; memberId: string }
  | { status: "pending"; pendingId: string; reason: SsoPendingMemberReason };

export const countOrganizationActiveSeats = async (
  db: Pick<SsoManagementDb, "select">,
  organizationId: SafeId<"organization">,
): Promise<number> => {
  const rows = await db
    .select({ total: count() })
    .from(member)
    .where(eq(member.organizationId, organizationId));
  return rows.at(0)?.total ?? 0;
};

/** The requests waiting longest, up to the cap; reviewing them shows the next. */
export const listOrganizationPendingSsoMembers = async (
  db: SsoManagementDb,
  organizationId: SafeId<"organization">,
) =>
  await readCapped(
    db
      .select({
        id: organizationSsoPendingMember.id,
        userId: organizationSsoPendingMember.userId,
        email: organizationSsoPendingMember.email,
        name: organizationSsoPendingMember.name,
        reason: organizationSsoPendingMember.reason,
        status: organizationSsoPendingMember.status,
        createdAt: organizationSsoPendingMember.createdAt,
      })
      .from(organizationSsoPendingMember)
      .where(
        and(
          eq(organizationSsoPendingMember.organizationId, organizationId),
          eq(organizationSsoPendingMember.status, "pending"),
        ),
      )
      .orderBy(asc(organizationSsoPendingMember.createdAt)),
    MAX_PENDING_MEMBERS_PER_ORG,
  );

type PendingSsoMemberRow = Omit<
  OrganizationSsoPendingMemberSummary,
  "createdAt"
> & { createdAt: Date };

export const toPendingMemberSummary = (
  row: PendingSsoMemberRow,
): OrganizationSsoPendingMemberSummary => ({
  id: row.id,
  userId: row.userId,
  email: row.email,
  name: row.name,
  reason: row.reason,
  status: row.status,
  createdAt: row.createdAt.toISOString(),
});

/**
 * How the organization admits a person who is not yet a member: no stored
 * policy means `invite_only`.
 */
export const readOrganizationProvisioningPolicy = async (
  db: Pick<SsoManagementDb, "select">,
  organizationId: SafeId<"organization">,
): Promise<{
  provisioningMode: OrganizationSsoProvisioningMode;
  seatLimit: number | null;
}> => {
  const policy = (
    await db
      .select({
        provisioningMode: organizationSsoPolicy.provisioningMode,
        seatLimit: organizationSsoPolicy.seatLimit,
      })
      .from(organizationSsoPolicy)
      .where(eq(organizationSsoPolicy.organizationId, organizationId))
      .limit(1)
  ).at(0);
  return {
    provisioningMode: policy?.provisioningMode ?? "invite_only",
    seatLimit: policy?.seatLimit ?? null,
  };
};

/**
 * Evaluates an organization's SSO provisioning policy when a user signs in
 * through one of the organization's SSO providers:
 *
 * - A deleted account is answered as `invite_only` in every mode.
 * - Existing members pass through untouched.
 * - `invite_only`: no membership or pending request is created.
 * - `jit_active` under `seatLimit` (or unlimited): creates an active `member` row.
 * - `admin_approval`, or `jit_active` at/over `seatLimit`: records a `pending`
 *   request in `organization_sso_pending_member` with zero workspace access.
 */
export const provisionSsoMemberOnSignIn = async (
  db: SsoManagementDb,
  {
    recordOutcome,
    ...params
  }: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    email: string;
    name?: string | null;
    ssoProviderId: string | null;
    now?: Date;
    /**
     * A caller that records the outcome itself (auto-connect's audit) does
     * so here, in the transaction that wrote it.
     */
    recordOutcome?: (
      tx: SsoProvisioningTx,
      outcome: SsoProvisioningOutcome,
    ) => Promise<void>;
  },
): Promise<SsoProvisioningOutcome> =>
  await withAggregateTransaction(db, async (tx) => {
    // The account before the organization, as account deletion locks it: the
    // deletion finds everything written here, or this finds it deleted.
    await withAggregateLock({
      tx,
      aggregate: "account",
      id: params.userId,
      mode: "share",
    });
    const account = (
      await tx
        .select({ deletedAt: user.deletedAt })
        .from(user)
        .where(eq(user.id, params.userId))
        .limit(1)
    ).at(0);
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: params.organizationId,
      mode: "update",
    });
    const outcome: SsoProvisioningOutcome =
      account?.deletedAt === null
        ? await provisionSsoMemberOnSignInLocked(tx, params)
        : { status: "invite_only" };
    await recordOutcome?.(tx, outcome);
    return outcome;
  });

const provisionSsoMemberOnSignInLocked = async (
  db: SsoProvisioningTx,
  params: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    email: string;
    name?: string | null;
    ssoProviderId: string | null;
    now?: Date;
  },
): Promise<SsoProvisioningOutcome> => {
  const existingMember = await db
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, params.organizationId),
        eq(member.userId, params.userId),
      ),
    )
    .limit(1);
  if (existingMember.length > 0) {
    return { status: "already_member" };
  }

  const { provisioningMode, seatLimit } =
    await readOrganizationProvisioningPolicy(db, params.organizationId);

  if (provisioningMode === "invite_only") {
    return { status: "invite_only" };
  }

  const activeSeats = await countOrganizationActiveSeats(
    db,
    params.organizationId,
  );
  const atSeatLimit = seatLimit !== null && activeSeats >= seatLimit;
  const now = params.now ?? new Date();

  if (provisioningMode === "jit_active" && !atSeatLimit) {
    const memberId = Bun.randomUUIDv7();
    // audit: skip - SSO sign-in lifecycle event recorded at auth boundary
    await db
      .insert(member)
      .values({
        id: memberId,
        organizationId: params.organizationId,
        userId: params.userId,
        role: "member",
        createdAt: now,
      })
      .onConflictDoNothing();
    return { status: "activated", memberId };
  }

  const reason: SsoPendingMemberReason =
    provisioningMode === "admin_approval"
      ? "admin_approval"
      : "seat_limit_reached";

  const existingRequest = await db
    .select({
      id: organizationSsoPendingMember.id,
      status: organizationSsoPendingMember.status,
    })
    .from(organizationSsoPendingMember)
    .where(
      and(
        eq(organizationSsoPendingMember.organizationId, params.organizationId),
        eq(organizationSsoPendingMember.userId, params.userId),
      ),
    )
    .limit(1);

  const existing = existingRequest.at(0);
  if (existing?.status === "approved") {
    // An approved request is settled. Whoever is no longer a member asks with
    // a new one, so a late review of the old request finds nothing to act on.
    // audit: skip - SSO sign-in lifecycle event recorded at auth boundary
    await db
      .delete(organizationSsoPendingMember)
      .where(eq(organizationSsoPendingMember.id, existing.id));
  } else if (existing !== undefined) {
    const changed = await transition({
      tx: db,
      spec: SSO_PENDING_MEMBER_TRANSITIONS,
      id: existing.id,
      options: {
        from: ["pending", "rejected"],
        to: "pending",
        set: {
          reason,
          ssoProviderId: params.ssoProviderId,
          reviewedBy: null,
          reviewedAt: null,
          updatedAt: now,
        },
      },
      recordTransitionAuditEvent: noopTransitionAudit,
    });
    if (changed.type === "stale") {
      return panic("A join request changed under the locks its writers take");
    }
    return { status: "pending", pendingId: existing.id, reason };
  }

  const pendingId = Bun.randomUUIDv7();
  // audit: skip - SSO sign-in lifecycle event recorded at auth boundary
  await db.insert(organizationSsoPendingMember).values({
    id: pendingId,
    organizationId: params.organizationId,
    userId: params.userId,
    email: params.email,
    name: params.name ?? null,
    ssoProviderId: params.ssoProviderId,
    reason,
    status: "pending",
    createdAt: now,
    updatedAt: now,
  });

  return { status: "pending", pendingId, reason };
};

export const approveOrganizationSsoPendingMember = async (
  db: SsoManagementDb,
  params: {
    organizationId: SafeId<"organization">;
    pendingId: string;
    reviewedBy: SafeId<"user">;
    recordAuditEvent: AuditRecorder;
    now?: Date;
  },
): Promise<Result<{ id: string; userId: string }, SsoProvisioningError>> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: params.organizationId,
      mode: "update",
    });
    return await approveOrganizationSsoPendingMemberLocked(tx, params);
  });

const loadPendingSsoMember = async (
  db: SsoManagementDb,
  organizationId: SafeId<"organization">,
  pendingId: string,
) => {
  const rows = await db
    .select()
    .from(organizationSsoPendingMember)
    .where(
      and(
        eq(organizationSsoPendingMember.organizationId, organizationId),
        eq(organizationSsoPendingMember.id, pendingId),
      ),
    )
    .limit(1);

  const target = rows.at(0);
  if (target === undefined) {
    return Result.err(
      new SsoProvisioningError({
        message: "Pending SSO request not found",
        reason: "pending_not_found",
      }),
    );
  }
  if (target.status !== "pending") {
    return Result.err(
      new SsoProvisioningError({
        message: "Pending SSO request has already been reviewed",
        reason: "already_reviewed",
      }),
    );
  }
  return Result.ok(target);
};

const approveOrganizationSsoPendingMemberLocked = async (
  db: SsoProvisioningTx,
  params: {
    organizationId: SafeId<"organization">;
    pendingId: string;
    reviewedBy: SafeId<"user">;
    recordAuditEvent: AuditRecorder;
    now?: Date;
  },
): Promise<Result<{ id: string; userId: string }, SsoProvisioningError>> => {
  const loaded = await loadPendingSsoMember(
    db,
    params.organizationId,
    params.pendingId,
  );
  if (loaded.isErr()) {
    return loaded;
  }
  const target = loaded.value;

  const policyRows = await db
    .select({ seatLimit: organizationSsoPolicy.seatLimit })
    .from(organizationSsoPolicy)
    .where(eq(organizationSsoPolicy.organizationId, params.organizationId))
    .limit(1);
  const seatLimit = policyRows.at(0)?.seatLimit ?? null;
  if (seatLimit !== null) {
    const activeSeats = await countOrganizationActiveSeats(
      db,
      params.organizationId,
    );
    if (activeSeats >= seatLimit) {
      return Result.err(
        new SsoProvisioningError({
          message:
            "Organization seat limit reached. Remove a member or increase the seat limit before approving.",
          reason: "seat_limit_reached",
        }),
      );
    }
  }

  const now = params.now ?? new Date();
  await db
    .insert(member)
    .values({
      id: Bun.randomUUIDv7(),
      organizationId: params.organizationId,
      userId: target.userId,
      role: "member",
      createdAt: now,
    })
    .onConflictDoNothing();

  const changed = await transition({
    tx: db,
    spec: SSO_PENDING_MEMBER_TRANSITIONS,
    id: target.id,
    options: {
      from: ["pending"],
      to: "approved",
      set: {
        reviewedBy: params.reviewedBy,
        reviewedAt: now,
        updatedAt: now,
      },
    },
    recordTransitionAuditEvent: noopTransitionAudit,
  });
  if (changed.type === "stale") {
    return Result.err(
      new SsoProvisioningError({
        message: "Pending SSO request has already been reviewed",
        reason: "already_reviewed",
      }),
    );
  }

  await params.recordAuditEvent(db, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: target.id,
    metadata: {
      setting: "sso_pending_member",
      decision: "approved",
      userId: target.userId,
    },
  });
  return Result.ok({ id: target.id, userId: target.userId });
};

export const rejectOrganizationSsoPendingMember = async (
  db: SsoManagementDb,
  params: {
    organizationId: SafeId<"organization">;
    pendingId: string;
    reviewedBy: SafeId<"user">;
    recordAuditEvent: AuditRecorder;
    now?: Date;
  },
): Promise<Result<{ id: string; userId: string }, SsoProvisioningError>> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: params.organizationId,
      mode: "update",
    });
    const loaded = await loadPendingSsoMember(
      tx,
      params.organizationId,
      params.pendingId,
    );
    if (loaded.isErr()) {
      return loaded;
    }
    const target = loaded.value;

    const now = params.now ?? new Date();
    const changed = await transition({
      tx,
      spec: SSO_PENDING_MEMBER_TRANSITIONS,
      id: target.id,
      options: {
        from: ["pending"],
        to: "rejected",
        set: {
          reviewedBy: params.reviewedBy,
          reviewedAt: now,
          updatedAt: now,
        },
      },
      recordTransitionAuditEvent: noopTransitionAudit,
    });

    if (changed.type === "stale") {
      return Result.err(
        new SsoProvisioningError({
          message: "Pending SSO request has already been reviewed",
          reason: "already_reviewed",
        }),
      );
    }

    await params.recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: target.id,
      metadata: {
        setting: "sso_pending_member",
        decision: "rejected",
        userId: target.userId,
      },
    });
    return Result.ok({ id: target.id, userId: target.userId });
  });

/**
 * Looks up the organization owning `ssoProviderRecordId` and evaluates its
 * provisioning policy for a user who just completed SSO sign-in.
 */
export const provisionSsoMemberByProviderRecord = async (
  db: SsoManagementDb,
  params: {
    ssoProviderRecordId: string;
    userId: SafeId<"user">;
    email: string;
    name?: string | null;
    now?: Date;
  },
): Promise<SsoProvisioningOutcome | null> => {
  const rows = await db
    .select({ organizationId: ssoProvider.organizationId })
    .from(ssoProvider)
    .where(eq(ssoProvider.id, params.ssoProviderRecordId))
    .limit(1);
  const orgId = rows.at(0)?.organizationId ?? null;
  if (orgId === null) {
    return null;
  }
  return await provisionSsoMemberOnSignIn(db, {
    organizationId: brandPersistedOrganizationId(orgId),
    userId: params.userId,
    email: params.email,
    name: params.name ?? null,
    ssoProviderId: params.ssoProviderRecordId,
    ...(params.now !== undefined ? { now: params.now } : {}),
  });
};

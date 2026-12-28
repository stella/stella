import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq } from "drizzle-orm";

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
import {
  admitMember,
  lockAdmission,
} from "@/api/lib/db/member-admission/admit-member";
import type {
  AdmissionRoute,
  AdmissionTx,
  LockedAdmission,
} from "@/api/lib/db/member-admission/admit-member";
import { readCapped } from "@/api/lib/db/read-bounded";
import type { SsoManagementDb } from "@/api/lib/db/sso-management";
import { defineTransitions, transition } from "@/api/lib/db/transitions";
import { isManagementRole } from "@/api/lib/permission-authorization";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";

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

const noopTransitionAudit = async () => {
  await Promise.resolve();
};

export class SsoProvisioningError extends TaggedError(
  "sso_provisioning_error",
)<{
  message: string;
  reason:
    | "pending_not_found"
    | "seat_limit_reached"
    | "member_limit_reached"
    | "provider_removed"
    | "reviewer_not_allowed"
    | "already_reviewed";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type SsoProvisioningOutcome =
  | { status: "already_member" }
  | { status: "invite_only" }
  /** The provider was removed between the sign-in and this answer. */
  | { status: "provider_removed" }
  | { status: "activated"; memberId: string }
  | { status: "pending"; pendingId: string; reason: SsoPendingMemberReason };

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
 * - A provider removed meanwhile admits nobody and leaves no request.
 * - `invite_only`: no membership or pending request is created.
 * - `jit_active` with room for one more: the person becomes a member.
 * - `admin_approval`, or `jit_active` without room: records a `pending`
 *   request in `organization_sso_pending_member` with zero workspace access.
 */
export const provisionSsoMemberOnSignIn = async (
  db: SsoManagementDb,
  {
    organizationId,
    userId,
    route,
    now,
    recordOutcome,
  }: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    route: SignInRoute;
    now?: Date;
    /**
     * A caller that records the outcome itself (auto-connect's audit) does
     * so here, in the transaction that wrote it.
     */
    recordOutcome?: (
      tx: AdmissionTx,
      outcome: SsoProvisioningOutcome,
    ) => Promise<void>;
  },
): Promise<SsoProvisioningOutcome> =>
  await withAggregateTransaction(db, async (tx) => {
    const admission = await lockAdmission(tx, {
      organizationId,
      userId,
      heldBy: { type: "account" },
    });
    const outcome = await provisionSsoMemberOnSignInLocked(tx, {
      admission,
      route,
      // After the wait for the locks, so times follow the order of the writes.
      now: now ?? new Date(),
    });
    await recordOutcome?.(tx, outcome);
    return outcome;
  });

/** The routes on which the organization's policy decides who joins. */
type SignInRoute = Extract<
  AdmissionRoute,
  { type: "company_sign_in" | "auto_connect" }
>;

type SignInAdmission = {
  admission: LockedAdmission;
  route: SignInRoute;
  now: Date;
};

const providerIdOf = (route: SignInRoute): string | null =>
  route.type === "company_sign_in" ? route.ssoProviderId : null;

const providerExists = async (
  db: AdmissionTx,
  organizationId: SafeId<"organization">,
  ssoProviderId: string,
): Promise<boolean> =>
  (
    await db
      .select({ id: ssoProvider.id })
      .from(ssoProvider)
      .where(
        and(
          eq(ssoProvider.id, ssoProviderId),
          eq(ssoProvider.organizationId, organizationId),
        ),
      )
      .limit(1)
  ).length > 0;

const provisionSsoMemberOnSignInLocked = async (
  db: AdmissionTx,
  { admission, route, now }: SignInAdmission,
): Promise<SsoProvisioningOutcome> => {
  const { organizationId, userId, account } = admission;
  if (account === null) {
    return { status: "invite_only" };
  }
  const existingMember = await db
    .select({ id: member.id })
    .from(member)
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    )
    .limit(1);
  if (existingMember.length > 0) {
    return { status: "already_member" };
  }
  if (
    route.type === "company_sign_in" &&
    !(await providerExists(db, organizationId, route.ssoProviderId))
  ) {
    return { status: "provider_removed" };
  }

  const { provisioningMode } = await readOrganizationProvisioningPolicy(
    db,
    organizationId,
  );
  switch (provisioningMode) {
    case "invite_only":
      return { status: "invite_only" };
    case "admin_approval":
      return await requestApproval(db, {
        admission,
        account,
        route,
        now,
        reason: "admin_approval",
      });
    case "jit_active": {
      const admitted = await admitMember(db, { admission, route, now });
      switch (admitted.status) {
        case "admitted":
          return { status: "activated", memberId: admitted.memberId };
        case "already_member":
          return { status: "already_member" };
        case "refused":
          return admitted.reason === "account_deleted"
            ? { status: "invite_only" }
            : await requestApproval(db, {
                admission,
                account,
                route,
                now,
                reason: "seat_limit_reached",
              });
        default:
          admitted satisfies never;
          return panic("Unhandled admission outcome");
      }
    }
    default:
      provisioningMode satisfies never;
      return panic("Unhandled provisioning mode");
  }
};

type RequestApprovalOptions = SignInAdmission & {
  account: NonNullable<LockedAdmission["account"]>;
  reason: SsoPendingMemberReason;
};

/** Leaves one open request for an administrator, or renews the one there is. */
const requestApproval = async (
  db: AdmissionTx,
  {
    admission: { organizationId, userId },
    account,
    route,
    now,
    reason,
  }: RequestApprovalOptions,
): Promise<SsoProvisioningOutcome> => {
  const existingRequest = await db
    .select({
      id: organizationSsoPendingMember.id,
      status: organizationSsoPendingMember.status,
    })
    .from(organizationSsoPendingMember)
    .where(
      and(
        eq(organizationSsoPendingMember.organizationId, organizationId),
        eq(organizationSsoPendingMember.userId, userId),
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
          requestedThrough: route.type,
          ssoProviderId: providerIdOf(route),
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
    organizationId,
    userId,
    email: account.email,
    name: account.name,
    requestedThrough: route.type,
    ssoProviderId: providerIdOf(route),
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
    // The request names the account to lock, and is read again under the lock.
    const requested = await loadPendingSsoMember(
      tx,
      params.organizationId,
      params.pendingId,
    );
    if (requested.isErr()) {
      return requested;
    }
    const admission = await lockAdmission(tx, {
      organizationId: params.organizationId,
      userId: brandPersistedUserId(requested.value.userId),
      heldBy: { type: "account" },
    });
    return await approveOrganizationSsoPendingMemberLocked(
      tx,
      admission,
      params,
    );
  });

/**
 * The reviewer as the organization's lock finds them: one who stopped being
 * an administrator since the request was authorized decides nothing.
 */
const requireReviewer = async (
  db: AdmissionTx,
  organizationId: SafeId<"organization">,
  reviewedBy: SafeId<"user">,
): Promise<Result<void, SsoProvisioningError>> => {
  const reviewer = (
    await db
      .select({ role: member.role })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, reviewedBy),
        ),
      )
      .limit(1)
  ).at(0);
  return reviewer !== undefined && isManagementRole(reviewer.role)
    ? Result.ok()
    : Result.err(
        new SsoProvisioningError({
          message: "Only an organization administrator can answer this request",
          reason: "reviewer_not_allowed",
        }),
      );
};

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
    return Result.err(requestNotFound());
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

const requestNotFound = () =>
  new SsoProvisioningError({
    message: "Pending SSO request not found",
    reason: "pending_not_found",
  });

const approveOrganizationSsoPendingMemberLocked = async (
  db: AdmissionTx,
  admission: LockedAdmission,
  params: {
    organizationId: SafeId<"organization">;
    pendingId: string;
    reviewedBy: SafeId<"user">;
    recordAuditEvent: AuditRecorder;
    now?: Date;
  },
): Promise<Result<{ id: string; userId: string }, SsoProvisioningError>> => {
  const reviewer = await requireReviewer(
    db,
    params.organizationId,
    params.reviewedBy,
  );
  if (reviewer.isErr()) {
    return Result.err(reviewer.error);
  }
  const loaded = await loadPendingSsoMember(
    db,
    params.organizationId,
    params.pendingId,
  );
  if (loaded.isErr()) {
    return loaded;
  }
  const target = loaded.value;

  // Removing a provider clears the reference to it. A request without a stored
  // route predates the column and stays approvable.
  if (
    target.requestedThrough === "company_sign_in" &&
    target.ssoProviderId === null
  ) {
    return Result.err(
      new SsoProvisioningError({
        message:
          "The sign-in provider this person used was removed. Decline the request and invite them instead.",
        reason: "provider_removed",
      }),
    );
  }

  const now = params.now ?? new Date();
  const admitted = await admitMember(db, {
    admission,
    route: { type: "approval" },
    now,
  });
  if (admitted.status === "refused") {
    switch (admitted.reason) {
      case "account_deleted":
        return Result.err(requestNotFound());
      case "seat_limit_reached":
        return Result.err(
          new SsoProvisioningError({
            message:
              "Organization seat limit reached. Remove a member or increase the seat limit before approving.",
            reason: "seat_limit_reached",
          }),
        );
      case "member_limit_reached":
        return Result.err(
          new SsoProvisioningError({
            message:
              "The organization has as many members as it can have. Remove a member before approving.",
            reason: "member_limit_reached",
          }),
        );
      default:
        admitted.reason satisfies never;
        return panic("Unhandled admission refusal");
    }
  }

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
    const reviewer = await requireReviewer(
      tx,
      params.organizationId,
      params.reviewedBy,
    );
    if (reviewer.isErr()) {
      return Result.err(reviewer.error);
    }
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
 * provisioning policy for a user who just completed SSO sign-in. The provider
 * is looked for again once the organization is held.
 */
export const provisionSsoMemberByProviderRecord = async (
  db: SsoManagementDb,
  params: { ssoProviderRecordId: string; userId: SafeId<"user"> },
): Promise<SsoProvisioningOutcome> => {
  const provider = (
    await db
      .select({ organizationId: ssoProvider.organizationId })
      .from(ssoProvider)
      .where(eq(ssoProvider.id, params.ssoProviderRecordId))
      .limit(1)
  ).at(0);
  if (provider === undefined) {
    return { status: "provider_removed" };
  }
  return await provisionSsoMemberOnSignIn(db, {
    organizationId: brandPersistedOrganizationId(provider.organizationId),
    userId: params.userId,
    route: {
      type: "company_sign_in",
      ssoProviderId: params.ssoProviderRecordId,
    },
  });
};

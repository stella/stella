import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SsoPendingMemberReason } from "@stll/api-contract/sso";

import { organizationSsoPendingMember } from "@/api/db/auth-schema";
import { admitMember } from "@/api/lib/db/member-admission/admit-member";
import type {
  AdmissionOutcome,
  AdmissionRoute,
  AdmissionTx,
  LockedAdmission,
} from "@/api/lib/db/member-admission/admit-member";
import { SSO_PENDING_MEMBER_TRANSITIONS } from "@/api/lib/db/member-admission/join-request-transitions";
import { transition } from "@/api/lib/db/transitions";

/** The request a person who cannot join by themselves leaves for an administrator. */

export const noopTransitionAudit = async () => {
  await Promise.resolve();
};

type AskingRoute = Extract<
  AdmissionRoute,
  { type: "company_sign_in" | "auto_connect" | "directory" }
>;

type RequestApprovalOptions = {
  admission: LockedAdmission;
  account: NonNullable<LockedAdmission["account"]>;
  route: AskingRoute;
  reason: SsoPendingMemberReason;
  now: Date;
};

export type JoinRequest = {
  status: "pending";
  pendingId: string;
  reason: SsoPendingMemberReason;
};

type RefusalReason = Exclude<
  Extract<AdmissionOutcome, { status: "refused" }>["reason"],
  "account_deleted"
>;

/** What the administrator has to settle for a person who was refused. */
export const requestReasonOf = (
  refusal: RefusalReason,
): SsoPendingMemberReason => {
  switch (refusal) {
    case "seat_limit_reached":
      return "seat_limit_reached";
    case "plan_limit_reached":
    case "member_limit_reached":
      return "member_limit_reached";
    case "removed_by_administrator":
      return "admin_approval";
    default:
      refusal satisfies never;
      return panic("Unhandled admission refusal");
  }
};

const providerIdOf = (route: AskingRoute): string | null =>
  route.type === "company_sign_in" ? route.ssoProviderId : null;

const readRequest = async (
  db: AdmissionTx,
  { organizationId, userId }: LockedAdmission,
) =>
  (
    await db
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
      .limit(1)
  ).at(0);

/** Leaves one open request for an administrator, or renews the one there is. */
export const requestApproval = async (
  db: AdmissionTx,
  { admission, account, route, now, reason }: RequestApprovalOptions,
): Promise<JoinRequest> => {
  const existing = await readRequest(db, admission);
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
    organizationId: admission.organizationId,
    userId: admission.userId,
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

/**
 * Adds a person the directory sent, or asks for the one an administrator
 * removed. The directory sends a person with every change to them, and nobody
 * signed in. So it asks once: a request that waits keeps the sign-in it came
 * from, and one an administrator declined stays declined.
 */
export const admitFromDirectory = async (
  db: AdmissionTx,
  {
    admission,
    connectionId,
    now,
  }: { admission: LockedAdmission; connectionId: string; now: Date },
): Promise<AdmissionOutcome> => {
  const route = { type: "directory", connectionId } as const;
  const outcome = await admitMember(db, { admission, route, now });
  if (
    outcome.status !== "refused" ||
    outcome.reason !== "removed_by_administrator"
  ) {
    return outcome;
  }
  const existing = await readRequest(db, admission);
  if (existing === undefined || existing.status === "approved") {
    await requestApproval(db, {
      admission,
      account:
        admission.account ??
        panic("A deleted account is refused for being deleted"),
      route,
      reason: requestReasonOf(outcome.reason),
      now,
    });
  }
  return outcome;
};

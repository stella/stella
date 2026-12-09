import { Result, TaggedError } from "better-result";
import { and, asc, count, eq } from "drizzle-orm";

// The constants come from the contract: the owner connection's import graph,
// which background workers share, stays clear of request-bound auditing.
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import {
  AUTO_CONNECT_SETTINGS_REFUSAL_CODE,
  MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION,
} from "@stll/api-contract/auto-connect";
import type {
  AutoConnectSettingsRefusalCode,
  OrganizationAutoConnectIssuer,
  OrganizationAutoConnectSettings,
} from "@stll/api-contract/auto-connect";
import { declareFingerprintFields } from "@stll/errors";

import { member, organizationTrustedIssuer, user } from "@/api/db/auth-schema";
import type { RootDatabase } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";

/**
 * The auto-connect issuers an organization trusts: listing, trusting and
 * removing them for its administrators, and resolving an assertion's issuer
 * to the one organization that trusts it for the token endpoint.
 */

export class AutoConnectIssuerError extends TaggedError(
  "auto_connect_issuer_error",
)<{
  message: string;
  reason: AutoConnectSettingsRefusalCode;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type TrustedIssuerDb = Pick<
  RootDatabase,
  "select" | "insert" | "delete" | "execute" | "transaction"
>;

// `createdByName`: the administrator who added an issuer, while they remain
// a member of the organization that trusts it (joined through membership).
const issuerColumns = {
  id: organizationTrustedIssuer.id,
  issuer: organizationTrustedIssuer.issuer,
  createdAt: organizationTrustedIssuer.createdAt,
  createdByName: user.name,
};

const toSummary = (row: {
  id: string;
  issuer: string;
  createdAt: Date;
  createdByName: string | null;
}): OrganizationAutoConnectIssuer => ({
  id: row.id,
  issuer: row.issuer,
  createdAt: row.createdAt.toISOString(),
  createdByName: row.createdByName,
});

/**
 * The settings page's view: the tenant ID an administrator enters in Claude
 * (the organization's id, which assertions carry back as `aud_tenant`) and
 * every issuer the organization trusts, oldest first. The list is bounded by
 * `MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION`, which every insert holds.
 */
export const readOrganizationAutoConnectSettings = async (
  db: Pick<TrustedIssuerDb, "select">,
  organizationId: SafeId<"organization">,
): Promise<OrganizationAutoConnectSettings> => {
  const rows = await db
    .select(issuerColumns)
    .from(organizationTrustedIssuer)
    .leftJoin(
      member,
      and(
        eq(member.userId, organizationTrustedIssuer.createdBy),
        eq(member.organizationId, organizationTrustedIssuer.organizationId),
      ),
    )
    .leftJoin(user, eq(user.id, member.userId))
    .where(eq(organizationTrustedIssuer.organizationId, organizationId))
    .orderBy(asc(organizationTrustedIssuer.createdAt))
    .limit(MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION);
  return { tenantId: organizationId, issuers: rows.map(toSummary) };
};

const issuerInUse = () =>
  Result.err(
    new AutoConnectIssuerError({
      message:
        "Another stella organization already trusts this issuer. Check that you copied the issuer of your own Claude organization.",
      reason: AUTO_CONNECT_SETTINGS_REFUSAL_CODE.issuerInUse,
    }),
  );

type TrustIssuerParams = {
  organizationId: SafeId<"organization">;
  /** Already canonical (`canonicalAutoConnectIssuer`). */
  issuer: string;
  actorUserId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

/**
 * Trust `issuer` for the organization. Trusting an issuer the organization
 * already trusts answers with that row and records nothing, so a resent
 * request converges. An issuer another organization trusts is refused: an
 * assertion names its organization by its issuer alone. Serialized on the
 * organization, so the per-organization limit holds under concurrent adds;
 * the unique issuer index decides a race between two organizations.
 */
export const trustOrganizationIssuer = async (
  db: TrustedIssuerDb,
  { organizationId, issuer, actorUserId, recordAuditEvent }: TrustIssuerParams,
): Promise<Result<OrganizationAutoConnectIssuer, AutoConnectIssuerError>> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: organizationId,
      mode: "no key update",
    });
    const existing = (
      await tx
        .select({
          ...issuerColumns,
          organizationId: organizationTrustedIssuer.organizationId,
        })
        .from(organizationTrustedIssuer)
        .leftJoin(
          member,
          and(
            eq(member.userId, organizationTrustedIssuer.createdBy),
            eq(member.organizationId, organizationTrustedIssuer.organizationId),
          ),
        )
        .leftJoin(user, eq(user.id, member.userId))
        .where(eq(organizationTrustedIssuer.issuer, issuer))
        .limit(1)
    ).at(0);
    if (existing !== undefined) {
      return existing.organizationId === organizationId
        ? Result.ok(toSummary(existing))
        : issuerInUse();
    }
    const trusted =
      (
        await tx
          .select({ total: count() })
          .from(organizationTrustedIssuer)
          .where(eq(organizationTrustedIssuer.organizationId, organizationId))
      ).at(0)?.total ?? 0;
    if (trusted >= MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION) {
      return Result.err(
        new AutoConnectIssuerError({
          message: `An organization can trust up to ${String(MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION)} Claude organizations. Remove one you no longer use, then add this one.`,
          reason: AUTO_CONNECT_SETTINGS_REFUSAL_CODE.issuerLimitReached,
        }),
      );
    }
    const inserted = (
      await tx
        .insert(organizationTrustedIssuer)
        .values({
          id: Bun.randomUUIDv7(),
          organizationId,
          issuer,
          createdBy: actorUserId,
        })
        .onConflictDoNothing({ target: organizationTrustedIssuer.issuer })
        .returning({
          id: organizationTrustedIssuer.id,
          issuer: organizationTrustedIssuer.issuer,
          createdAt: organizationTrustedIssuer.createdAt,
        })
    ).at(0);
    if (inserted === undefined) {
      // Another organization trusted it between the read and the insert;
      // this organization's own adds are serialized by the lock above.
      return issuerInUse();
    }
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.AUTO_CONNECT_ISSUER_TRUSTED,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
      changes: {
        issuer: { old: null, new: inserted.issuer },
      },
      metadata: {
        setting: "auto_connect",
        issuerId: inserted.id,
        issuer: inserted.issuer,
      },
    });
    const actorName = (
      await tx
        .select({ name: user.name })
        .from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(
          and(
            eq(member.userId, actorUserId),
            eq(member.organizationId, organizationId),
          ),
        )
        .limit(1)
    ).at(0)?.name;
    return Result.ok(
      toSummary({ ...inserted, createdByName: actorName ?? null }),
    );
  });

type RemoveIssuerParams = {
  organizationId: SafeId<"organization">;
  issuerId: string;
  recordAuditEvent: AuditRecorder;
};

/**
 * Stop trusting one of the organization's issuers. Claude's next assertion
 * from it is refused; tokens already issued run out within their lifetime.
 */
export const removeOrganizationIssuer = async (
  db: TrustedIssuerDb,
  { organizationId, issuerId, recordAuditEvent }: RemoveIssuerParams,
): Promise<Result<{ id: string; issuer: string }, AutoConnectIssuerError>> =>
  await withAggregateTransaction(db, async (tx) => {
    // audit: recorded below in the same transaction as the removal
    const removed = (
      await tx
        .delete(organizationTrustedIssuer)
        .where(
          and(
            eq(organizationTrustedIssuer.organizationId, organizationId),
            eq(organizationTrustedIssuer.id, issuerId),
          ),
        )
        .returning({
          id: organizationTrustedIssuer.id,
          issuer: organizationTrustedIssuer.issuer,
        })
    ).at(0);
    if (removed === undefined) {
      return Result.err(
        new AutoConnectIssuerError({
          message:
            "This issuer is not trusted by your organization. Reload the page to see the current list.",
          reason: AUTO_CONNECT_SETTINGS_REFUSAL_CODE.issuerNotFound,
        }),
      );
    }
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.AUTO_CONNECT_ISSUER_REMOVED,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
      changes: {
        issuer: { old: removed.issuer, new: null },
      },
      metadata: {
        setting: "auto_connect",
        issuerId: removed.id,
        issuer: removed.issuer,
      },
    });
    return Result.ok(removed);
  });

/**
 * The one organization that trusts `issuer`, compared as the exact string.
 * `undefined`: no organization does, and the assertion is refused.
 */
export const findTrustedIssuerOrganization = async (
  db: Pick<TrustedIssuerDb, "select">,
  issuer: string,
): Promise<SafeId<"organization"> | undefined> => {
  const row = (
    await db
      .select({ organizationId: organizationTrustedIssuer.organizationId })
      .from(organizationTrustedIssuer)
      .where(eq(organizationTrustedIssuer.issuer, issuer))
      .limit(1)
  ).at(0);
  return row === undefined
    ? undefined
    : brandPersistedOrganizationId(row.organizationId);
};

/**
 * The audit of one auto-connect token: which issuer vouched for the member
 * and which client received the token. Written before the token is
 * answered, so no token leaves without its record.
 */
export const recordAutoConnectTokenIssue = async (
  db: Pick<TrustedIssuerDb, "transaction">,
  {
    organizationId,
    issuer,
    clientId,
    recordAuditEvent,
  }: {
    organizationId: SafeId<"organization">;
    issuer: string;
    clientId: string;
    recordAuditEvent: AuditRecorder;
  },
): Promise<void> =>
  await withAggregateTransaction(db, async (tx) => {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.AUTO_CONNECT_TOKEN_ISSUED,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
      metadata: { setting: "auto_connect", issuer, clientId },
    });
  });

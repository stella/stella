import { panic, Result, TaggedError } from "better-result";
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
import { readBounded } from "@/api/lib/db/read-bounded";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";

/**
 * The auto-connect issuers an organization trusts: listing, trusting and
 * removing them for its administrators, and resolving an assertion's issuer
 * and tenant to the organization's trust for the token endpoint. Trust is
 * per organization: several organizations may trust one issuer, and an
 * assertion names its organization by its tenant, so no organization can
 * claim an issuer away from another or learn that another trusts it.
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
  const read = await readBounded(
    db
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
      .orderBy(asc(organizationTrustedIssuer.createdAt)),
    MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION,
  );
  // Every insert holds the cap under the organization's lock; a longer list
  // means the store itself is broken.
  const rows =
    read.type === "complete"
      ? read.rows
      : panic("Trusted issuers exceed the per-organization cap", {
          organizationId,
          cap: read.cap,
        });
  return { tenantId: organizationId, issuers: rows.map(toSummary) };
};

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
 * request converges. Whether another organization trusts it is never read.
 * Serialized on the organization, so the per-organization limit holds under
 * concurrent adds.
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
        .where(
          and(
            eq(organizationTrustedIssuer.organizationId, organizationId),
            eq(organizationTrustedIssuer.issuer, issuer),
          ),
        )
        .limit(1)
    ).at(0);
    if (existing !== undefined) {
      return Result.ok(toSummary(existing));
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
    // The organization's own adds are serialized by the lock above, so the
    // read just made decides; the unique index only backs it.
    const inserted =
      (
        await tx
          .insert(organizationTrustedIssuer)
          .values({
            id: Bun.randomUUIDv7(),
            organizationId,
            issuer,
            createdBy: actorUserId,
          })
          .returning({
            id: organizationTrustedIssuer.id,
            issuer: organizationTrustedIssuer.issuer,
            createdAt: organizationTrustedIssuer.createdAt,
          })
      ).at(0) ?? panic("An insert returns its row.");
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

/** An organization's trust in one issuer, as the token endpoint reads it. */
export type TrustedIssuerRow = {
  id: string;
  organizationId: SafeId<"organization">;
};

/**
 * The trust of the organization `tenant` names in `issuer`, both compared
 * as exact strings. The tenant is read from the assertion before its
 * signature is checked, so it only picks the row; the token endpoint
 * compares the verified `aud_tenant` with the row's organization again.
 * `undefined`: that organization does not trust the issuer, and the
 * assertion is refused.
 */
export const findOrganizationTrustedIssuer = async (
  db: Pick<TrustedIssuerDb, "select">,
  { issuer, tenant }: { issuer: string; tenant: string },
): Promise<TrustedIssuerRow | undefined> => {
  const row = (
    await db
      .select({
        id: organizationTrustedIssuer.id,
        organizationId: organizationTrustedIssuer.organizationId,
      })
      .from(organizationTrustedIssuer)
      .where(
        and(
          eq(organizationTrustedIssuer.organizationId, tenant),
          eq(organizationTrustedIssuer.issuer, issuer),
        ),
      )
      .limit(1)
  ).at(0);
  return row === undefined
    ? undefined
    : {
        id: row.id,
        organizationId: brandPersistedOrganizationId(row.organizationId),
      };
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

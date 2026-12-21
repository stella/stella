import { and, isNull, or, sql } from "drizzle-orm";
import type { AnyColumn } from "drizzle-orm";

import { session } from "@/api/db/auth-schema";
import { SESSION_ABSOLUTE_AGE_SECONDS } from "@/api/env-session";
import { accountAllowsAccess } from "@/api/lib/db/account-access-predicate";

export const SESSION_ABSOLUTE_AGE_MS = SESSION_ABSOLUTE_AGE_SECONDS * 1000;
// A web-link handoff session ends after this long without a request.
const SESSION_IDLE_AGE_MS = 60 * 60 * 1000;

// SQL and adapter reads derive the same expiry and creation cutoffs.
export const liveSessionAdapterWhere = (now: Date) =>
  [
    { field: "expiresAt", operator: "gt", value: now },
    {
      field: "createdAt",
      operator: "gt",
      value: new Date(now.getTime() - SESSION_ABSOLUTE_AGE_MS),
    },
  ] as const;

/** The session columns liveness reads, of the table or of an alias of it. */
export type SessionLivenessColumns = Readonly<
  Record<
    | "userId"
    | "expiresAt"
    | "createdAt"
    | "lastSeenAt"
    | "handoffAbsoluteExpiresAt"
    | "originConsentId",
    AnyColumn
  >
>;

export const liveSessionPredicate = (
  now: Date,
  table: SessionLivenessColumns = session,
) =>
  and(
    accountAllowsAccess(table),
    ...liveSessionAdapterWhere(now).map(
      ({ field, value }) => sql`${table[field]} > ${value}::timestamptz`,
    ),
    // A startup expiration ends at lastSeenAt; earlier requests cannot reopen it.
    or(
      isNull(table.lastSeenAt),
      sql`${table.expiresAt} > ${table.lastSeenAt}::timestamptz`,
    ),
    or(
      isNull(table.handoffAbsoluteExpiresAt),
      sql`${table.handoffAbsoluteExpiresAt} > ${now}::timestamptz`,
    ),
    or(
      isNull(table.originConsentId),
      sql`COALESCE(${table.lastSeenAt}, ${table.createdAt}) > ${new Date(now.getTime() - SESSION_IDLE_AGE_MS)}::timestamptz`,
    ),
  );

import { isNull, or, sql } from "drizzle-orm";
import type { AnyColumn } from "drizzle-orm";

import { session } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import { SESSION_ABSOLUTE_AGE_SECONDS } from "@/api/env-session";
import { accountAllowsAccess } from "@/api/lib/db/account-access-predicate";
import { SYNTHETIC_SESSION_PREFIX } from "@/api/lib/synthetic-principal/constants";

const ADMINISTRATOR_SIGN_IN_WINDOW_MS = 5 * 60_000;

// Refresh and activity timestamps move during normal use. Only the original
// creation time of a direct sign-in can satisfy an administrative step-up.
export const hasRecentAdministratorSignIn = (
  current: {
    id: string;
    createdAt: Date;
    originConsentId?: string | null | undefined;
  },
  now: Date,
) => {
  const age = now.getTime() - current.createdAt.getTime();
  return (
    (current.originConsentId === null ||
      current.originConsentId === undefined) &&
    !current.id.startsWith(SYNTHETIC_SESSION_PREFIX) &&
    age >= 0 &&
    age < ADMINISTRATOR_SIGN_IN_WINDOW_MS
  );
};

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

const liveSessionRowConditions = (now: Date, table: SessionLivenessColumns) => [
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
];

export const liveSessionPredicate = (
  now: Date,
  table: SessionLivenessColumns = session,
) =>
  allOf([accountAllowsAccess(table), ...liveSessionRowConditions(now, table)]);

/**
 * {@link liveSessionPredicate} for a statement that already joins the account
 * and refuses a paused one: the session row's own conditions.
 */
export const liveSessionRowPredicate = (now: Date) =>
  allOf(liveSessionRowConditions(now, session));

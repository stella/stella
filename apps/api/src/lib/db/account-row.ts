import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgSelect } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { isUiLocale } from "@stll/locales";
import type { UiLocale } from "@stll/locales";

import { account, member, user } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/types";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateRowQuery,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  ACCOUNT_EMAIL_UNDELIVERABLE_REASONS,
  type AccountEmailUndeliverableReason,
} from "@/api/lib/email/deliverability-contract";
import {
  emailColumnMatches,
  type NormalizedEmail,
} from "@/api/lib/email/normalized-email";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  parseNotificationOverrides,
  serializeNotificationOverrides,
} from "@/api/lib/notifications/notification-preferences";
import type { NotificationOverrides } from "@/api/lib/notifications/notification-preferences";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

// Account-level access to the auth `user` row.
//
// Every query here is keyed by the one account it acts for: the caller's own
// session user id, the email an OTP or sign-in request names before any
// organization context exists, or the address a mail provider's delivery
// event names. Membership reads are likewise filtered by the
// caller's user id and return no organization row data. This module is listed
// in the user-query lint rule's `allowedFiles` for these account-scoped reads.

const DELETED_ACCOUNT_DISPLAY_NAME = "Deleted account";

const ACCOUNT_PROFILE_PROJECTION = {
  id: user.id,
  name: user.name,
  email: user.email,
  emailVerified: user.emailVerified,
  image: user.image,
  timezoneId: user.timezoneId,
  preferredName: user.preferredName,
  wordEditShortcut: user.wordEditShortcut,
  userShortcuts: user.userShortcuts,
  guideProgress: user.guideProgress,
  detectedCountry: user.detectedCountry,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
} as const;

/**
 * Whether chat may use this person's memory (`user.memory_in_answers`): read
 * memories into answers, save new ones and mark what they write for
 * suggestions. An account the caller cannot see reads as off.
 */
export const memoryInAnswersSql = (userId: SafeId<"user">): SQL<boolean> =>
  sql<boolean>`coalesce((select ${user.memoryInAnswers} from ${user} where ${user.id} = ${userId}), false)`;

/** `memoryInAnswersSql` read on its own. */
export const readMemoryInAnswers = async (
  database: Pick<Transaction, "select">,
  userId: SafeId<"user">,
): Promise<boolean> => {
  const rows = await database
    .select({ enabled: user.memoryInAnswers })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return rows.at(0)?.enabled === true;
};

/** Reads only one account's profile through the account-row owner. */
export const readAccountProfileForExport = async (
  database: Pick<typeof rootDb, "select">,
  userId: SafeId<"user">,
) => {
  const rows = await database
    .select(ACCOUNT_PROFILE_PROJECTION)
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return rows.at(0);
};

export const ACCOUNT_MEMBERSHIP_PAGE_SIZE = 100;

const ACCOUNT_MEMBERSHIP_PROJECTION = {
  id: member.id,
  organizationId: member.organizationId,
  role: member.role,
  createdAt: member.createdAt,
};

type AccountMembershipPageOptions = {
  userId: SafeId<"user">;
  after?: string;
};

const accountMembershipPageQuery = <T extends PgSelect>(
  query: T,
  { userId, after }: AccountMembershipPageOptions,
) =>
  query
    .where(
      and(
        eq(member.userId, userId),
        after === undefined ? undefined : gt(member.id, after),
      ),
    )
    .orderBy(asc(member.id))
    .limit(ACCOUNT_MEMBERSHIP_PAGE_SIZE);

type ListAccountMembershipPageOptions = AccountMembershipPageOptions & {
  database: Pick<typeof rootDb, "select">;
};

/** Reads this account's memberships on the caller's required connection. */
export const listAccountMembershipPage = async ({
  database,
  ...scope
}: ListAccountMembershipPageOptions) =>
  await accountMembershipPageQuery(
    database.select(ACCOUNT_MEMBERSHIP_PROJECTION).from(member).$dynamic(),
    scope,
  );

/** Committed account updates fan out to the account's actual memberships. */
export const readAccountMembershipPage = async (
  scope: AccountMembershipPageOptions,
) =>
  await accountMembershipPageQuery(
    rootDb.select(ACCOUNT_MEMBERSHIP_PROJECTION).from(member).$dynamic(),
    scope,
  );

/** The caller's own email and two-factor enrollment, by their user id. */
export const readAccountEmailAndTwoFactor = async (
  userId: SafeId<"user">,
): Promise<{ email: string; twoFactorEnabled: boolean } | undefined> => {
  const rows = await rootDb
    .select({ email: user.email, twoFactorEnabled: user.twoFactorEnabled })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return rows.at(0);
};

/** The caller's own email, by their user id. */
export const readAccountEmail = async (
  userId: SafeId<"user">,
): Promise<string | undefined> => {
  const rows = await rootDb
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return rows.at(0)?.email;
};

/** Whether the user still has a linked account at `providerId`. */
export const hasAccountForProvider = async (
  userId: SafeId<"user">,
  providerId: string,
): Promise<boolean> => {
  const rows = await rootDb
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, providerId)))
    .limit(1);
  return rows.length > 0;
};

/** Whether the caller can sign in with a password of their own. */
export const hasCredentialAccount = async (
  userId: SafeId<"user">,
): Promise<boolean> => await hasAccountForProvider(userId, "credential");

/** Sign-in policy and email delivery share one pre-session account read. */
export const findSignInAccountByEmail = async (email: string) => {
  const rows = await rootDb
    .select({ id: user.id, locale: user.locale })
    .from(user)
    .where(eq(user.email, email))
    .limit(1);
  return rows.at(0);
};

/** The id of the account registered under `email`, if one exists. */
export const findAccountIdByEmail = async (
  email: string,
): Promise<string | undefined> => (await findSignInAccountByEmail(email))?.id;

/**
 * The account an address names and whether it confirmed that address,
 * matched however the stored address is cased, as every address lookup that
 * decides who an address belongs to matches it.
 */
export const findAccountByAddress = async (
  email: NormalizedEmail,
): Promise<{ id: SafeId<"user">; emailVerified: boolean } | undefined> => {
  const row = (
    await rootDb
      .select({ id: user.id, emailVerified: user.emailVerified })
      .from(user)
      .where(emailColumnMatches(user.email, email))
      .limit(1)
  ).at(0);
  return row === undefined
    ? undefined
    : { id: brandPersistedUserId(row.id), emailVerified: row.emailVerified };
};

/** Locks the account row registered under `email` for this transaction. */
export const lockAccountRowByEmail = async (
  tx: Transaction,
  email: string,
): Promise<void> => {
  await tx
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, email))
    .for("update");
};

/** Locks the caller's own account row for this transaction. */
export const lockAccountRow = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<void> => {
  // Drain membership-locked writers before erasure without blocking their
  // foreign-key KEY SHARE locks. The account's key is retained on deletion.
  await withAggregateRowQuery({
    tx,
    aggregate: "account",
    id: userId,
    mode: "no key update",
    select: (lockedTx) => lockedTx.select({ id: user.id }).from(user),
  });
};

/**
 * Shares the account row while issuing a durable credential. Access recovery
 * takes {@link lockAccountRow}, which conflicts with this mode, so issuance and
 * recovery serialize while concurrent issuers do not block each other.
 */
export const shareAccountRow = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<void> => {
  await withAggregateRowQuery({
    tx,
    aggregate: "account",
    id: userId,
    mode: "share",
    select: (lockedTx) => lockedTx.select({ id: user.id }).from(user),
  });
};

/** {@link shareAccountRow}, with the address the row holds under the lock. */
export const shareAccountAddress = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<{ email: string; emailVerified: boolean } | undefined> => {
  const result = await withAggregateRowQuery({
    tx,
    aggregate: "account",
    id: userId,
    mode: "share",
    select: (lockedTx) =>
      lockedTx
        .select({
          id: user.id,
          email: user.email,
          emailVerified: user.emailVerified,
        })
        .from(user),
  });
  return result.rows.at(0);
};

export const readAccountAccess = async (
  db: Pick<Transaction, "select">,
  userId: SafeId<"user">,
) => {
  const [row] = await db
    .select({ pauseId: user.accessPauseId })
    .from(user)
    .where(and(eq(user.id, userId), isNull(user.deletedAt)))
    .limit(1);
  return row;
};

type AccountAccessChange = {
  userId: SafeId<"user">;
  caseId: string;
} & ({ action: "pause" } | { action: "resume"; pauseId: string });

/** The case reference joins the account receipt to the operator's private decision. */
export const changeAccountAccess = async (
  tx: Transaction,
  change: AccountAccessChange,
) => {
  const { userId, caseId } = change;
  await lockAccountRow(tx, userId);
  const current = await readAccountAccess(tx, userId);
  if (!current) {
    return { status: "missing" } as const;
  }
  if (change.action === "pause" && current.pauseId !== null) {
    return { status: "already-paused", pauseId: current.pauseId } as const;
  }
  if (change.action === "resume" && change.pauseId !== current.pauseId) {
    return { status: "stale" } as const;
  }
  const pauseId =
    change.action === "pause" ? Bun.randomUUIDv7() : change.pauseId;
  await tx
    .update(user)
    .set({ accessPauseId: change.action === "pause" ? pauseId : null })
    .where(eq(user.id, userId));
  await createBackgroundAuditRecorder({ account: { userId } })(tx, {
    type:
      change.action === "pause"
        ? "account.access.paused"
        : "account.access.resumed",
    resourceId: [pauseId, caseId].join(":"),
  });
  return {
    status: change.action === "pause" ? "paused" : "resumed",
    pauseId,
  } as const;
};

/** Share the erasure lock before starting or completing account-owned work. */
export const lockActiveAccountRow = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<void> => {
  const result = await withAggregateRowQuery({
    tx,
    aggregate: "account",
    id: userId,
    mode: "no key update",
    select: (lockedTx) =>
      lockedTx
        .select({
          id: user.id,
          deletedAt: user.deletedAt,
          accessPauseId: user.accessPauseId,
        })
        .from(user),
  });
  const row = result.rows.at(0);
  const isActive = row?.deletedAt === null && row.accessPauseId === null;
  if (!isActive) {
    abortTransaction(
      new HandlerError({
        status: 404,
        code: "account_export_account_missing",
        message: "Account not found.",
      }),
    );
  }
};

type AccountRowField = keyof typeof user.$inferSelect;

/**
 * What erasing an account does to each column of its row: `written` columns
 * are replaced, `kept` ones stay for attribution or are not about the person.
 * Every column is listed, so a new one has to be classified here and cannot
 * keep personal data by omission.
 */
const ACCOUNT_ROW_ERASURE = {
  id: "kept",
  name: "written",
  email: "written",
  emailVerified: "written",
  image: "written",
  locale: "kept",
  timezoneId: "kept",
  preferredName: "written",
  readerAnswerLanguage: "kept",
  memoryInAnswers: "kept",
  checkCitationsWhileWriting: "kept",
  wordEditShortcut: "written",
  userShortcuts: "written",
  guideProgress: "written",
  detectedCountry: "written",
  twoFactorEnabled: "kept",
  notificationOverrides: "kept",
  emailUndeliverableAddress: "written",
  emailUndeliverableReason: "written",
  emailUndeliverableAt: "written",
  accessPauseId: "written",
  deletedAt: "written",
  createdAt: "kept",
  updatedAt: "kept",
} as const satisfies Record<AccountRowField, "kept" | "written">;

type WrittenAccountRowField = {
  [
    Field in AccountRowField
  ]: (typeof ACCOUNT_ROW_ERASURE)[Field] extends "written" ? Field : never;
}[AccountRowField];

/**
 * Marks the caller's own account deleted and releases its private contact and
 * login fields. The row stays for attribution in collaborative records.
 */
export const anonymizeDeletedAccountRow = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<void> => {
  await tx
    .update(user)
    .set({
      email: `deleted-${userId}@stella.placeholder`,
      emailVerified: false,
      image: null,
      name: DELETED_ACCOUNT_DISPLAY_NAME,
      preferredName: null,
      wordEditShortcut: null,
      userShortcuts: null,
      guideProgress: null,
      detectedCountry: null,
      emailUndeliverableAddress: null,
      emailUndeliverableReason: null,
      emailUndeliverableAt: null,
      accessPauseId: null,
      deletedAt: new Date(),
    } satisfies Record<WrittenAccountRowField, unknown>)
    .where(eq(user.id, userId));
};

/** Whether the account's deletion has run: `anonymizeDeletedAccountRow`. */
export const isAccountDeleted = async (
  tx: Pick<Transaction, "select">,
  userId: SafeId<"user">,
): Promise<boolean> => {
  const deleted = await tx
    .select({ id: user.id })
    .from(user)
    .where(and(eq(user.id, userId), isNotNull(user.deletedAt)));
  return deleted.length > 0;
};

type MarkAccountEmailsUndeliverableOptions = {
  database: Pick<typeof rootDb, "update">;
  emails: readonly NormalizedEmail[];
  reason: AccountEmailUndeliverableReason;
  at: Date;
};

/**
 * Records the mail provider's refusal of addresses on the accounts that use
 * them, in one statement. The first refusal's reason and time stand while an
 * account keeps that address; an address no account uses changes nothing.
 * Returns how many accounts were marked.
 */
export const markAccountEmailsUndeliverable = async ({
  database,
  emails,
  reason,
  at,
}: MarkAccountEmailsUndeliverableOptions): Promise<number> => {
  if (emails.length === 0) {
    return 0;
  }
  const marked = await database
    .update(user)
    .set({
      emailUndeliverableAddress: sql`${user.email}`,
      emailUndeliverableReason: reason,
      emailUndeliverableAt: at,
    })
    .where(
      and(
        inArray(user.email, [...emails]),
        or(
          isNull(user.emailUndeliverableAddress),
          ne(user.emailUndeliverableAddress, user.email),
        ),
      ),
    )
    .returning({ id: user.id });
  return marked.length;
};

const undeliverableReasonSchema = v.picklist(
  ACCOUNT_EMAIL_UNDELIVERABLE_REASONS,
);

/**
 * Why mail to the account at this address cannot be delivered, or undefined
 * when it can. A refusal recorded for an earlier address no longer applies.
 */
export const readAccountEmailUndeliverable = async (
  database: Pick<typeof rootDb, "select">,
  email: NormalizedEmail,
): Promise<
  { userId: string; reason: AccountEmailUndeliverableReason } | undefined
> => {
  const rows = await database
    .select({ id: user.id, reason: user.emailUndeliverableReason })
    .from(user)
    .where(
      and(eq(user.email, email), eq(user.emailUndeliverableAddress, email)),
    )
    .limit(1);
  const row = rows.at(0);
  if (row === undefined) {
    return undefined;
  }
  return {
    userId: row.id,
    reason: v.parse(undeliverableReasonSchema, row.reason),
  };
};

/**
 * The language this person's reader answers are written in when the request
 * names none (`user.reader_answer_language`). Undefined when they chose the
 * document's language, never chose, or the stored value is not a UI locale.
 */
export const readReaderAnswerLocale = async (
  database: Pick<Transaction, "select">,
  userId: SafeId<"user">,
): Promise<UiLocale | undefined> => {
  const rows = await database
    .select({ readerAnswerLanguage: user.readerAnswerLanguage })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  const stored: unknown = rows.at(0)?.readerAnswerLanguage;
  return isUiLocale(stored) ? stored : undefined;
};

/**
 * The language stella speaks to this person. Undefined when they never chose
 * one, or the stored value is not a UI locale.
 */
export const readAccountLocale = async (
  database: Pick<Transaction, "select">,
  userId: SafeId<"user">,
): Promise<UiLocale | undefined> => {
  const rows = await database
    .select({ locale: user.locale })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  const stored: unknown = rows.at(0)?.locale;
  return isUiLocale(stored) ? stored : undefined;
};

/** Where one person's notification emails go, and what they take. */
export type NotificationEmailAccount = {
  email: string;
  /** Whether they proved they own the address; an unproven one gets no email. */
  emailVerified: boolean;
  /** Their UI language; undefined until they pick one. */
  locale: UiLocale | undefined;
  notificationOverrides: NotificationOverrides;
};

/**
 * One person's address, whether it is verified, their language and
 * notification preferences, read live so a channel turned off a moment ago
 * holds for the next email. A deleted account takes none.
 */
export const readNotificationEmailAccount = async (
  database: Pick<Transaction, "select">,
  userId: SafeId<"user">,
): Promise<NotificationEmailAccount | undefined> => {
  const rows = await database
    .select({
      email: user.email,
      emailVerified: user.emailVerified,
      locale: user.locale,
      notificationOverrides: user.notificationOverrides,
    })
    .from(user)
    .where(and(eq(user.id, userId), isNull(user.deletedAt)))
    .limit(1);
  const row = rows.at(0);
  if (row === undefined) {
    return undefined;
  }
  const locale: unknown = row.locale;
  return {
    email: row.email,
    emailVerified: row.emailVerified,
    locale: isUiLocale(locale) ? locale : undefined,
    notificationOverrides: parseNotificationOverrides(
      row.notificationOverrides,
    ),
  };
};

/**
 * The notification preferences of each of `userIds`, keyed by user id. Read
 * in the transaction that files their notifications, so the row security
 * that admits the write decides what can be read; an account it cannot see
 * reads as the defaults.
 */
export const readNotificationOverrides = async (
  database: Pick<Transaction, "select">,
  userIds: readonly SafeId<"user">[],
): Promise<ReadonlyMap<string, NotificationOverrides>> => {
  if (userIds.length === 0) {
    return new Map();
  }
  const rows = await database
    .select({
      id: user.id,
      notificationOverrides: user.notificationOverrides,
    })
    .from(user)
    .where(inArray(user.id, [...new Set(userIds)]));
  return new Map(
    rows.map((row) => [
      row.id,
      parseNotificationOverrides(row.notificationOverrides),
    ]),
  );
};

/**
 * Changes one person's notification preferences under their account row
 * lock, so two changes at once both land. Returns the stored preferences, or
 * null when the account does not exist or was deleted.
 */
export const writeNotificationOverrides = async (
  database: Pick<typeof rootDb, "transaction">,
  userId: SafeId<"user">,
  change: (current: NotificationOverrides) => NotificationOverrides,
): Promise<NotificationOverrides | null> =>
  await withAggregateTransaction(database, async (tx) => {
    const locked = await withAggregateRowQuery({
      tx,
      aggregate: "account",
      id: userId,
      mode: "no key update",
      select: (lockedTx) =>
        lockedTx
          .select({
            id: user.id,
            deletedAt: user.deletedAt,
            notificationOverrides: user.notificationOverrides,
          })
          .from(user),
    });
    const row = locked.rows.at(0);
    const isActive = row?.deletedAt === null;
    if (!isActive) {
      return null;
    }
    const next = change(parseNotificationOverrides(row.notificationOverrides));
    // audit: skip - a person's own delivery preference: it changes how they
    // hear about activity, never what anyone can see or do.
    await tx
      .update(user)
      .set({ notificationOverrides: serializeNotificationOverrides(next) })
      .where(eq(user.id, userId));
    return parseNotificationOverrides(serializeNotificationOverrides(next));
  });

/**
 * {@link writeNotificationOverrides} for one person's own change: their
 * sign-in or the signed link they followed names the account. The preference
 * belongs to no organization, and the `user` row admits no update from a
 * scoped role; it goes through the owner connection, bound to that account's
 * id.
 */
export const changeOwnNotificationOverrides = async (
  userId: SafeId<"user">,
  change: (current: NotificationOverrides) => NotificationOverrides,
): Promise<NotificationOverrides | null> =>
  await writeNotificationOverrides(rootDb, userId, change);

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import { auditLogs } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readCapped } from "@/api/lib/db/read-bounded";

const HISTORY_SAMPLE = 10;
const PROBATION_HOURS = 24;
const ESTABLISHED_USER_ENTRIES = 3;
const HOUR_MS = 60 * 60_000;

type Review = {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  observedAt: number;
  priorTo: Date;
};

/** A capped sample of attributed activity before the window, never its contents. */
export const readAccessReview = async (
  tx: Pick<Transaction, "select">,
  { userId, organizationId, observedAt, priorTo }: Review,
) => {
  const [account] = await tx
    .select({
      createdAt: user.createdAt,
      pauseId: user.accessPauseId,
      joinedAt: member.createdAt,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.userId, userId),
        isNull(user.deletedAt),
      ),
    )
    .limit(1);
  if (!account) {
    return { status: "missing" } as const;
  }
  const read = await readCapped(
    tx
      .select({
        performer: auditLogs.performerType,
        actor: auditLogs.performerId,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.userId, userId),
          sql`${auditLogs.createdAt} < ${priorTo.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id)),
    HISTORY_SAMPLE,
  );
  const sample = read.type === "complete" ? read.rows : read.shown;
  const accountAgeHours = Math.max(
    0,
    Math.floor((observedAt - account.createdAt.getTime()) / HOUR_MS),
  );
  const priorUserEntriesInSample = sample.filter(
    ({ performer, actor }) =>
      performer === "user" && (actor === null || actor === userId),
  ).length;
  // A truncated sample cannot establish that the account has little history.
  const earlyReview =
    account.pauseId === null &&
    account.createdAt.getTime() <= observedAt &&
    accountAgeHours < PROBATION_HOURS &&
    read.type === "complete" &&
    priorUserEntriesInSample < ESTABLISHED_USER_ENTRIES;
  return {
    status: account.pauseId === null ? "active" : "paused",
    reviewTier: earlyReview ? "probation" : "standard",
    userId,
    organizationId,
    accountAgeHours,
    membershipAgeHours: Math.max(
      0,
      Math.floor((observedAt - account.joinedAt.getTime()) / HOUR_MS),
    ),
    priorEntriesSampled: sample.length,
    priorUserEntriesInSample,
    historyTruncated: read.type === "partial",
    sampleLimit: HISTORY_SAMPLE,
  } as const;
};

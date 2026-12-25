import {
  and,
  eq,
  exists,
  gt,
  gte,
  isNotNull,
  isNull,
  notExists,
  or,
  sql,
} from "drizzle-orm";

import {
  agentSkillLawCallDays as callDays,
  agentSkillLawJobs as jobs,
  organizationSettings as settings,
  signals,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

/**
 * Model calls an organization's law suggestions may start in one UTC day,
 * repeated and failed ones included.
 */
export const MAX_LAW_SUGGESTION_CALLS_PER_DAY = 5;

const utcDay = (now: Date) =>
  sql<string>`(${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')::date`;

/** The organization turned suggestions on and has its own AI key for them. */
export const lawSuggestionsRun = () =>
  and(
    isNotNull(settings.lawSuggestionsEnabledAt),
    isNotNull(settings.aiConfigEncrypted),
  );

type Reader = Pick<SchedulerDb | Transaction, "select">;

/** The stored day takes no more calls at `now`; a later day never does. */
const dayUsedUp = (now: Date) =>
  or(
    gt(callDays.day, utcDay(now)),
    and(
      eq(callDays.day, utcDay(now)),
      gte(callDays.startedCalls, MAX_LAW_SUGGESTION_CALLS_PER_DAY),
    ),
  );

/**
 * The day's limit once an organization with suggestions turned on has used
 * it up, for its settings; null while calls are left or the switch is off.
 */
export const lawSuggestionsUsedToday = async (
  db: Reader,
  {
    organizationId,
    now,
  }: { organizationId: SafeId<"organization">; now: Date },
): Promise<number | null> => {
  const [used] = await db
    .select({ day: callDays.day })
    .from(callDays)
    .innerJoin(settings, eq(settings.organizationId, callDays.organizationId))
    .where(
      and(
        eq(callDays.organizationId, organizationId),
        isNotNull(settings.lawSuggestionsEnabledAt),
        dayUsedUp(now),
      ),
    )
    .limit(1);
  return used === undefined ? null : MAX_LAW_SUGGESTION_CALLS_PER_DAY;
};

/**
 * Drafts still waiting for a switch that is off now, or for an earlier
 * opt-in window than the current one. A job with a proposal is the wake-up
 * of an accepted change and is never among them.
 */
export const dropUnwantedDrafts = async (tx: Transaction) => {
  // audit: skip - a waiting draft is internal coordination; the switch's own change is audited.
  await tx.delete(jobs).where(
    and(
      isNull(jobs.proposalId),
      notExists(
        tx
          .select({ id: signals.id })
          .from(signals)
          .innerJoin(
            settings,
            eq(settings.organizationId, signals.organizationId),
          )
          .where(
            and(
              eq(signals.id, jobs.signalId),
              sql`${signals.createdAt} >= ${settings.lawSuggestionsEnabledAt}::timestamptz`,
            ),
          ),
      ),
    ),
  );
};

/**
 * Jobs that may start now: every accepted change, and the drafts of an
 * organization that may still start a call today. The others stay as they
 * are, their tries included.
 */
export const startableJob = (db: Reader, now: Date) =>
  // sql-perf-allow: small table agent_skill_law_jobs, one row per waiting draft or scheduled change, claimed in the order of index agent_skill_law_jobs_due_idx
  or(
    isNotNull(jobs.proposalId),
    exists(
      db
        .select({ organizationId: settings.organizationId })
        .from(settings)
        .where(
          and(
            eq(settings.organizationId, jobs.organizationId),
            lawSuggestionsRun(),
            notExists(
              db
                .select({ organizationId: callDays.organizationId })
                .from(callDays)
                .where(
                  and(
                    eq(callDays.organizationId, jobs.organizationId),
                    dayUsedUp(now),
                  ),
                ),
            ),
          ),
        ),
    ),
  );

/**
 * Counts one model call before it starts. False when the organization's day
 * is used up, or its switch or key is gone. One statement decides and counts,
 * so two workers cannot both take the last call; a crash after it costs a
 * counted call, never an uncounted one.
 */
export const startLawSuggestionCall = async (
  tx: Transaction,
  {
    organizationId,
    now,
  }: { organizationId: SafeId<"organization">; now: Date },
): Promise<boolean> => {
  // audit: skip - the day's count is a spending limit; the draft audits its proposal.
  const [started] = await tx
    .insert(callDays)
    .select(
      tx
        .select({
          organizationId: settings.organizationId,
          day: utcDay(now).as("day"),
          startedCalls: sql<number>`1`.as("started_calls"),
        })
        .from(settings)
        .where(
          and(eq(settings.organizationId, organizationId), lawSuggestionsRun()),
        ),
    )
    .onConflictDoUpdate({
      target: callDays.organizationId,
      set: {
        day: sql`excluded.day`,
        startedCalls: sql`CASE WHEN ${callDays.day} = excluded.day THEN ${callDays.startedCalls} + 1 ELSE 1 END`,
      },
      setWhere: sql`${callDays.day} < excluded.day OR (${callDays.day} = excluded.day AND ${callDays.startedCalls} < ${MAX_LAW_SUGGESTION_CALLS_PER_DAY})`,
    })
    .returning({ startedCalls: callDays.startedCalls });
  return started !== undefined;
};

type UpdateLawSuggestionsOptions = {
  organizationId: SafeId<"organization">;
  enabled: boolean;
  recordAuditEvent: AuditRecorder;
};

/**
 * Turn suggestions on from now, or off, and audit the change. Turning them on
 * needs the organization's own AI key; turning them off never does. The write
 * lands only on the state it read, so a concurrent save is told the setting
 * changed.
 */
export const updateLawSuggestions = async (
  tx: Transaction,
  { organizationId, enabled, recordAuditEvent }: UpdateLawSuggestionsOptions,
) => {
  await tx
    .insert(settings)
    .values({ id: createSafeId<"organizationSettings">(), organizationId })
    .onConflictDoNothing({ target: settings.organizationId });
  const [stored] = await tx
    .select({
      since: settings.lawSuggestionsEnabledAt,
      hasOwnKey: sql<boolean>`${settings.aiConfigEncrypted} IS NOT NULL`,
    })
    .from(settings)
    .where(eq(settings.organizationId, organizationId))
    .limit(1);
  if (enabled && !stored?.hasOwnKey) {
    return { type: "own_key_required" } as const;
  }
  const previous = stored?.since ?? null;
  if ((previous !== null) === enabled) {
    return { type: "updated", enabled } as const;
  }
  const since = enabled ? new Date() : null;
  const written = await tx
    .update(settings)
    .set({ lawSuggestionsEnabledAt: since, updatedAt: new Date() })
    .where(
      and(
        eq(settings.organizationId, organizationId),
        enabled
          ? and(
              isNull(settings.lawSuggestionsEnabledAt),
              isNotNull(settings.aiConfigEncrypted),
            )
          : isNotNull(settings.lawSuggestionsEnabledAt),
      ),
    )
    .returning({ id: settings.id });
  if (written.length === 0) {
    return { type: "changed" } as const;
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    changes: {
      lawSuggestionsEnabledAt: {
        old: previous?.toISOString() ?? null,
        new: since?.toISOString() ?? null,
      },
    },
  });
  return { type: "updated", enabled } as const;
};

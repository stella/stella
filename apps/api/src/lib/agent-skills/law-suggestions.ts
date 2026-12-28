import {
  and,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";

import { DAY_IN_MS } from "@stll/time";

import {
  agentSkillLawCallDays as callDays,
  agentSkillLawJobs as jobs,
  agentSkillLawMemberSettings as members,
  organizationSettings as settings,
  signals,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { nextUtcDay } from "@/api/lib/agent-skills/law-member-computers";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockLawDraftsInOrder,
  waitingLawDraftsInOrder,
} from "@/api/lib/db/aggregate-lock";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";

/**
 * Model calls an organization's law suggestions may start in one UTC day,
 * repeated and failed ones included.
 */
export const MAX_LAW_SUGGESTION_CALLS_PER_DAY = 5;

const utcDay = (now: Date) =>
  sql<string>`(${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')::date`;

type Reader = Pick<SchedulerDb | Transaction, "select">;

/** The organization lets AI actions run on its members' computers. */
const computersAllowed = ne(settings.desktopAIActions, "off");

/**
 * The organization turned suggestions on and something may write them: its own
 * AI key, or, where members' computers are allowed, one of a member who agreed.
 */
export const lawSuggestionsRun = (db: Reader) =>
  and(
    isNotNull(settings.lawSuggestionsEnabledAt),
    // sql-perf-allow: bounded by the one settings row of the organization the outer query names, and its members by primary key prefix
    or(
      isNotNull(settings.aiConfigEncrypted),
      and(
        computersAllowed,
        exists(
          db
            .select({ userId: members.userId })
            .from(members)
            .where(
              and(
                eq(members.organizationId, settings.organizationId),
                eq(members.answer, "agreed"),
              ),
            ),
        ),
      ),
    ),
  );

/** The job's organization has its own AI key, which waits for no computer. */
const hasOwnKey = (db: Reader) =>
  exists(
    db
      .select({ organizationId: settings.organizationId })
      .from(settings)
      .where(
        and(
          eq(settings.organizationId, jobs.organizationId),
          isNotNull(settings.aiConfigEncrypted),
        ),
      ),
  );

/** How long a draft waits for a member's computer. */
const COMPUTER_WAIT_MS = 2 * DAY_IN_MS;

/**
 * What a draft waits for once a worker takes it: a member's computer, for two
 * days from the first try that needs one, however often a member ends one, or
 * nothing beside the organization's own key. Stored with the claim, so a computer that gets ready while the
 * worker still looks for one finds the draft waiting.
 */
export const waitsForComputer = (db: Reader, now: Date) => ({
  waitsUntil: sql`CASE WHEN ${hasOwnKey(db)} THEN NULL ELSE coalesce(${jobs.waitsUntil}, ${new Date(now.getTime() + COMPUTER_WAIT_MS).toISOString()}::timestamptz) END`,
});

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

/** Who the audit log names for what the watch does in an organization. */
export const lawWatchAuditBindings = (organizationId: SafeId<"organization">) =>
  ({
    organizationId,
    userId: TENANT_SYSTEM_ACTOR.skillLawWatch,
    workspaceId: null,
    execution: {
      performer: {
        type: "service",
        id: "skill-law-watch",
        name: "Skill law watch",
      },
      trigger: { type: "system", source: "agentSkills.watchLawChanges" },
    },
  }) as const;

/** The model call of the draft's last try may still be answered. */
export const beingWritten = (now: Date) =>
  and(
    isNotNull(jobs.callStartedAt),
    sql`${jobs.runAt} > ${now.toISOString()}::timestamptz`,
  );

/**
 * A draft without a proposal that the organization no longer wants: its switch
 * is off, was turned on after the change, or nobody's computer wrote it in
 * time. One being written when its time ends may still be answered.
 */
const unwanted = (tx: Transaction, now: Date) =>
  and(
    isNull(jobs.proposalId),
    // sql-perf-allow: small table agent_skill_law_jobs, each row looked up by the primary keys of its signal and settings
    or(
      and(
        sql`${jobs.waitsUntil} <= ${now.toISOString()}::timestamptz`,
        not(hasOwnKey(tx)),
        // `call_started_at` is null for most rows, so NOT alone says nothing.
        sql`(${beingWritten(now)}) IS NOT TRUE`,
      ),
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

/** A due draft nobody can take, which no claim would ever give an end. */
const withoutEnd = (tx: Transaction, now: Date) =>
  and(
    isNull(jobs.proposalId),
    isNull(jobs.waitsUntil),
    sql`${jobs.runAt} <= ${now.toISOString()}::timestamptz`,
    notExists(
      tx
        .select({ organizationId: settings.organizationId })
        .from(settings)
        .where(
          and(
            eq(settings.organizationId, jobs.organizationId),
            lawSuggestionsRun(tx),
          ),
        ),
    ),
  );

const cancelledDrafts = (
  dropped: readonly Pick<
    typeof jobs.$inferSelect,
    "organizationId" | "signalId" | "skillId"
  >[],
) =>
  dropped.map((draft) => ({
    bindings: lawWatchAuditBindings(draft.organizationId),
    events: [
      {
        action: AUDIT_ACTION.CANCEL,
        resourceType: AUDIT_RESOURCE_TYPE.SIGNAL,
        resourceId: draft.signalId,
        metadata: { skillId: draft.skillId, operation: "law_suggestion" },
      },
    ],
  }));

const DROPPED = {
  organizationId: jobs.organizationId,
  signalId: jobs.signalId,
  skillId: jobs.skillId,
};

/**
 * Drops one draft nobody wants any more, audited as cancelled, and says
 * whether it did. A job with a proposal is the wake-up of an accepted change
 * and is never dropped.
 */
export const dropUnwantedDraft = async (
  tx: Transaction,
  signalId: SafeId<"signal">,
  now: Date,
): Promise<boolean> => {
  const dropped = await tx
    .delete(jobs)
    .where(and(eq(jobs.signalId, signalId), unwanted(tx, now)))
    .returning(DROPPED);
  await recordAuditGroups({ tx, groups: cancelledDrafts(dropped) });
  return dropped.length > 0;
};

/** Drafts one watch settles at most; the next watch takes the rest. */
const SETTLED_PER_WATCH = 512;

/**
 * Drops the drafts nobody wants, and gives an end to the due ones nobody can
 * take: without one they would stay until somebody agrees, however late. Both
 * are locked at once and in one order, as every write of several drafts is.
 */
export const settleIdleDrafts = async (tx: Transaction, now: Date) => {
  const idle = await lockLawDraftsInOrder(
    tx,
    // sql-perf-allow: small table agent_skill_law_jobs, each row looked up by the primary keys of its signal and settings
    or(unwanted(tx, now), withoutEnd(tx, now)),
    SETTLED_PER_WATCH,
  );
  if (idle.length === 0) {
    return;
  }
  const locked = inArray(
    jobs.signalId,
    idle.map(({ signalId }) => signalId),
  );
  const dropped = await tx
    .delete(jobs)
    .where(and(locked, unwanted(tx, now)))
    .returning(DROPPED);
  await recordAuditGroups({ tx, groups: cancelledDrafts(dropped) });
  // audit: skip - until when a draft waits is internal coordination.
  await tx
    .update(jobs)
    .set({ waitsUntil: new Date(now.getTime() + COMPUTER_WAIT_MS) })
    .where(and(locked, withoutEnd(tx, now)));
};

/**
 * Drafts that are due and may start now: those of an organization that may
 * still start a call today. The others stay as they are, their tries included.
 * One that waits for a computer is due at once when its organization has a key.
 */
export const startableDraft = (db: Reader, now: Date) =>
  and(
    isNull(jobs.proposalId),
    // sql-perf-allow: small table agent_skill_law_jobs, each row looked up by its organization's one settings row
    or(
      sql`${jobs.runAt} <= ${now.toISOString()}::timestamptz`,
      and(
        isNotNull(jobs.waitsUntil),
        isNull(jobs.callStartedAt),
        hasOwnKey(db),
      ),
    ),
    exists(
      db
        .select({ organizationId: settings.organizationId })
        .from(settings)
        .where(
          and(
            eq(settings.organizationId, jobs.organizationId),
            lawSuggestionsRun(db),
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
 * What answers a call: a cloud model with the organization's own key, or the
 * computer of one member, for the run its row is held for.
 */
export type LawCallPlace =
  | { type: "cloud" }
  | { type: "computer"; userId: SafeId<"user">; runId: string };

type StartLawSuggestionCallOptions = {
  organizationId: SafeId<"organization">;
  signalId: SafeId<"signal">;
  skillId: SafeId<"agentSkill">;
  place: LawCallPlace;
  now: Date;
};

const placeStands = (tx: Transaction, place: LawCallPlace) =>
  place.type === "cloud"
    ? isNotNull(settings.aiConfigEncrypted)
    : exists(
        tx
          .select({ userId: members.userId })
          .from(members)
          .where(
            and(
              eq(members.organizationId, settings.organizationId),
              eq(members.userId, place.userId),
              eq(members.runningRunId, place.runId),
            ),
          ),
      );

/**
 * The day's last call was started: what waits for a computer cannot start
 * before the next day, so that time does not count as waiting. Locked in one
 * order, as every write of several waiting drafts is, together with the draft
 * the call is for: its row is written next, whether or not it waits.
 */
const extendWaiting = async (
  tx: Transaction,
  {
    organizationId,
    signalId,
    now,
  }: Pick<StartLawSuggestionCallOptions, "organizationId" | "signalId" | "now">,
) => {
  const lostMs = nextUtcDay(now).getTime() - now.getTime();
  // audit: skip - until when a draft waits is internal coordination.
  await tx
    .update(jobs)
    .set({
      waitsUntil: sql`${jobs.waitsUntil} + ${lostMs} * interval '1 millisecond'`,
    })
    .where(
      inArray(
        jobs.signalId,
        waitingLawDraftsInOrder(tx, organizationId, { and: signalId }),
      ),
    );
};

/**
 * Counts and audits one model call before it starts. False when the
 * organization's day is used up, its switch is off, or its key or the member's
 * run is gone. One statement decides and counts, so two workers cannot both
 * take the last call; a crash after it costs a counted call, never an
 * uncounted one.
 */
export const startLawSuggestionCall = async (
  tx: Transaction,
  {
    organizationId,
    signalId,
    skillId,
    place,
    now,
  }: StartLawSuggestionCallOptions,
): Promise<boolean> => {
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
          and(
            eq(settings.organizationId, organizationId),
            isNotNull(settings.lawSuggestionsEnabledAt),
            placeStands(tx, place),
          ),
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
    .returning({ day: callDays.day, startedCalls: callDays.startedCalls });
  if (started === undefined) {
    return false;
  }
  if (started.startedCalls === MAX_LAW_SUGGESTION_CALLS_PER_DAY) {
    await extendWaiting(tx, { organizationId, signalId, now });
  }
  await recordAuditGroups({
    tx,
    groups: [
      {
        bindings: lawWatchAuditBindings(organizationId),
        events: [
          {
            action: AUDIT_ACTION.EXECUTE,
            resourceType: AUDIT_RESOURCE_TYPE.SIGNAL,
            resourceId: signalId,
            metadata: {
              skillId,
              operation: "law_suggestion",
              ...started,
              ...(place.type === "computer" ? { member: place.userId } : {}),
            },
          },
        ],
      },
    ],
  });
  return true;
};

/** What an organization needs to turn suggestions on. */
const mayBeWritten = sql<boolean>`(${isNotNull(settings.aiConfigEncrypted)} OR ${computersAllowed})`;

type UpdateLawSuggestionsOptions = {
  organizationId: SafeId<"organization">;
  enabled: boolean;
  recordAuditEvent: AuditRecorder;
};

/**
 * Turn suggestions on from now, or off, and audit the change. Turning them on
 * needs the organization's own AI key, or that it lets AI actions run on its
 * members' computers; turning them off needs neither. The write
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
      writable: mayBeWritten,
    })
    .from(settings)
    .where(eq(settings.organizationId, organizationId))
    .limit(1);
  if (enabled && !stored?.writable) {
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
          ? and(isNull(settings.lawSuggestionsEnabledAt), mayBeWritten)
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

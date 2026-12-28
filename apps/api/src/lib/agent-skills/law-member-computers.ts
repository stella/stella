import { panic } from "better-result";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lte,
  min,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import type { LawSuggestionComputerAgents } from "@stll/api-contract/law-suggestion-computer";
import { DAY_IN_MS } from "@stll/time";

import {
  agentSkillLawJobs as jobs,
  agentSkillLawMemberSettings as members,
  type LawSuggestionComputerAnswer,
  organizationSettings as settings,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { readComputerAccessIn } from "@/api/lib/ai-execution/desktop-ai-actions";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  waitingLawDraftsInOrder,
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readLeading } from "@/api/lib/db/read-bounded";
import {
  isTimestampCasToken,
  type TimestampCasToken,
  timestampCasToken,
  timestampCasTokenText,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import { connectedRunnerExists } from "@/api/lib/desktop-runner/store";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { utcDayStart } from "@/api/lib/usage/lane-budget";

/**
 * Whose computer may write an organization's law suggestions: the one place
 * that reads and writes a member's answer, their stop for the day and the run
 * writing one now. A run's answer is stored only while its id stands here, so
 * a member who takes the agreement back, or stops, ends it with one write.
 */

export type LawMember = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

type Reader = Pick<SchedulerDb | Transaction, "select">;
type Writer = Pick<SchedulerDb | Transaction, "update">;

/** Members with a connected computer one read returns at most. */
export const CONNECTED_MEMBERS_PER_READ = 64;

const rowOf = ({ organizationId, userId }: LawMember) =>
  and(eq(members.organizationId, organizationId), eq(members.userId, userId));

const at = (time: Date) => sql`${time.toISOString()}::timestamptz`;

/** Agreed, and not stopped at `now`. */
const takesRuns = (now: Date) =>
  and(
    eq(members.answer, "agreed"),
    or(isNull(members.pausedUntil), lte(members.pausedUntil, at(now))),
  );

/** When the UTC day after `now` starts. */
export const nextUtcDay = (now: Date) =>
  new Date(utcDayStart(now).getTime() + DAY_IN_MS);

/** Whether the organization has law suggestions turned on, for its members. */
const organizationSwitch = (organizationId: SafeId<"organization">) =>
  sql<
    LawComputerState["organization"]
  >`CASE WHEN EXISTS (SELECT 1 FROM ${settings} WHERE ${settings.organizationId} = ${organizationId} AND ${settings.lawSuggestionsEnabledAt} IS NOT NULL) THEN 'on' ELSE 'off' END`;

const stateColumns = ({ organizationId }: LawMember) => ({
  organization: organizationSwitch(organizationId),
  answer: members.answer,
  pausedUntil: members.pausedUntil,
  runningRunId: members.runningRunId,
  runningUntil: members.runningUntil,
  revision: timestampCasToken(members.updatedAt),
});

type StoredState = {
  organization: LawComputerState["organization"];
  answer: LawSuggestionComputerAnswer;
  pausedUntil: Date | null;
  runningRunId: string | null;
  runningUntil: Date | null;
  revision: TimestampCasToken;
};

// Every write moves the revision forward, also twice within one microsecond.
const nextRevision = sql`greatest(clock_timestamp(), ${members.updatedAt} + interval '1 microsecond')`;

/** What a member sees of their own answer; `never_asked` without a row. */
export type LawComputerState = {
  /** The organization's switch, which their answer does not change. */
  organization: "on" | "off";
  /** Whether their computer takes AI actions, and whose setting keeps it from them. */
  agentsOnComputer: LawSuggestionComputerAgents;
  answer: LawSuggestionComputerAnswer | "never_asked";
  pausedUntil: string | null;
  running: "running" | "idle";
  revision: string | null;
};

const NEVER_ASKED = {
  answer: "never_asked",
  pausedUntil: null,
  running: "idle",
  revision: null,
} as const satisfies Omit<
  LawComputerState,
  "organization" | "agentsOnComputer"
>;

const AGENTS_ON_COMPUTER = {
  allowed: "on",
  feature_off: "off",
  organization_off: "organization_off",
} as const satisfies Record<
  Awaited<ReturnType<typeof readComputerAccessIn>>,
  LawSuggestionComputerAgents
>;

/** The decision a draft asks for before it goes to the member's computer. */
const readAgentsOnComputer = async (tx: Reader, member: LawMember) =>
  AGENTS_ON_COMPUTER[await readComputerAccessIn(tx, member)];

/** A run is over once its time is, whatever became of the process that ran it. */
const runOf = (
  runningUntil: Date | null,
  now: Date,
): LawComputerState["running"] =>
  runningUntil !== null && runningUntil > now ? "running" : "idle";

/** The one row, by key, that says whether a member's run stands. */
export const lawRunRow = (tx: Reader, member: LawMember) =>
  tx
    .select({ runningUntil: members.runningUntil })
    .from(members)
    .where(rowOf(member))
    .limit(1);

/** Whether this member's computer writes a suggestion now. */
export const readLawRun = async (tx: Reader, member: LawMember, now: Date) => {
  const rows = await lawRunRow(tx, member);
  return runOf(rows.at(0)?.runningUntil ?? null, now);
};

const stateOf = (
  stored: StoredState,
  agentsOnComputer: LawComputerState["agentsOnComputer"],
  now: Date,
): LawComputerState => ({
  agentsOnComputer,
  organization: stored.organization,
  answer: stored.answer,
  pausedUntil:
    stored.pausedUntil !== null && stored.pausedUntil > now
      ? stored.pausedUntil.toISOString()
      : null,
  running: runOf(stored.runningUntil, now),
  revision: timestampCasTokenText(stored.revision),
});

export const readLawComputer = async (
  tx: Reader,
  member: LawMember,
  now: Date,
): Promise<LawComputerState> => {
  // One row also without an answer, so one statement reads both.
  const [read] = await tx
    .select(stateColumns(member))
    .from(sql`(SELECT 1) AS caller`)
    .leftJoin(members, rowOf(member))
    .limit(1);
  const { answer, ...stored } =
    read ?? panic("A read from one row returned none");
  const agentsOnComputer = await readAgentsOnComputer(tx, member);
  return answer === null
    ? { ...NEVER_ASKED, organization: stored.organization, agentsOnComputer }
    : stateOf({ ...stored, answer }, agentsOnComputer, now);
};

type ChangeOptions = {
  member: LawMember;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

const auditOf = (
  { userId }: LawMember,
  change: LawSuggestionComputerAnswer | "stopped_for_today",
) =>
  ({
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: userId,
    metadata: { settings: "law-suggestions-on-own-computer", change },
  }) as const;

/**
 * Store that the member agrees, on the revision they last read (null: no
 * answer yet). Null when it changed since. A stop for today stands.
 */
export const agreeToLawSuggestions = async (
  tx: Transaction,
  {
    member,
    revision,
    now,
    recordAuditEvent,
  }: ChangeOptions & { revision: string | null },
): Promise<LawComputerState | null> => {
  const agreed = { answer: "agreed", answeredAt: now } as const;
  let rows: StoredState[] = [];
  if (revision === null) {
    rows = await tx
      .insert(members)
      .values({ ...member, ...agreed })
      .onConflictDoNothing()
      .returning(stateColumns(member));
  } else if (isTimestampCasToken(revision)) {
    rows = await tx
      .update(members)
      .set({ ...agreed, updatedAt: nextRevision })
      .where(
        and(
          rowOf(member),
          timestampMatchesCasToken(members.updatedAt, revision),
        ),
      )
      .returning(stateColumns(member));
  }
  const stored = rows.at(0);
  if (stored === undefined) {
    return null;
  }
  await recordAuditEvent(tx, auditOf(member, "agreed"));
  return stateOf(stored, await readAgentsOnComputer(tx, member), now);
};

/** A member's change that ends their run, and the run to cancel. */
export type EndedByMember = {
  state: LawComputerState;
  cancelRunId: string | null;
};

const NO_RUN = { runningRunId: null, runningUntil: null } as const;

/** The run that stood before an UPDATE cleared it. */
const endedRunId = sql<
  string | null
>`old.${sql.identifier(members.runningRunId.name)}`;

/** The state a change leaves, and the run that stood before it. */
const endingColumns = (member: LawMember) => ({
  ...stateColumns(member),
  endedRunId,
});

/** Store that the member does not agree. It applies whatever was stored. */
export const declineLawSuggestions = async (
  tx: Transaction,
  { member, now, recordAuditEvent }: ChangeOptions,
): Promise<EndedByMember | null> => {
  const declined = { answer: "declined", answeredAt: now } as const;
  await tx
    .insert(members)
    .values({ ...member, ...declined })
    .onConflictDoNothing();
  const [stored] = await tx
    .update(members)
    .set({ ...declined, ...NO_RUN, updatedAt: nextRevision })
    .where(rowOf(member))
    .returning(endingColumns(member));
  if (stored === undefined) {
    return null;
  }
  await recordAuditEvent(tx, auditOf(member, "declined"));
  return {
    state: stateOf(stored, await readAgentsOnComputer(tx, member), now),
    cancelRunId: stored.endedRunId,
  };
};

/**
 * End the member's run and take none on their computer until the next UTC day.
 * Null for a member who did not agree, whose computer takes none anyway.
 */
export const stopLawSuggestionsToday = async (
  tx: Transaction,
  { member, now, recordAuditEvent }: ChangeOptions,
): Promise<EndedByMember | null> => {
  const [stored] = await tx
    .update(members)
    .set({ pausedUntil: nextUtcDay(now), ...NO_RUN, updatedAt: nextRevision })
    .where(and(rowOf(member), eq(members.answer, "agreed")))
    .returning(endingColumns(member));
  if (stored === undefined) {
    return null;
  }
  await recordAuditEvent(tx, auditOf(member, "stopped_for_today"));
  return {
    state: stateOf(stored, await readAgentsOnComputer(tx, member), now),
    cancelRunId: stored.endedRunId,
  };
};

/** Not writing one now: a member's computer takes one at a time. */
const isFree = (now: Date) =>
  or(isNull(members.runningUntil), lte(members.runningUntil, at(now)));

/** Whether the member's computer may take a run now. */
export const memberTakesLawRuns = async (
  tx: Reader,
  member: LawMember,
  now: Date,
): Promise<boolean> =>
  (
    await tx
      .select({ userId: members.userId })
      .from(members)
      .where(and(rowOf(member), takesRuns(now)))
      .limit(1)
  ).length > 0;

type AgreedMembers =
  /** Nobody in the organization agreed. */
  | { type: "none" }
  /** Everyone who agreed stopped for today. */
  | { type: "stopped"; resumesAt: Date }
  | { type: "some"; resumesAt: Date | null };

/** Whether anybody agreed, and when the first who stopped takes runs again. */
export const readAgreedMembers = async (
  db: Reader,
  organizationId: SafeId<"organization">,
  now: Date,
): Promise<AgreedMembers> => {
  const [found] = await db
    .select({
      taking: sql<number>`count(*) FILTER (WHERE ${takesRuns(now)})::int`,
      resumesAt: min(
        sql`CASE WHEN ${members.pausedUntil} > ${at(now)} THEN ${members.pausedUntil} END`,
      ).mapWith(members.pausedUntil),
    })
    .from(members)
    .where(
      and(
        eq(members.organizationId, organizationId),
        eq(members.answer, "agreed"),
      ),
    );
  const resumesAt = found?.resumesAt ?? null;
  if (found !== undefined && found.taking > 0) {
    return { type: "some", resumesAt };
  }
  return resumesAt === null ? { type: "none" } : { type: "stopped", resumesAt };
};

/**
 * The next members whose connected computer may be asked, in order: the skill's
 * author, then whoever's computer wrote one longest ago. `asked` names those a
 * try has looked at before, so no number of them hides the others.
 */
export const readMembersToAsk = async (
  db: Reader,
  {
    organizationId,
    authorId,
    asked,
    limit,
    now,
  }: {
    organizationId: SafeId<"organization">;
    authorId: SafeId<"user">;
    asked: readonly SafeId<"user">[];
    limit: number;
    now: Date;
  },
): Promise<SafeId<"user">[]> => {
  const rows = await readLeading(
    db
      .select({ userId: members.userId })
      .from(members)
      .where(
        and(
          eq(members.organizationId, organizationId),
          takesRuns(now),
          isFree(now),
          notInArray(members.userId, [...asked]),
          connectedRunnerExists(db, members),
        ),
      )
      .orderBy(
        sql`${members.userId} = ${authorId} DESC`,
        sql`${members.lastRunAt} ASC NULLS FIRST`,
        sql`md5(${members.userId} || ${now.toISOString()}::text)`,
      ),
    limit,
  );
  return rows.map((row) => brandPersistedUserId(row.userId));
};

type RunHold = { member: LawMember; runId: string };

/** The organization's switch is on, as a condition of a write. */
const switchedOn = (tx: Reader, organizationId: SafeId<"organization">) =>
  exists(
    tx
      .select({ organizationId: settings.organizationId })
      .from(settings)
      .where(
        and(
          eq(settings.organizationId, organizationId),
          isNotNull(settings.lawSuggestionsEnabledAt),
        ),
      ),
  );

/**
 * Hold the member's computer for a run about to start, under an id of its own
 * until the computer names the run. False when they do not take runs now, or
 * their computer writes another one.
 */
export const holdLawRun = async (
  db: Writer,
  { member, runId, until, now }: RunHold & { until: Date; now: Date },
): Promise<boolean> => {
  // audit: skip - bookkeeping of a run; the call and its proposal are audited.
  const held = await db
    .update(members)
    .set({ runningRunId: runId, runningUntil: until, lastRunAt: now })
    .where(and(rowOf(member), takesRuns(now), isFree(now)))
    .returning({ userId: members.userId });
  return held.length > 0;
};

/**
 * Put the run the computer took in the place of the one held before. False
 * when the member ended that one, or the organization turned suggestions off:
 * this one may not go on. The lock orders it against the switch, so whoever
 * turns them off either finds the run named here or it does not go on.
 */
export const replaceLawRun = async (
  db: Pick<SchedulerDb, "transaction">,
  { member, runId, next }: RunHold & { next: string },
): Promise<boolean> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      aggregate: "organizationSettings",
      id: member.organizationId,
      mode: "share",
      tx,
    });
    // audit: skip - bookkeeping of a run; the call and its proposal are audited.
    const replaced = await tx
      .update(members)
      .set({ runningRunId: next })
      .where(
        and(
          rowOf(member),
          eq(members.runningRunId, runId),
          switchedOn(tx, member.organizationId),
        ),
      )
      .returning({ userId: members.userId });
    return replaced.length > 0;
  });

/**
 * End the run. False when it is no longer the member's: they ended it, or left,
 * and its answer may not be stored.
 */
export const endLawRun = async (
  db: Writer,
  { member, runId }: RunHold,
): Promise<boolean> => {
  // audit: skip - bookkeeping of a run; the call and its proposal are audited.
  const ended = await db
    .update(members)
    .set(NO_RUN)
    .where(and(rowOf(member), eq(members.runningRunId, runId)))
    .returning({ userId: members.userId });
  return ended.length > 0;
};

/**
 * End every run that writes an organization's suggestions, and name them; none
 * once suggestions are on again, whose runs these may be. The lock keeps the
 * switch as it is read. Row security keeps an administrator from their
 * colleagues' rows, so this takes the owner's connection.
 */
export const endOrganizationLawRuns = async (
  db: Pick<SchedulerDb, "transaction">,
  organizationId: SafeId<"organization">,
): Promise<RunHold[]> => {
  const ended = await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      aggregate: "organizationSettings",
      id: organizationId,
      mode: "share",
      tx,
    });
    // audit: skip - bookkeeping of a run; turning suggestions off is audited.
    return await tx
      .update(members)
      .set(NO_RUN)
      .where(
        and(
          eq(members.organizationId, organizationId),
          isNotNull(members.runningRunId),
          not(switchedOn(tx, organizationId)),
        ),
      )
      .returning({ userId: members.userId, runId: endedRunId });
  });
  return ended.flatMap((row) =>
    row.runId === null
      ? []
      : [
          {
            member: {
              organizationId,
              userId: brandPersistedUserId(row.userId),
            },
            runId: row.runId,
          },
        ],
  );
};

/**
 * This member's computer can take drafts now: the ones that wait for a
 * computer in their organization are due again, except those a call is on for
 * or whose failed one is waited out. The watch rings them.
 */
export const wakeWaitingLawDrafts = async (
  db: Pick<SchedulerDb, "select" | "update">,
  member: LawMember,
  now: Date,
): Promise<void> => {
  if (!(await memberTakesLawRuns(db, member, now))) {
    return;
  }
  // audit: skip - when a waiting draft is tried is internal coordination.
  await db
    .update(jobs)
    .set({ runAt: sql`least(${jobs.runAt}, ${at(now)})` })
    .where(
      inArray(
        jobs.signalId,
        waitingLawDraftsInOrder(db, member.organizationId, {
          only: isNull(jobs.callStartedAt),
        }),
      ),
    );
};

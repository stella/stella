import { panic, Result } from "better-result";
import {
  and,
  asc,
  eq,
  getColumns,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import { SIGNAL_KIND } from "@stll/api-contract/signals";
import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import {
  agentSkillCitations as citations,
  agentSkillLawJobs as jobs,
  agentSkillProposals as proposals,
  agentSkills as skills,
  legislationDocuments,
  organizationSettings,
  signals,
} from "@/api/db/schema";
import { runScopedWorkInTransaction } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import { announceLawComputerChanged } from "@/api/lib/agent-skills/law-member-computer-event";
import {
  endLawRun,
  holdLawRun,
  type LawMember,
  memberTakesLawRuns,
  nextUtcDay,
  replaceLawRun,
  wakeWaitingLawDrafts,
} from "@/api/lib/agent-skills/law-member-computers";
import {
  type ComputerRefusal,
  draftSkillLawProposal,
  type GenerateLawRevision,
  type GenerateOnComputer,
  generateOnMemberComputer,
} from "@/api/lib/agent-skills/law-proposal-draft";
import {
  publicationInstant,
  publicationTiming,
} from "@/api/lib/agent-skills/law-publication-date";
import {
  chooseLawComputer,
  type ReadLawComputer,
  readLawComputerSide,
} from "@/api/lib/agent-skills/law-suggestion-computer";
import {
  dropUnwantedDraft,
  type LawCallPlace,
  lawWatchAuditBindings,
  startableDraft,
  startLawSuggestionCall,
  waitsForComputer,
} from "@/api/lib/agent-skills/law-suggestions";
import { memberSkillEditAccess } from "@/api/lib/agent-skills/member-edit-access";
import { publishSkillProposal } from "@/api/lib/agent-skills/publish-proposal";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import {
  type ComputerGap,
  recordedReason,
} from "@/api/lib/ai-execution/action-place";
import { readComputerAccessIn } from "@/api/lib/ai-execution/desktop-ai-actions";
import { recordAIExecution } from "@/api/lib/ai-execution/execution-records";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockSkillForPublication,
  lockSkillProposal,
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readLeading } from "@/api/lib/db/read-bounded";
import {
  type TimestampCasToken,
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import { transactionResult } from "@/api/lib/db/transaction-abort";
import { SKILL_PROPOSAL_TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import { derivedAiLegislationVersion } from "@/api/lib/legal-search/legislation-redistribution";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { announceSignalSetChanged } from "@/api/lib/resource-realtime";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { memberMayUseAI } from "@/api/lib/usage/member-capacity";

type Job = typeof jobs.$inferSelect;
type Options = {
  db: SchedulerDb;
  legislationDb?: LegislationReadDb;
};
type DraftOptions = Options & {
  /** Read again for each step: a draft can outlast the day it began on. */
  now: () => Date;
  signalId: SafeId<"signal">;
  signal?: AbortSignal | undefined;
  generate?: GenerateLawRevision;
  readComputer?: ReadLawComputer;
  generateOnComputer?: GenerateOnComputer;
};
type DraftClock = Pick<DraftOptions, "db" | "now">;
/** The skill, its citation and the change a draft was made from. */
type LawChangeSource = {
  body: string;
  citation: typeof citations.$inferSelect;
  evidence: Extract<
    (typeof signals.$inferSelect)["evidence"],
    { kind: typeof SIGNAL_KIND.LAW_CHANGE }
  >;
};
type PublicationOptions = Options & {
  now: Date;
  signalId?: SafeId<"signal">;
};

const skillPredicate = (job: Job) =>
  and(
    eq(skills.id, job.skillId),
    eq(skills.organizationId, job.organizationId),
  );
const skillIdOf = ({ skillId, organizationId }: Job) => ({
  id: skillId,
  organizationId,
});
const claimed = (job: Job) =>
  and(
    eq(jobs.signalId, job.signalId),
    eq(jobs.organizationId, job.organizationId),
    eq(jobs.attempts, job.attempts),
    job.proposalId === null
      ? isNull(jobs.proposalId)
      : eq(jobs.proposalId, job.proposalId),
  );

/** A job with the exact time its lease ends, as stored. */
type LeasedJob = Job & { leaseEnds: TimestampCasToken };

/** Moves the lease of the try `job` was read at; undefined once another has it. */
const moveLease = async (
  tx: Transaction,
  job: Job,
  next: PgUpdateSetSource<typeof jobs>,
) => {
  // audit: skip - a lease is internal coordination. Drafting and publication audit their durable effects.
  const [lease] = await tx
    .update(jobs)
    .set(next)
    .where(claimed(job))
    .returning({
      ...getColumns(jobs),
      leaseEnds: timestampCasToken(jobs.runAt),
    });
  return lease;
};

const MINUTE_MS = 60_000;
/** The lease of a publication's first try, which calls no model. */
const PUBLICATION_LEASE_MS = 5 * MINUTE_MS;
/** The lease of a draft's first try, which outlasts all it may ask for. */
export const DRAFT_LEASE_MS = 15 * MINUTE_MS;
const MAX_LEASE_MS = 360 * MINUTE_MS;

type ClaimOptions = {
  work: SQL | undefined;
  now: Date;
  leaseMs: number;
  /** What else the claim stores. */
  also?: Pick<PgUpdateSetSource<typeof jobs>, "waitsUntil">;
};

/** Leases the oldest job `work` admits. A crash or a failed model call leaves a
 * bounded retry delay, and a late worker cannot commit after another worker
 * has reclaimed the job. */
const claim = async (
  tx: Transaction,
  { work, now, leaseMs, also }: ClaimOptions,
) => {
  const [candidate] = await tx
    .select()
    .from(jobs)
    .where(work)
    .orderBy(asc(jobs.runAt), asc(jobs.signalId))
    .limit(1);
  if (!candidate) {
    return undefined;
  }
  const delayMs = Math.min(
    MAX_LEASE_MS,
    leaseMs * 2 ** Math.min(candidate.attempts, 7),
  );
  return await moveLease(tx, candidate, {
    ...also,
    attempts: candidate.attempts + 1,
    callStartedAt: null,
    runAt: new Date(now.getTime() + delayMs),
  });
};

const retire = async (tx: Transaction, job: Job) => {
  // audit: skip - completion drops only the worker's own lease.
  const [removed] = await tx
    .delete(jobs)
    .where(claimed(job))
    .returning({ id: jobs.signalId });
  return removed !== undefined;
};

/** The try is not the draft's to lose: it is given back, and the draft is due. */
const returnTry = async (tx: Transaction, job: Job, now: Date) => {
  await moveLease(tx, job, {
    attempts: job.attempts - 1,
    callStartedAt: null,
    runAt: now,
  });
};

const giveBack = async (job: Job, { db, now }: DraftClock) => {
  await withAggregateTransaction(db, async (tx) => {
    await returnTry(tx, job, now());
  });
};

/**
 * No computer and no key: the try is given back, and the draft waits as long
 * as its claim says, or until a member's stop ends. One that was woken since
 * the claim keeps its earlier time.
 */
const waitForComputer = async (
  job: LeasedJob,
  resumesAt: Date | null,
  { db, now }: DraftClock,
) => {
  await withAggregateTransaction(db, async (tx) => {
    const until = sql`least(coalesce(${jobs.waitsUntil}, ${now().toISOString()}::timestamptz), ${resumesAt?.toISOString() ?? null}::timestamptz)`;
    await moveLease(tx, job, {
      attempts: job.attempts - 1,
      runAt: sql`CASE WHEN ${timestampMatchesCasToken(jobs.runAt, job.leaseEnds)} THEN ${until} ELSE ${jobs.runAt} END`,
    });
  });
};

/**
 * A computer's run failed and no key stands in: the next try comes when the
 * lease ends, and never after the time the draft may wait.
 */
const retryWithinWait = async (job: Job, db: Options["db"]) => {
  await withAggregateTransaction(db, async (tx) => {
    await moveLease(tx, job, {
      runAt: sql`least(${jobs.runAt}, ${jobs.waitsUntil})`,
    });
  });
};

type StartCallOptions = {
  db: Options["db"];
  now: Date;
  /** Where the call goes, once that is certain; null when it may not start. */
  place: (tx: Transaction) => Promise<LawCallPlace | null>;
};

/**
 * Counts each model request on the day it leaves, for the worker that still
 * has the try; from then on nothing makes the draft due before its lease ends.
 * All of it or nothing is stored, so a try another worker took costs no call.
 * The day is counted first: a call that ends it locks the waiting drafts in
 * their one order, which holding this draft's row would break.
 */
const startCall = async (job: Job, { db, now, place }: StartCallOptions) => {
  const { organizationId, signalId, skillId } = job;
  const started = await transactionResult(
    async (run) => await withAggregateTransaction(db, run),
    async (tx: Transaction) => {
      const target = await place(tx);
      const counted =
        target !== null &&
        (await startLawSuggestionCall(tx, {
          organizationId,
          signalId,
          skillId,
          place: target,
          now,
        }));
      const leased =
        counted &&
        (await moveLease(tx, job, {
          callStartedAt: now,
          runAt: job.runAt,
        })) !== undefined;
      return leased ? Result.ok() : Result.err("not_started");
    },
  );
  return started.isOk();
};

/** A run ended: its member is free, and what waits for a computer is due. */
const endMemberRun = async (
  db: Options["db"],
  run: Parameters<typeof endLawRun>[1],
  now: Date,
) => {
  await endLawRun(db, run);
  announceLawComputerChanged(run.member);
  await wakeWaitingLawDrafts(db, run.member, now);
};

const RUN_END_FAILED = failureSink({
  event: "skill.law_run_end_failed",
  expected: [],
});

/**
 * Ends a member's run whose outcome is known. A failure to end it is reported
 * and never replaces that outcome: the run is over once its time is.
 */
const endReported = async (end: () => Promise<void>) => {
  const ended = await Result.tryPromise({ try: end, catch: (cause) => cause });
  if (ended.isErr()) {
    observeFailure(ended.error, { sink: RUN_END_FAILED });
  }
};

/**
 * Work on a member's run, which ends when the work fails. The caller gets that
 * failure as it is.
 */
const endRunOnFailure = async <T>(
  work: () => Promise<T>,
  end: () => Promise<void>,
): Promise<T> => {
  const working = work();
  const worked = await Result.tryPromise({
    try: async () => await working,
    catch: (cause) => cause,
  });
  if (worked.isErr()) {
    await endReported(end);
  }
  return await working;
};

/** Use live membership and the same binding reach as interactive review. */
const mayEdit = async (
  { organizationId, skillId }: Job,
  userId: SafeId<"user">,
) => {
  const scoped = createRootMembershipScopedDb({ organizationId, userId });
  const access = await scoped(
    async (tx) =>
      await memberSkillEditAccess(tx, { organizationId, skillId, userId }),
  );
  return access === "content";
};

// A background transaction has no caller. While holding the skill lock,
// check the writer's current grants and matter access under their own role.
const mayStillEdit = async (
  tx: Transaction,
  { organizationId, skillId }: Pick<Job, "organizationId" | "skillId">,
  userId: SafeId<"user">,
) =>
  (await runScopedWorkInTransaction({
    tx,
    organizationId,
    userId,
    workspaceScope: {
      type: WORKSPACE_ACCESS_MODE.membership,
      serverValidatedWorkspaceIds: [],
    },
    fn: async (scoped) =>
      await memberSkillEditAccess(scoped, { organizationId, skillId, userId }),
  })) === "content";

const activate = async (
  job: Job,
  { db, now, legislationDb = legislationPublicReadDb }: PublicationOptions,
) => {
  if (job.proposalId === null) {
    return "ineligible";
  }
  const predicate = and(
    eq(proposals.id, job.proposalId),
    eq(proposals.organizationId, job.organizationId),
    eq(proposals.skillId, job.skillId),
    eq(proposals.lawSignalId, job.signalId),
  );
  const [preview] = await db.select().from(proposals).where(predicate).limit(1);
  // The reviewer may still hold the proposal lock when the day rolls over.
  const prepared =
    preview?.status === "scheduled"
      ? await prepareSkillCitations(preview.body, legislationDb)
      : undefined;
  const reviewer = preview?.reviewerId
    ? brandPersistedUserId(preview.reviewerId)
    : null;
  const recordAuditEvent = createBackgroundAuditRecorder(
    lawWatchAuditBindings(job.organizationId),
  );
  return await withAggregateTransaction(db, async (tx) => {
    const skill = await lockSkillForPublication(tx, skillIdOf(job));
    const proposal = await lockSkillProposal(tx, predicate);
    if (!skill || !proposal || proposal.status !== "scheduled") {
      await retire(tx, job);
      return "inactive";
    }
    if (
      publicationTiming(proposal, now) !== "due" ||
      preview?.status !== "scheduled" ||
      prepared?.body !== proposal.body
    ) {
      return "deferred";
    }
    if (!(await retire(tx, job))) {
      return "lost";
    }
    const current = await loadLatestSkillRevision(tx, job);
    if (
      current?.id !== proposal.baseRevisionId ||
      reviewer === null ||
      reviewer !== proposal.reviewerId ||
      !(await mayStillEdit(tx, job, reviewer))
    ) {
      const move = await transition({
        tx,
        spec: SKILL_PROPOSAL_TRANSITIONS,
        id: proposal.id,
        options: { from: ["scheduled"], to: "stale" },
        recordTransitionAuditEvent: async () =>
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.REVIEW,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
            resourceId: proposal.id,
            changes: { status: { old: "scheduled", new: "stale" } },
            metadata: { skillId: job.skillId },
          }),
      });
      if (move.type === "stale") {
        return tx.rollback();
      }
      return "stale";
    }
    await publishSkillProposal(tx, {
      organizationId: job.organizationId,
      skillId: job.skillId,
      previousBody: skill.body,
      proposal,
      prepared,
      reviewerId: reviewer,
      decidedAt: proposal.decidedAt ?? now,
      recordAuditEvent,
    });
    return "published";
  });
};

const MAX_DRAFT_ATTEMPTS = 6;
const draftAuthor = async (
  job: Job,
  db: Options["db"],
  author: SafeId<"user">,
) => {
  if (await mayEdit(job, author)) {
    return author;
  }
  // Each attempt tries one manager. No more candidates can be reached within the retry budget.
  const candidates = await readLeading(
    db
      .select({ userId: member.userId })
      .from(member)
      .where(
        and(
          eq(member.organizationId, job.organizationId),
          inArray(member.role, [...ORGANIZATION_MANAGEMENT_ROLES]),
        ),
      )
      .orderBy(asc(member.id)),
    MAX_DRAFT_ATTEMPTS,
  );
  const candidate = candidates.at(
    (job.attempts - 1) % Math.max(1, candidates.length),
  );
  if (!candidate) {
    return null;
  }
  const id = brandPersistedUserId(candidate.userId);
  return (await mayEdit(job, id)) ? id : null;
};

/** Whether the signal already led to a proposal, whichever way it was stored. */
const alreadyProposed = async (
  db: Pick<SchedulerDb | Transaction, "select">,
  { organizationId, skillId, signalId }: Job,
) => {
  const stored = await db
    .select({ id: proposals.id })
    .from(proposals)
    .where(
      and(
        eq(proposals.organizationId, organizationId),
        eq(proposals.skillId, skillId),
        eq(proposals.lawSignalId, signalId),
      ),
    )
    .limit(1);
  return stored.length > 0;
};

/** The skill, its citation and the change in the law a draft starts from. */
const draftSource = async (db: Options["db"], job: Job) => {
  const [source] = await db
    .select({
      body: skills.body,
      authorId: skills.userId,
      citation: citations,
      evidence: signals.evidence,
    })
    .from(skills)
    .innerJoin(
      citations,
      and(
        eq(citations.id, job.citationId),
        eq(citations.skillId, skills.id),
        eq(citations.organizationId, skills.organizationId),
      ),
    )
    .innerJoin(
      signals,
      and(
        eq(signals.id, job.signalId),
        eq(signals.organizationId, skills.organizationId),
      ),
    )
    .where(skillPredicate(job))
    .limit(1);
  return source;
};

/** What a draft says to a model, whichever place answers it. */
type DraftRequest = Omit<
  Parameters<typeof draftSkillLawProposal>[0],
  "startCall" | "userId"
>;
type DraftedLawProposal = Awaited<ReturnType<typeof draftSkillLawProposal>>;
type DraftRefusal = Extract<DraftedLawProposal, { status: "error" }>["error"];
type LawRevision = Extract<DraftedLawProposal, { status: "ok" }>["value"];

/** What the members' computers made of a draft. */
type ComputerDraft =
  | { type: "drafted"; revision: LawRevision; member: LawMember }
  /** The answer settles the draft, or the try ends without one. */
  | { type: "refused"; reason: DraftRefusal["reason"] }
  /** No run began: no computer took the draft. */
  | { type: "not_asked"; gap: ComputerGap; resumesAt: Date | null }
  /** A run began and gave no answer that can be used. */
  | { type: "failed"; gap: ComputerGap }
  /** The member ended their part: the draft is the next one's. */
  | { type: "member_ended" };

type OnComputerOptions = Pick<
  DraftOptions,
  "db" | "generateOnComputer" | "now" | "readComputer"
> & { authorId: SafeId<"user">; request: DraftRequest };

/** How long a draft waits when a call was refused for a passing reason. */
const REFUSED_FOR_NOW_MS = 5 * MINUTE_MS;

/** A call refused before its run began: the next member may be asked. */
type RefusedCall = {
  type: "call_refused";
  userId: SafeId<"user">;
  gap: ComputerGap;
  resumesAt: Date;
};

const earliest = (times: readonly (Date | null)[]) =>
  times
    .filter((time) => time !== null)
    .toSorted((a, b) => a.getTime() - b.getTime())
    .at(0) ?? null;

/** Asks one member's computer for the draft. */
const askMemberComputer = async (
  job: Job,
  owner: LawMember,
  {
    db,
    generateOnComputer = generateOnMemberComputer,
    now,
    request,
  }: OnComputerOptions,
): Promise<ComputerDraft | RefusedCall> => {
  const run: {
    /** Holds the member's computer; the run's own id once it was taken. */
    id: string;
    held: "not_yet" | "held";
    refusal: ComputerRefusal | null;
  } = { id: Bun.randomUUIDv7(), held: "not_yet", refusal: null };
  // Only a run that was held is over. Without one nothing changed for the
  // drafts that wait, and waking them would only wake this one again.
  const end = async () => {
    if (run.held === "held") {
      await endMemberRun(db, { member: owner, runId: run.id }, now());
    }
  };
  const result = await endRunOnFailure(
    async () =>
      await draftSkillLawProposal(
        {
          ...request,
          userId: owner.userId,
          startCall: async () => {
            if (!(await mayEdit(job, owner.userId))) {
              return false;
            }
            const at = now();
            const started = await startCall(job, {
              db,
              now: at,
              place: async (tx) =>
                run.held === "held" ||
                (await holdLawRun(tx, {
                  member: owner,
                  runId: run.id,
                  until: job.runAt,
                  now: at,
                }))
                  ? { type: "computer", userId: owner.userId, runId: run.id }
                  : null,
            });
            if (started) {
              run.held = "held";
              announceLawComputerChanged(owner);
            }
            return started;
          },
        },
        async (input) => {
          const generated = await generateOnComputer(input, async (runId) => {
            const kept = await replaceLawRun(db, {
              member: owner,
              runId: run.id,
              next: runId,
            });
            if (!kept) {
              return { type: "stopped_by_member" };
            }
            run.id = runId;
            return null;
          });
          if (generated.isErr()) {
            run.refusal = generated.error;
          }
          return generated;
        },
      ),
    end,
  );
  if (result.isOk()) {
    // Still to be saved, on the member's agreement at that time: a draft that
    // was written keeps its run until then.
    return { type: "drafted", revision: result.value, member: owner };
  }
  await endReported(end);
  const { reason } = result.error;
  switch (reason) {
    case "held":
      return { type: "member_ended" };
    case "stale_passage":
    case "unchanged":
    case "figure_unclear":
    case "cancelled":
      return { type: "refused", reason };
    case "generation_failed":
    case "invalid_output":
      break;
    default:
      reason satisfies never;
      return panic("Unknown reason a law change was not drafted");
  }
  const gap = run.refusal?.gap ?? { type: "invalid_answer" };
  if (run.held === "not_yet") {
    // No computer reports the end of such a refusal, so the draft has a time.
    const at = now();
    return {
      type: "call_refused",
      userId: owner.userId,
      gap,
      resumesAt:
        run.refusal?.askAgain === "tomorrow"
          ? nextUtcDay(at)
          : new Date(at.getTime() + REFUSED_FOR_NOW_MS),
    };
  }
  const goesOn =
    (await memberTakesLawRuns(db, owner, now())) &&
    (await mayEdit(job, owner.userId));
  return goesOn ? { type: "failed", gap } : { type: "member_ended" };
};

/** Asks the next computer a call of this try was not refused for. */
const askNextComputer = async (
  job: Job,
  options: OnComputerOptions,
  refused: readonly SafeId<"user">[],
): Promise<ComputerDraft | RefusedCall> => {
  const {
    authorId,
    db,
    now,
    readComputer = async (reader) => await readLawComputerSide(reader),
  } = options;
  const choice = await chooseLawComputer(db, {
    organizationId: job.organizationId,
    authorId,
    mayEdit: async (candidate) => await mayEdit(job, candidate),
    readComputer,
    now: now(),
    refused,
  });
  return choice.type === "none"
    ? { type: "not_asked", gap: choice.gap, resumesAt: choice.resumesAt }
    : await askMemberComputer(job, choice.member, options);
};

/** Asks the members' computers in turn, until a run began or none is left. */
const draftOnComputer = async (
  job: Job,
  options: OnComputerOptions,
): Promise<ComputerDraft> => {
  const calls: RefusedCall[] = [];
  let asked: ComputerDraft | RefusedCall;
  do {
    // db-await-in-loop: one member after the other, and only while calls are refused
    asked = await askNextComputer(
      job,
      options,
      calls.map((call) => call.userId),
    );
    if (asked.type === "call_refused") {
      calls.push(asked);
    }
  } while (asked.type === "call_refused");
  return asked.type === "not_asked"
    ? {
        type: "not_asked",
        gap: calls.at(0)?.gap ?? asked.gap,
        resumesAt: earliest([
          asked.resumesAt,
          ...calls.map(({ resumesAt }) => resumesAt),
        ]),
      }
    : asked;
};

type SaveOptions = DraftClock & {
  revision: LawRevision;
  /** The member whose computer wrote it; null for the organization's model. */
  member: LawMember | null;
  source: LawChangeSource;
};

type StandsOptions = {
  writer: LawMember;
  skillId: SafeId<"agentSkill">;
  execution: LawRevision["execution"];
};

/**
 * Whether the member's answer is still theirs to give: the run is theirs until
 * they stop it, take the agreement back or leave, and all that let it start
 * holds now.
 */
const answerStands = async (
  tx: Transaction,
  { writer, skillId, execution }: StandsOptions,
) =>
  execution.target === "desktop" &&
  (await endLawRun(tx, { member: writer, runId: execution.runId })) &&
  (await mayStillEdit(
    tx,
    { organizationId: writer.organizationId, skillId },
    writer.userId,
  )) &&
  (await memberMayUseAI(tx, writer.organizationId, writer.userId)) &&
  (await readComputerAccessIn(tx, writer)) === "allowed";

/** Stores a draft as the signal's one proposal, if it may still be one. */
const saveDraft = async (
  job: Job,
  { db, now, revision, member: writer, source }: SaveOptions,
) => {
  const { organizationId, skillId, signalId } = job;
  const { body, citation, evidence } = source;
  const { execution } = revision;
  return await withAggregateTransaction(db, async (tx) => {
    const recordAuditEvent = createBackgroundAuditRecorder(
      lawWatchAuditBindings(organizationId),
    );
    // Off means off. An AI action a member started may finish on a computer
    // after its switch went off; nobody asked for this one, so an answer that
    // comes after a switch went off is not stored. The settings stay as read
    // here until the proposal is.
    await withAggregateLock({
      aggregate: "organizationSettings",
      id: organizationId,
      mode: "share",
      tx,
    });
    const skill = await lockSkillForPublication(tx, skillIdOf(job));
    const [pin] = await tx
      .select({ id: citations.id })
      .from(citations)
      .where(
        and(
          eq(citations.id, citation.id),
          eq(citations.skillId, skillId),
          eq(citations.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!skill || skill.body !== body || !pin) {
      await retire(tx, job);
      return "superseded";
    }
    if (await dropUnwantedDraft(tx, signalId, now())) {
      return "switched_off";
    }
    if (
      writer !== null &&
      !(await answerStands(tx, { writer, skillId, execution }))
    ) {
      await returnTry(tx, job, now());
      return "member_ended";
    }
    if (!(await retire(tx, job))) {
      return "lost";
    }
    // Retiring the job holds its row, so no other worker saves beside this one.
    if (await alreadyProposed(tx, job)) {
      return "already_proposed";
    }
    const timing = {
      publishAt: evidence.inForce,
      lawCountry: citation.country,
    };
    const [proposal] = await tx
      .insert(proposals)
      .values({
        organizationId,
        skillId,
        baseRevisionId: citation.revisionId,
        body: revision.body,
        summary: revision.summary,
        status: "proposed",
        lawSignalId: signalId,
        ...timing,
      })
      // No target: the unique index of a signal's proposal is built after the
      // rollout, and naming it would refuse every insert until then.
      .onConflictDoNothing()
      .returning({ id: proposals.id });
    if (!proposal) {
      return "already_proposed";
    }
    const savedAt = now();
    // The proposal keeps where it was written.
    await recordAIExecution(tx, {
      organizationId,
      subject: { type: "skill_proposal", id: proposal.id, workspaceId: null },
      record: execution,
    });
    await tx
      .update(signals)
      .set({
        evidence: { ...evidence, proposalId: proposal.id },
        updatedAt: savedAt,
      })
      .where(
        and(
          eq(signals.id, signalId),
          eq(signals.organizationId, organizationId),
        ),
      );
    announceSignalSetChanged(organizationId);
    const at = publicationInstant(timing);
    if (at !== null && at > savedAt) {
      await tx.insert(jobs).values({
        organizationId,
        skillId,
        signalId,
        citationId: citation.id,
        proposalId: proposal.id,
        runAt: at,
      });
    }
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      resourceId: proposal.id,
      changes: { status: { old: null, new: "proposed" } },
      metadata: { skillId, signalId, baseRevisionId: citation.revisionId },
    });
    return "drafted";
  });
};

/** Whether the organization has its own AI key for these drafts. */
const readOwnKey = async (
  db: Options["db"],
  organizationId: SafeId<"organization">,
) =>
  (
    await db
      .select({ id: organizationSettings.id })
      .from(organizationSettings)
      .where(
        and(
          eq(organizationSettings.organizationId, organizationId),
          isNotNull(organizationSettings.aiConfigEncrypted),
        ),
      )
      .limit(1)
  ).length > 0;

const draft = async (job: LeasedJob, options: DraftOptions) => {
  const {
    db,
    generate,
    legislationDb = legislationPublicReadDb,
    now,
    signal,
  } = options;
  const { organizationId, skillId } = job;
  const stored = await draftSource(db, job);
  const finish = async () =>
    await withAggregateTransaction(db, async (tx) => await retire(tx, job));
  if (
    !stored ||
    stored.evidence.kind !== SIGNAL_KIND.LAW_CHANGE ||
    stored.evidence.skillId !== skillId ||
    stored.evidence.proposalId
  ) {
    await finish();
    return "inactive";
  }
  if (await alreadyProposed(db, job)) {
    await finish();
    return "already_proposed";
  }
  const { citation, body, evidence } = stored;
  const source = { citation, body, evidence };
  // The applied document identifies the source shared by all versions of this work.
  const [allowed] = await legislationDb(
    async (tx) =>
      await tx
        .select({ id: legislationDocuments.id })
        .from(legislationDocuments)
        .where(
          and(
            eq(legislationDocuments.id, citation.documentId),
            derivedAiLegislationVersion,
          ),
        )
        .limit(1),
  );
  if (!allowed) {
    await finish();
    return "restricted";
  }
  const passages = await db
    .select({ passage: citations.passage })
    .from(citations)
    .where(
      and(
        eq(citations.organizationId, organizationId),
        eq(citations.skillId, skillId),
        eq(citations.revisionId, citation.revisionId),
        eq(citations.country, citation.country),
        eq(citations.eli, citation.eli),
        eq(citations.anchor, citation.anchor),
      ),
    )
    .limit(evidence.passageCount);
  const authorId = brandPersistedUserId(stored.authorId);
  const request: DraftRequest = {
    organizationId,
    body,
    evidence,
    passages: passages.map((row) => row.passage),
    signal,
  };
  const settle = async (reason: DraftRefusal["reason"]) => {
    if (reason === "held") {
      await giveBack(job, { db, now });
    }
    if (
      reason === "unchanged" ||
      reason === "figure_unclear" ||
      reason === "stale_passage"
    ) {
      await finish();
    }
    return reason;
  };
  const onComputer = await draftOnComputer(job, {
    ...options,
    authorId,
    request,
  });
  switch (onComputer.type) {
    case "drafted": {
      const { member: writer, revision } = onComputer;
      const end = async () => {
        if (revision.execution.target === "desktop") {
          const { runId } = revision.execution;
          await endMemberRun(db, { member: writer, runId }, now());
        }
      };
      const outcome = await endRunOnFailure(
        async () =>
          await saveDraft(job, { db, now, revision, member: writer, source }),
        end,
      );
      await endReported(end);
      return outcome;
    }
    case "refused":
      return await settle(onComputer.reason);
    case "member_ended":
      await giveBack(job, { db, now });
      return "member_ended";
    case "not_asked":
    case "failed":
      break;
    default:
      onComputer satisfies never;
      return panic("Unknown outcome of a draft on a member's computer");
  }
  if (!(await readOwnKey(db, organizationId))) {
    if (onComputer.type === "failed") {
      await retryWithinWait(job, db);
      return "computer_failed";
    }
    await waitForComputer(job, onComputer.resumesAt, { db, now });
    return "waiting";
  }
  const userId = await draftAuthor(job, db, authorId);
  if (!userId) {
    return "deferred";
  }
  const written = await draftSkillLawProposal(
    {
      ...request,
      userId,
      startCall: async () =>
        await startCall(job, {
          db,
          now: now(),
          place: async () => await Promise.resolve({ type: "cloud" }),
        }),
    },
    generate,
  );
  if (written.isErr()) {
    return await settle(written.error.reason);
  }
  const { execution, ...revision } = written.value;
  return await saveDraft(job, {
    db,
    now,
    revision: {
      ...revision,
      // The proposal says why no member's computer wrote it.
      execution:
        execution.target === "cloud"
          ? { ...execution, fallbackReason: recordedReason(onComputer.gap) }
          : execution,
    },
    member: null,
    source,
  });
};

/**
 * Drafts the proposal of one signal when its job is due and may start. A ring
 * that comes twice, or too late, finds nothing to do.
 */
export const runSkillLawDraft = async (options: DraftOptions) => {
  const { db, now, signalId } = options;
  const job = await withAggregateTransaction(db, async (tx) => {
    const claimedAt = now();
    await dropUnwantedDraft(tx, signalId, claimedAt);
    return await claim(tx, {
      work: and(eq(jobs.signalId, signalId), startableDraft(tx, claimedAt)),
      now: claimedAt,
      leaseMs: DRAFT_LEASE_MS,
      also: waitsForComputer(tx, claimedAt),
    });
  });
  if (!job) {
    return "idle";
  }
  if (job.attempts > MAX_DRAFT_ATTEMPTS) {
    const removed = await withAggregateTransaction(
      db,
      async (tx) => await retire(tx, job),
    );
    if (removed) {
      logger.warn("skill.law_draft_exhausted", {
        attempts: MAX_DRAFT_ATTEMPTS,
      });
    }
    return "exhausted";
  }
  return await draft(job, options);
};

/** Publishes the oldest accepted change whose day has come. */
export const runDueSkillLawPublication = async (
  options: PublicationOptions,
) => {
  const { db, now, signalId } = options;
  const job = await withAggregateTransaction(
    db,
    async (tx) =>
      await claim(tx, {
        work: and(
          isNotNull(jobs.proposalId),
          sql`${jobs.runAt} <= ${now.toISOString()}::timestamptz`,
          signalId === undefined ? undefined : eq(jobs.signalId, signalId),
        ),
        now,
        leaseMs: PUBLICATION_LEASE_MS,
      }),
  );
  return job === undefined ? "idle" : await activate(job, options);
};

import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";

import { SIGNAL_KIND } from "@stll/api-contract/signals";
import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import {
  agentSkillCitations as citations,
  agentSkillLawJobs as jobs,
  agentSkillProposals as proposals,
  agentSkills as skills,
  legislationDocuments,
  signals,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import {
  draftSkillLawProposal,
  type GenerateLawRevision,
} from "@/api/lib/agent-skills/law-proposal-draft";
import {
  publicationInstant,
  publicationTiming,
} from "@/api/lib/agent-skills/law-publication-date";
import {
  dropUnwantedDrafts,
  lawWatchAuditBindings,
  startableDraft,
  startLawSuggestionCall,
} from "@/api/lib/agent-skills/law-suggestions";
import { memberSkillEditAccess } from "@/api/lib/agent-skills/member-edit-access";
import { publishSkillProposal } from "@/api/lib/agent-skills/publish-proposal";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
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
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readLeading } from "@/api/lib/db/read-bounded";
import { SKILL_PROPOSAL_TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import { derivedAiLegislationVersion } from "@/api/lib/legal-search/legislation-redistribution";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { logger } from "@/api/lib/observability/logger";
import { announceSignalSetChanged } from "@/api/lib/resource-realtime";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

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
};
type DraftClock = Pick<DraftOptions, "db" | "now">;
type PublicationOptions = Options & {
  now: Date;
  signalId?: SafeId<"signal">;
};

const skillPredicate = (job: Job) =>
  and(
    eq(skills.id, job.skillId),
    eq(skills.organizationId, job.organizationId),
  );
const claimed = (job: Job) =>
  and(
    eq(jobs.signalId, job.signalId),
    eq(jobs.organizationId, job.organizationId),
    eq(jobs.attempts, job.attempts),
    job.proposalId === null
      ? isNull(jobs.proposalId)
      : eq(jobs.proposalId, job.proposalId),
  );

/** Moves the lease of the try `job` was read at; undefined once another has it. */
const moveLease = async (
  tx: Transaction,
  job: Job,
  next: Pick<Job, "attempts" | "runAt">,
) => {
  // audit: skip - a lease is internal coordination. Drafting and publication audit their durable effects.
  const [lease] = await tx
    .update(jobs)
    .set(next)
    .where(claimed(job))
    .returning();
  return lease;
};

/** Leases the oldest job `work` admits. A crash or a failed model call leaves a
 * bounded retry delay, and a late worker cannot commit after another worker
 * has reclaimed the job. The first delay outlasts a draft: its model call,
 * repeats included, ends at a deadline well below it. */
const claim = async (tx: Transaction, work: SQL | undefined, now: Date) => {
  const [candidate] = await tx
    .select()
    .from(jobs)
    .where(work)
    .orderBy(asc(jobs.runAt), asc(jobs.signalId))
    .limit(1);
  if (!candidate) {
    return undefined;
  }
  const delayMinutes = Math.min(360, 5 * 2 ** Math.min(candidate.attempts, 7));
  return await moveLease(tx, candidate, {
    attempts: candidate.attempts + 1,
    runAt: new Date(now.getTime() + delayMinutes * 60_000),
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

/** No model call started, so the try is given back and the job waits again. */
const giveBack = async (job: Job, { db, now }: DraftClock) => {
  await withAggregateTransaction(db, async (tx) => {
    await moveLease(tx, job, { attempts: job.attempts - 1, runAt: now() });
  });
};

/** Counts each model request on the day it leaves. */
const callStarter =
  ({ organizationId, signalId, skillId }: Job, { db, now }: DraftClock) =>
  async () =>
    await withAggregateTransaction(
      db,
      async (tx) =>
        await startLawSuggestionCall(tx, {
          organizationId,
          signalId,
          skillId,
          now: now(),
        }),
    );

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
  const authorized = reviewer !== null && (await mayEdit(job, reviewer));
  const recordAuditEvent = createBackgroundAuditRecorder(
    lawWatchAuditBindings(job.organizationId),
  );
  return await withAggregateTransaction(db, async (tx) => {
    const skill = await lockSkillForPublication(tx, skillPredicate(job));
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
      !authorized ||
      reviewer !== proposal.reviewerId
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

const draft = async (
  job: Job,
  {
    db,
    legislationDb = legislationPublicReadDb,
    signal,
    generate,
    now,
  }: DraftOptions,
) => {
  const { organizationId, skillId, signalId } = job;
  const source = await draftSource(db, job);
  const finish = async () =>
    await withAggregateTransaction(db, async (tx) => await retire(tx, job));
  if (
    !source ||
    source.evidence.kind !== SIGNAL_KIND.LAW_CHANGE ||
    source.evidence.skillId !== skillId ||
    source.evidence.proposalId
  ) {
    await finish();
    return "inactive";
  }
  if (await alreadyProposed(db, job)) {
    await finish();
    return "already_proposed";
  }
  const { citation, body, evidence } = source;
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
  const userId = await draftAuthor(
    job,
    db,
    brandPersistedUserId(source.authorId),
  );
  if (!userId) {
    return "deferred";
  }
  const result = await draftSkillLawProposal(
    {
      organizationId,
      userId,
      body,
      evidence,
      passages: passages.map((row) => row.passage),
      signal,
      startCall: callStarter(job, { db, now }),
    },
    generate,
  );
  if (result.isErr()) {
    if (result.error.reason === "held") {
      await giveBack(job, { db, now });
    }
    if (
      result.error.reason === "unchanged" ||
      result.error.reason === "stale_passage"
    ) {
      await finish();
    }
    return result.error.reason;
  }
  return await withAggregateTransaction(db, async (tx) => {
    const recordAuditEvent = createBackgroundAuditRecorder(
      lawWatchAuditBindings(organizationId),
    );
    const skill = await lockSkillForPublication(tx, skillPredicate(job));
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
        body: result.value.body,
        summary: result.value.summary,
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
      record: result.value.execution,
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

/**
 * Drafts the proposal of one signal when its job is due and may start. A ring
 * that comes twice, or too late, finds nothing to do.
 */
export const runSkillLawDraft = async (options: DraftOptions) => {
  const { db, now, signalId } = options;
  const job = await withAggregateTransaction(db, async (tx) => {
    await dropUnwantedDrafts(tx, { signalId });
    const claimedAt = now();
    return await claim(
      tx,
      and(eq(jobs.signalId, signalId), startableDraft(tx, claimedAt)),
      claimedAt,
    );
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
      await claim(
        tx,
        and(
          isNotNull(jobs.proposalId),
          sql`${jobs.runAt} <= ${now.toISOString()}::timestamptz`,
          signalId === undefined ? undefined : eq(jobs.signalId, signalId),
        ),
        now,
      ),
  );
  return job === undefined ? "idle" : await activate(job, options);
};

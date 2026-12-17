import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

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
import { canEditActiveSkill } from "@/api/lib/agent-skills/access";
import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import {
  draftSkillLawProposal,
  type GenerateLawRevision,
} from "@/api/lib/agent-skills/law-proposal-draft";
import {
  publicationInstant,
  publicationTiming,
} from "@/api/lib/agent-skills/law-publication-date";
import { publishSkillProposal } from "@/api/lib/agent-skills/publish-proposal";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import {
  permitsSkillReview,
  skillTier,
  visibleSkillTier,
} from "@/api/lib/agent-skills/skill-tier";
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
import { readCapped } from "@/api/lib/db/read-bounded";
import { SKILL_PROPOSAL_TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import { derivedAiLegislationVersion } from "@/api/lib/legal-search/legislation-redistribution";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { isMemberRole } from "@/api/lib/member-roles";
import { logger } from "@/api/lib/observability/logger";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";

type Job = typeof jobs.$inferSelect;
type Options = {
  db: SchedulerDb;
  now: Date;
  signal?: AbortSignal;
  legislationDb?: LegislationReadDb;
  generate?: GenerateLawRevision;
  signalId?: SafeId<"signal">;
};

const auditBindings = (organizationId: Job["organizationId"]) =>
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

/** Lease one item. A crash or a failed model call leaves a bounded retry delay,
 * and a late worker cannot commit after another worker has reclaimed it. */
const claim = async ({ db, now, signalId }: Options) =>
  await withAggregateTransaction(db, async (tx) => {
    const [candidate] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          sql`${jobs.runAt} <= ${now.toISOString()}::timestamptz`,
          signalId === undefined ? undefined : eq(jobs.signalId, signalId),
        ),
      )
      .orderBy(asc(jobs.runAt), asc(jobs.signalId))
      .limit(1);
    if (!candidate) {
      return undefined;
    }
    const delayMinutes = Math.min(
      360,
      5 * 2 ** Math.min(candidate.attempts, 7),
    );
    // audit: skip - a lease is internal coordination. Drafting and publication audit their durable effects.
    const [lease] = await tx
      .update(jobs)
      .set({
        attempts: candidate.attempts + 1,
        runAt: new Date(now.getTime() + delayMinutes * 60_000),
      })
      .where(
        and(
          claimed(candidate),
          sql`${jobs.runAt} <= ${now.toISOString()}::timestamptz`,
        ),
      )
      .returning();
    return lease;
  });

const retire = async (tx: Transaction, job: Job) => {
  // audit: skip - completion drops only the worker's own lease.
  const [removed] = await tx
    .delete(jobs)
    .where(claimed(job))
    .returning({ id: jobs.signalId });
  return removed !== undefined;
};

/** Use live membership and the same binding reach as interactive review. */
const readEditorTier = async (job: Job, userId: SafeId<"user">) => {
  const scoped = createRootMembershipScopedDb({
    organizationId: job.organizationId,
    userId,
  });
  const [entry] = await scoped(
    async (tx) =>
      await tx
        .select({
          databaseTier: visibleSkillTier,
          role: member.role,
          origin: skills.origin,
          scope: skills.scope,
          skillUserId: skills.userId,
          boundClientId: skills.boundClientId,
          boundWorkspaceId: skills.boundWorkspaceId,
        })
        .from(skills)
        .innerJoin(
          member,
          and(
            eq(member.organizationId, skills.organizationId),
            eq(member.userId, userId),
          ),
        )
        .where(skillPredicate(job))
        .limit(1),
  );
  if (!entry || !isMemberRole(entry.role)) {
    return null;
  }
  const memberRole = sessionMemberRole(entry.role);
  if (!canEditActiveSkill({ ...entry, memberRole, userId })) {
    return null;
  }
  return skillTier({
    skill: { ...entry, userId: entry.skillUserId },
    memberRole,
    userId,
  });
};

const activate = async (
  job: Job,
  { db, now, legislationDb = legislationPublicReadDb }: Options,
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
    auditBindings(job.organizationId),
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
      reviewer === null ||
      reviewer === proposal.authorId ||
      !permitsSkillReview(
        await readEditorTier(job, reviewer),
        skill.reviewPolicy,
      ) ||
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
  if (await readEditorTier(job, author)) {
    return author;
  }
  // Each attempt tries one manager. No more candidates can be reached within the retry budget.
  const { rows: candidates } = await readCapped(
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
  return (await readEditorTier(job, id)) ? id : null;
};

const draft = async (
  job: Job,
  {
    db,
    legislationDb = legislationPublicReadDb,
    signal,
    generate,
    now,
  }: Options,
) => {
  const { organizationId, skillId, signalId } = job;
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
        eq(signals.id, signalId),
        eq(signals.organizationId, skills.organizationId),
      ),
    )
    .where(skillPredicate(job))
    .limit(1);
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
    },
    generate,
  );
  if (result.isErr()) {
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
      auditBindings(organizationId),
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
      .returning({ id: proposals.id });
    if (!proposal) {
      return tx.rollback();
    }
    await tx
      .update(signals)
      .set({
        evidence: { ...evidence, proposalId: proposal.id },
        updatedAt: now,
      })
      .where(
        and(
          eq(signals.id, signalId),
          eq(signals.organizationId, organizationId),
        ),
      );
    const at = publicationInstant(timing);
    if (at !== null && at > now) {
      await tx.insert(jobs).values({
        organizationId,
        skillId,
        signalId,
        citationId: citation.id,
        proposalId: proposal.id,
        runAt: at,
      });
    }
    if (result.value.execution !== null) {
      await recordAIExecution(tx, {
        organizationId,
        subject: { type: "skill_proposal", id: proposal.id, workspaceId: null },
        record: result.value.execution,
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

export const runSkillLawProposal = async (options: Options) => {
  const job = await claim(options);
  if (!job) {
    return "idle";
  }
  if (job.proposalId === null && job.attempts > MAX_DRAFT_ATTEMPTS) {
    const removed = await withAggregateTransaction(
      options.db,
      async (tx) => await retire(tx, job),
    );
    if (removed) {
      logger.warn("skill.law_draft_exhausted", {
        attempts: MAX_DRAFT_ATTEMPTS,
      });
    }
    return "exhausted";
  }
  return job.proposalId === null
    ? await draft(job, options)
    : await activate(job, options);
};

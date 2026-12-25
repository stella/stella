import { panic } from "better-result";
import {
  and,
  asc,
  countDistinct,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNull,
} from "drizzle-orm";

import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_SEVERITY,
} from "@stll/api-contract/signals";
import { decideStart } from "@stll/db-load-gate/health";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import {
  agentSkillCitations as citations,
  agentSkillLawJobs,
  legislationWorkChanges as changes,
  organizationSettings,
} from "@/api/db/schema";
import {
  lawChangeDedupeKey,
  provisionKey,
} from "@/api/lib/agent-skills/law-change-key";
import { readSkillLawChanges } from "@/api/lib/agent-skills/law-history";
import { runDueSkillLawPublication } from "@/api/lib/agent-skills/law-proposals";
import { ringDueLawSuggestions } from "@/api/lib/agent-skills/law-suggestion-queue";
import { lawSuggestionsRun } from "@/api/lib/agent-skills/law-suggestions";
import {
  lockSkillCitation,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  readBounded,
  readCapped,
  readLeading,
} from "@/api/lib/db/read-bounded";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import { emitSignals, type NewSignal } from "@/api/lib/signals/emit";

export const SKILL_LAW_WATCH_TASK = "agentSkills.watchLawChanges";
export const WORK_PAGE = 256;
const CITATION_PAGE = 8;
type Work = typeof changes.$inferSelect;
type Citation = typeof citations.$inferSelect;
type LawJob = typeof agentSkillLawJobs.$inferInsert;
/** One organization's signals of a run, and the job each one starts. */
type OrganizationProposals = {
  signals: NewSignal[];
  jobs: Map<string, Pick<LawJob, "skillId" | "citationId">>;
};

/** The citations of organizations that take law suggestions now. */
const watchedCitation = (db: Pick<SchedulerDb, "select">) =>
  exists(
    db
      .select({ id: organizationSettings.id })
      .from(organizationSettings)
      .where(
        and(
          eq(organizationSettings.organizationId, citations.organizationId),
          lawSuggestionsRun(),
        ),
      ),
  );

const workMatch = (db: SchedulerDb, work: Work) =>
  and(
    watchedCitation(db),
    eq(citations.country, work.country),
    eq(citations.eli, work.eli),
    work.skillCursor === null
      ? undefined
      : (work.skillVersion === null ? gt : gte)(citations.id, work.skillCursor),
  );

const unchangedCursor = (work: Work) =>
  and(
    eq(changes.id, work.id),
    work.skillVersion === null
      ? isNull(changes.skillVersion)
      : eq(changes.skillVersion, work.skillVersion),
    work.skillCursor === null
      ? isNull(changes.skillCursor)
      : eq(changes.skillCursor, work.skillCursor),
  );

/** Queue ids are allocated before commit. A watermark could skip a late commit,
 * so only acknowledge the exact rows observed, with a cursor inside large works. */
export const watchSkillLawChanges = async (db: SchedulerDb) => {
  const { work, acknowledged } = await withAggregateTransaction(
    db,
    async (tx) => {
      // audit: skip - acknowledging uncited public work notifications is queue bookkeeping.
      const page = await readLeading(
        tx
          .select({
            work: changes,
            cited: exists(
              tx
                .select({ id: citations.id })
                .from(citations)
                .where(
                  and(
                    eq(citations.country, changes.country),
                    eq(citations.eli, changes.eli),
                    watchedCitation(tx),
                  ),
                ),
            ).mapWith(Boolean),
          })
          .from(changes)
          .orderBy(asc(changes.id)),
        WORK_PAGE,
      );
      const empty = page.filter((row) => !row.cited).map((row) => row.work.id);
      if (empty.length) {
        await tx.delete(changes).where(inArray(changes.id, empty));
      }
      const citedWork = page.find((row) => row.cited)?.work;
      return { work: citedWork, acknowledged: empty.length };
    },
  );
  if (!work) {
    return { acknowledged, inserted: 0, deferred: 0 };
  }
  const result = await processSkillLawChange(db, work, legislationPublicReadDb);
  return { ...result, acknowledged: acknowledged + result.acknowledged };
};

export const processSkillLawChange = async (
  db: SchedulerDb,
  work: Work,
  legislationDb: LegislationReadDb,
) => {
  const batchRead = await readCapped(
    db
      .select()
      .from(citations)
      .where(workMatch(db, work))
      .orderBy(asc(citations.id)),
    CITATION_PAGE,
  );
  const batch =
    batchRead.type === "complete" ? batchRead.rows : batchRead.shown;
  const observations = new Map<
    string,
    {
      citation: Citation;
      changes: Awaited<ReturnType<typeof readSkillLawChanges>>;
    }
  >();
  let resume: Pick<Work, "skillCursor" | "skillVersion"> | undefined;
  for (const citation of batch) {
    const key = provisionKey(citation);
    if (!observations.has(key)) {
      // db-await-in-loop: one bounded corpus read at a time outside the queue transaction
      const result = await readSkillLawChanges(
        citation,
        legislationDb,
        citation.id === work.skillCursor ? work.skillVersion : null,
      );
      observations.set(key, { citation, changes: result });
      if (result.isErr()) {
        break;
      }
      if (result.value.next) {
        resume = { skillCursor: citation.id, skillVersion: result.value.next };
        break;
      }
    }
  }
  return await withAggregateTransaction(db, async (tx) => {
    // audit: skip - the queue checkpoint is ephemeral. emitSignals records the durable events in this transaction.
    const [claimed] = await tx
      .delete(changes)
      .where(unchangedCursor(work))
      .returning({ id: changes.id });
    const requeue = async (
      position: Pick<Work, "skillCursor" | "skillVersion">,
    ) => {
      // audit: skip - preserve the cursor on interrupted queue work.
      await tx.insert(changes).values({
        country: work.country,
        eli: work.eli,
        changedAt: work.changedAt,
        ...position,
      });
    };
    let inserted = 0;
    if (!claimed) {
      return { acknowledged: 0, inserted, deferred: 0 };
    }
    // Read again: the switch may have been turned off during the corpus reads.
    const organizationIds = [
      ...new Set(
        [...observations.values()].map(
          ({ citation }) => citation.organizationId,
        ),
      ),
    ];
    const enabled = await readBounded(
      tx
        .select({
          organizationId: organizationSettings.organizationId,
          since: organizationSettings.lawSuggestionsEnabledAt,
        })
        .from(organizationSettings)
        .where(
          and(
            inArray(organizationSettings.organizationId, organizationIds),
            lawSuggestionsRun(),
          ),
        ),
      CITATION_PAGE,
    );
    if (enabled.type === "overflow") {
      return panic("An organization has more than one settings row");
    }
    const windows = new Map(
      enabled.rows.map((row) => [row.organizationId, row.since] as const),
    );
    const pending: LawJob[] = [];
    const proposals = new Map<
      Citation["organizationId"],
      OrganizationProposals
    >();
    let deferred = false;
    for (const { citation, changes: result } of observations.values()) {
      if (result.isErr()) {
        // Rotate a failed item behind other pending works, preserving its progress.
        deferred = true;
        break;
      }
      const { organizationId, skillId, provision, anchor, country, eli } =
        citation;
      const since = windows.get(organizationId) ?? null;
      // Only what the law changed from the day the switch was turned on.
      const items = result.value.items.filter(
        ({ recordedAt }) =>
          since !== null && (recordedAt ?? work.changedAt) >= since,
      );
      if (!items.length) {
        continue;
      }
      // Coalescing an edit can keep the revision id. Only the exact citation
      // row survives if the body stayed current during the corpus reads.
      // db-await-in-loop: lock each observed parent before publishing its evidence
      const [skill] = await lockSkillCitation(tx, organizationId, citation.id);
      if (!skill) {
        continue;
      }
      // db-await-in-loop: count all passages even when this work crosses a page
      const [passages] = await tx
        .select({ total: countDistinct(citations.passage) })
        .from(citations)
        .where(
          and(
            eq(citations.organizationId, organizationId),
            eq(citations.skillId, skillId),
            eq(citations.country, country),
            eq(citations.eli, eli),
            eq(citations.anchor, anchor),
          ),
        );
      if (passages === undefined || passages.total === 0) {
        continue;
      }
      const proposed: OrganizationProposals = proposals.get(organizationId) ?? {
        signals: [],
        jobs: new Map(),
      };
      proposals.set(organizationId, proposed);
      for (const change of items) {
        const dedupeKey = lawChangeDedupeKey(citation, change.versionKey);
        proposed.jobs.set(dedupeKey, { skillId, citationId: citation.id });
        proposed.signals.push({
          kind: SIGNAL_KIND.LAW_CHANGE,
          scoutKey: SCOUT_KEY.LAW_CHANGE,
          workspaceId: null,
          severity: SIGNAL_SEVERITY.NOTICE,
          confidence: null,
          title: provision.slice(0, 512),
          summary: skill.name,
          subject: { type: "none" },
          suggestions: [],
          evidence: {
            kind: SIGNAL_KIND.LAW_CHANGE,
            skillId,
            skillName: skill.name,
            proposalId: null,
            provision,
            passageCount: passages.total,
            previously: change.previously,
            now: change.now,
            inForce: change.inForce,
            transitional: change.transitional,
            versionKey: change.versionKey,
          },
          dedupeKey,
        });
      }
    }
    for (const [organizationId, proposed] of proposals) {
      // db-await-in-loop: one emission, and one announcement, per organization
      const emitted = await emitSignals({
        tx,
        organizationId,
        signals: proposed.signals,
      });
      for (const { id: signalId, dedupeKey } of emitted.inserted) {
        const job =
          proposed.jobs.get(dedupeKey) ??
          panic("A law signal landed under a key the run did not propose");
        pending.push({ signalId, organizationId, ...job });
      }
    }
    if (pending.length) {
      await tx.insert(agentSkillLawJobs).values(pending);
      inserted = pending.length;
    }
    if (deferred) {
      await requeue({
        skillCursor: work.skillCursor,
        skillVersion: work.skillVersion,
      });
      return { acknowledged: 0, inserted, deferred: 1 };
    }
    const last = batch.at(-1);
    if (!resume && batchRead.type === "partial" && last) {
      resume = { skillCursor: last.id, skillVersion: null };
    }
    if (resume) {
      await requeue(resume);
      return { acknowledged: 0, inserted, deferred: 0 };
    }
    return { acknowledged: 1, inserted, deferred: 0 };
  });
};

export const runSkillLawWatch: SchedulerTask = async ({
  dueAt,
  db,
  logger,
  signal,
}) => {
  const config = schedulerBackfillConfig();
  const verdict = await createDatabaseLoadVerdictReader({
    db: {
      transaction: async (work) => await withAggregateTransaction(db, work),
    },
    warn: logger.warn,
    tableName: "legislation_work_changes",
    config,
  })();
  if (decideStart(verdict, "backfill_batch", config).decision === "wait") {
    logger.info("scheduler.skill_law_watch_held", { verdict: verdict.kind });
    return;
  }
  signal.throwIfAborted();
  const result = await watchSkillLawChanges(db);
  // audit: skip — queue observations are recorded by the signal event owner
  logger.info("scheduler.skill_law_watch", result);
  signal.throwIfAborted();
  const now = dueAt.claimedAtDate();
  const outcome = await runDueSkillLawPublication({ db, now });
  logger.info("scheduler.skill_law_publication", { outcome });
  signal.throwIfAborted();
  const rung = await ringDueLawSuggestions({ db, now });
  logger.info("scheduler.skill_law_drafts_rung", { rung });
};

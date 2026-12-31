import { panic, Result } from "better-result";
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
  sql,
} from "drizzle-orm";

import { MAX_NEW_LAW_SUGGESTIONS_PER_DAY } from "@stll/api-contract/organization-ai-config";
import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_SEVERITY,
  SIGNAL_STATUSES,
} from "@stll/api-contract/signals";
import { decideStart, type Signal } from "@stll/db-load-gate/health";

import {
  BACKFILL_TABLE_CONTENTION,
  createDatabaseLoadVerdictReader,
  databaseLoadClock,
} from "@/api/db/backfill-runtime";
import {
  agentSkillCitations as citations,
  agentSkillLawJobs,
  legislationWorkChanges as changes,
  organizationSettings,
  signals,
} from "@/api/db/schema";
import { setSharedLockTimeout } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import {
  lawChangeDedupeKey,
  provisionKey,
} from "@/api/lib/agent-skills/law-change-key";
import { readSkillLawChanges } from "@/api/lib/agent-skills/law-history";
import { runDueSkillLawPublication } from "@/api/lib/agent-skills/law-proposals";
import { lawSuggestionsRun } from "@/api/lib/agent-skills/law-suggestions";
import {
  lockOrganizationSettingsWrites,
  lockSkillCitation,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readBounded, readLeading } from "@/api/lib/db/read-bounded";
import { VERSION_CHANGE_COMPARISON_BATCH_MAX } from "@/api/lib/legal-search/legislation-version-blocks";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import { ringWaitingLawDrafts } from "@/api/lib/scheduler/tasks/skill-law-draft-rings";
import {
  type SchedulerDb,
  schedulerFailureCause,
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { emitSignals, type NewSignal } from "@/api/lib/signals/emit";

export const SKILL_LAW_WATCH_TASK = "agentSkills.watchLawChanges";
export const WORK_PAGE = 256;
const CITATION_PAGE = 8;
const SCAN_PAGE = 64;
const MAX_PAGES = 16;
const SCAN_MS = 2000;
// The corpus reader returns at most two successive changes per citation.
const PROPOSAL_PAGE = CITATION_PAGE * VERSION_CHANGE_COMPARISON_BATCH_MAX;
const LOCK_WAIT_MS = 500;
type Work = typeof changes.$inferSelect;
type Citation = typeof citations.$inferSelect;
type LawJob = typeof agentSkillLawJobs.$inferInsert;
/** One organization's signals of a run, and the job each one starts. */
type OrganizationProposals = {
  signals: NewSignal[];
  jobs: Map<string, Pick<LawJob, "skillId" | "citationId">>;
};

const todayFor = (
  id: Citation["organizationId"] | typeof citations.organizationId,
) =>
  and(
    eq(signals.organizationId, id),
    eq(signals.kind, SIGNAL_KIND.LAW_CHANGE),
    inArray(signals.status, SIGNAL_STATUSES),
    gte(signals.createdAt, sql`date_trunc('day',now(),'UTC')`),
  );

// The same UTC day as the law model-call budget. Count all statuses.
// Exclude repeats before taking places so a replay can reach the next hint.
const publishWithinDay = async (
  tx: Transaction,
  organizationId: Citation["organizationId"],
  proposed: NewSignal[],
) => {
  const seen = await readLeading(
    tx
      .select({ key: signals.dedupeKey })
      .from(signals)
      .where(
        and(
          eq(signals.organizationId, organizationId),
          inArray(
            signals.dedupeKey,
            proposed.map((item) => item.dedupeKey),
          ),
        ),
      ),
    PROPOSAL_PAGE,
  );
  const fresh = proposed.filter(
    (item) => !seen.some((row) => row.key === item.dedupeKey),
  );
  const today = await readLeading(
    tx.select({ id: signals.id }).from(signals).where(todayFor(organizationId)),
    MAX_NEW_LAW_SUGGESTIONS_PER_DAY,
  );
  const remaining = MAX_NEW_LAW_SUGGESTIONS_PER_DAY - today.length;
  const { inserted } = await emitSignals({
    tx,
    organizationId,
    signals: fresh.slice(0, remaining),
  });
  return { inserted, waiting: fresh[remaining]?.dedupeKey };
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
          lawSuggestionsRun(db),
        ),
      ),
  );

const scanPosition = ({ skillCursor, skillVersion }: Work) => ({
  skillCursor,
  skillVersion:
    skillVersion && "pending" in skillVersion
      ? skillVersion.version
      : skillVersion,
});
type Position = ReturnType<typeof scanPosition>;

const workMatch = (work: Work) =>
  and(
    eq(citations.country, work.country),
    eq(citations.eli, work.eli),
    work.skillCursor === null
      ? undefined
      : (scanPosition(work).skillVersion === null ? gt : gte)(
          citations.id,
          work.skillCursor,
        ),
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
export const watchSkillLawChanges = async (
  db: SchedulerDb,
  nextPage?: () => Promise<"held" | "done" | "continue">,
) => {
  const { works, acknowledged, queuedAtStart } = await withAggregateTransaction(
    db,
    async (tx) => {
      await setSharedLockTimeout(tx, LOCK_WAIT_MS);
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
      return {
        works: page.filter((row) => row.cited).map((row) => row.work),
        acknowledged: empty.length,
        queuedAtStart: page.length,
      };
    },
  );
  // Only the initial queue window is visited. A checkpoint requeued at the
  // tail cannot consume a second turn here, even with multiple publications.
  const totals = {
    acknowledged,
    inserted: 0,
    deferred: 0,
    queuedAtStart,
    queueMayHaveMore: queuedAtStart === WORK_PAGE,
  };
  const seen = new Set<string>();
  const distinct = works.filter((work) => {
    const key = JSON.stringify([work.country, work.eli]);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  for (let index = 0; index < MAX_PAGES; index++) {
    const work = distinct[index];
    if (!work) {
      break;
    }
    if (index > 0) {
      // Each page commits independently. Check admission again before the next one.
      const decision = await nextPage?.();
      if (decision === "held") {
        return { ...totals, held: true };
      }
      if (decision !== "continue") {
        break;
      }
    }
    const result = await processSkillLawChange(
      db,
      work,
      legislationPublicReadDb,
    );
    totals.acknowledged += result.acknowledged;
    totals.inserted += result.inserted;
    totals.deferred += result.deferred;
    if (result.readCorpus) {
      break;
    }
  }
  return { ...totals, held: false };
};

// Resume just before the earliest waiting citation. Re-read its wording
// so later amendments cannot keep restarting this page at the first skill.
const positionBeforeWaiting = (
  batch: readonly Citation[],
  waiting: ReadonlySet<string>,
  work: Position,
) => {
  const index = batch.findIndex((row) => waiting.has(row.id));
  const before = index > 0 ? batch[index - 1] : undefined;
  return before
    ? { skillCursor: before.id, skillVersion: null }
    : { skillCursor: work.skillCursor, skillVersion: work.skillVersion };
};

// Keep eligibility out of WHERE in both the queue probe and the scan.
// Even when every organization is capped the work index stops at SCAN_PAGE.
const readCitationPage = async (db: SchedulerDb, work: Work) => {
  const capped = exists(
    db
      .select({ id: signals.id })
      .from(signals)
      .where(todayFor(citations.organizationId))
      .offset(MAX_NEW_LAW_SUGGESTIONS_PER_DAY - 1)
      .limit(1),
  );
  const rows = await readLeading(
    db
      .select({
        citation: citations,
        watched: watchedCitation(db).mapWith(Boolean),
        capped: capped.mapWith(Boolean),
      })
      .from(citations)
      .where(workMatch(work))
      .orderBy(asc(citations.id)),
    SCAN_PAGE,
  );
  const batch: Citation[] = [];
  let skipped = false;
  let scanned = 0;
  for (const row of rows) {
    scanned++;
    if (!row.watched) {
      continue;
    }
    if (row.capped) {
      skipped = true;
      continue;
    }
    batch.push(row.citation);
    if (batch.length === CITATION_PAGE) {
      break;
    }
  }
  const more = scanned < rows.length || rows.length === SCAN_PAGE;
  return {
    batch,
    skipped,
    nextCursor: more ? rows[scanned - 1]?.citation.id : undefined,
  };
};

const observePage = async (
  db: SchedulerDb,
  work: Work,
  legislationDb: LegislationReadDb,
) => {
  const position = scanPosition(work);
  const { batch, nextCursor, skipped } = await readCitationPage(db, work);
  const pendingStart =
    (work.skillVersion && "pending" in work.skillVersion
      ? work.skillVersion.pending
      : null) ?? (skipped ? position : null);
  let resume: Position | undefined;
  const observations = new Map<
    string,
    {
      citation: Citation;
      changes: Awaited<ReturnType<typeof readSkillLawChanges>>;
    }
  >();
  for (const citation of batch) {
    const key = provisionKey(citation);
    if (!observations.has(key)) {
      // db-await-in-loop: one bounded corpus read at a time outside the queue transaction
      const result = await readSkillLawChanges(
        citation,
        legislationDb,
        citation.id === position.skillCursor ? position.skillVersion : null,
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
  const nextPosition = (waiting: ReadonlySet<string>) => {
    if (waiting.size) {
      resume = positionBeforeWaiting(batch, waiting, position);
    } else if (!resume && nextCursor) {
      resume = {
        skillCursor: nextCursor,
        skillVersion: null,
      };
    }
    if (resume || pendingStart) {
      const next =
        resume && pendingStart
          ? {
              skillCursor: resume.skillCursor,
              skillVersion: {
                version: resume.skillVersion,
                pending: pendingStart,
              },
            }
          : (resume ?? pendingStart ?? panic("Missing position"));
      return {
        position: next,
        deferred: waiting.size || pendingStart ? 1 : 0,
      };
    }
    return null;
  };
  return { observations, nextPosition };
};

export const processSkillLawChange = async (
  db: SchedulerDb,
  work: Work,
  legislationDb: LegislationReadDb,
) => {
  const { observations, nextPosition } = await observePage(
    db,
    work,
    legislationDb,
  );
  const checkpoint = await withAggregateTransaction(db, async (tx) => {
    await setSharedLockTimeout(tx, LOCK_WAIT_MS);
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
    // Two workers can claim different work for the same organization.
    // Serialize the budget check and publication, including a settings change.
    await lockOrganizationSettingsWrites({ tx, organizationIds });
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
            lawSuggestionsRun(tx),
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
    const waiting = new Set<string>();
    for (const { citation, changes: result } of observations.values()) {
      if (result.isErr()) {
        // Rotate a failed item behind other pending works, preserving its progress.
        waiting.add(citation.id);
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
      const emitted = await publishWithinDay(
        tx,
        organizationId,
        proposed.signals,
      );
      if (emitted.waiting !== undefined) {
        const blocked =
          proposed.jobs.get(emitted.waiting) ??
          panic("Missing citation for waiting hint");
        waiting.add(blocked.citationId);
      }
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
    const next = nextPosition(waiting);
    if (next) {
      await requeue(next.position);
      return { acknowledged: 0, inserted, deferred: next.deferred };
    }
    return { acknowledged: 1, inserted, deferred: 0 };
  });
  return { ...checkpoint, readCorpus: observations.size > 0 };
};

export const runLawWatchBatch = async ({
  db,
  logger,
  signal,
  clock,
  config = schedulerBackfillConfig(),
  readEbsSignal,
}: Pick<Parameters<SchedulerTask>[0], "db" | "logger" | "signal"> & {
  clock: () => number;
  config?: ReturnType<typeof schedulerBackfillConfig>;
  readEbsSignal?: () => Promise<Signal>;
}) => {
  const readVerdict = createDatabaseLoadVerdictReader({
    tableContention: BACKFILL_TABLE_CONTENTION.BOUNDED_BATCH,
    warn: logger.warn,
    clock,
    config,
    ...(readEbsSignal ? { readEbsSignal } : {}),
  });
  const admitted = async () => {
    const verdict = await readVerdict();
    if (decideStart(verdict, "backfill_batch", config).decision === "wait") {
      logger.info("scheduler.skill_law_watch_held", { verdict: verdict.kind });
      return false;
    }
    return true;
  };
  if (!(await admitted())) {
    return Result.ok(null);
  }
  signal.throwIfAborted();
  const deadline = clock() + SCAN_MS;
  const withinBudget = () => !signal.aborted && clock() < deadline;
  const batch = await Result.tryPromise({
    try: async () =>
      await watchSkillLawChanges(db, async () => {
        if (!withinBudget()) {
          return "done";
        }
        if (!(await admitted())) {
          return "held";
        }
        return withinBudget() ? "continue" : "done";
      }),
    catch: schedulerFailureCause,
  });
  if (batch.isOk()) {
    return Result.ok(batch.value.held || signal.aborted ? null : batch.value);
  }
  if (isPgError(batch.error, PG_ERROR.LOCK_NOT_AVAILABLE)) {
    logger.info("scheduler.skill_law_watch_held", { verdict: "lock_wait" });
    return Result.ok(null);
  }
  return Result.err(
    new SchedulerTaskFailure({
      message: "Law changes could not be read",
      cause: batch.error,
    }),
  );
};

export const runSkillLawWatch: SchedulerTask = async ({
  dueAt,
  db,
  job,
  logger,
  runId,
  signal,
}) => {
  const now = dueAt.claimedAtDate();
  const batch = await runLawWatchBatch({
    db,
    logger,
    signal,
    clock: databaseLoadClock,
  });
  if (batch.isErr()) {
    return Result.err(batch.error);
  }
  const result = batch.value;
  if (!result) {
    return Result.ok();
  }
  // audit: skip — queue observations are recorded by the signal event owner
  logger.info("scheduler.skill_law_watch", result);
  signal.throwIfAborted();
  const outcome = await runDueSkillLawPublication({ db, now });
  logger.info("scheduler.skill_law_publication", { outcome });
  signal.throwIfAborted();
  return await ringWaitingLawDrafts({ db, job, logger, now, runId });
};

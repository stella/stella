import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { isEligibleLegislationExpression } from "@stll/api-contract/legislation-expression";
import {
  currentStatuteVersionChanges,
  STATUTE_VERSION_CHANGES_METHOD,
  storedStatuteVersionChangesSchema,
} from "@stll/api-contract/statute-version-changes";
import type { StoredStatuteVersionChanges } from "@stll/api-contract/statute-version-changes";
import { compareCodeUnit } from "@stll/collation";
import { chunk } from "@stll/concurrency/chunk";
import { wideGapsOf } from "@stll/legal-ast/provision-preview";
import {
  compareStatuteBlocks,
  countStatuteChanges,
} from "@stll/legal-ast/statute-compare";
import type { StatuteChangeCounts } from "@stll/legal-ast/statute-compare";
import { blocksHoldTextGap } from "@stll/legal-ast/text-gap";

import { anyOf } from "@/api/db/predicates";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { legislationDocuments } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockLegislationVersionRows } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  isDated,
  legislationVersionRef,
} from "@/api/lib/legal-search/legislation-validity-window";
import {
  readVersionChangePayloads,
  VERSION_CHANGE_COMPARISON_BATCH_MAX,
} from "@/api/lib/legal-search/legislation-version-blocks";
import type { VersionChangePayload } from "@/api/lib/legal-search/legislation-version-blocks";
import { legislationVersionPredecessorQuery } from "@/api/lib/legal-search/legislation-version-predecessor";
import { statuteComparisonAdapter } from "@/api/lib/legal-search/statute-comparison-adapter";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

/**
 * What each consolidation of a Work changed against the eligible
 * consolidation before it, stored on the version row (`change_summary`).
 *
 * The counts come from `countStatuteChanges`, over the comparison the reader
 * draws side by side, so a version list and the comparison it opens cannot
 * disagree. They are computed here, from the stored ASTs, and never by a
 * reader downloading every version.
 *
 * Every summary names the payload revisions of both versions it was computed
 * from. A summary is fresh while those still hold and the version before is
 * still the same one; otherwise it is recomputed. Ingestion refreshes the
 * version it stored and the one after it; the backfill walks every Work.
 * Both use `refreshVersionChanges`, and its write is a compare-and-set,
 * so a run that loses a race to a newer write leaves the newer summary.
 */

/** Maximum metadata rows transferred while planning one work page. */
const VERSION_CHANGE_HISTORY_BATCH_MAX = 10_000;

/** The version identity the summaries are kept within. */
export type LegislationVersionWork = {
  sourceId: SafeId<"legislationSource">;
  eli: string;
  language: string;
};

/** One dated version of a Work, as the planner reads it. */
export type VersionChangeCandidate = {
  id: SafeId<"legislationDocument">;
  versionValidFrom: string;
  payloadRevision: bigint;
  eligible: boolean;
  /** The stored `change_summary`, unparsed. */
  changeSummary: unknown;
};

/** A version whose summary is missing or stale, and the version before it. */
type VersionChangeTask = {
  target: VersionChangeCandidate;
  base: VersionChangeCandidate | null;
};

/** The order the corpus walks a Work's windows in: opening day, then id. */
const byOpening = (
  left: VersionChangeCandidate,
  right: VersionChangeCandidate,
): number =>
  compareCodeUnit(left.versionValidFrom, right.versionValidFrom) ||
  compareCodeUnit(left.id, right.id);

/** A payload revision as a summary stores it: a JSON number. */
const storedRevision = (revision: bigint): number => {
  const parsed = parseIntegerToken(revision.toString(), {
    sign: "unsigned",
    min: 1,
  });
  return parsed.isOk()
    ? parsed.value
    : panic("Legislation payload revision exceeds a safe integer");
};

/** Whether the stored summary was computed from exactly this pair. */
export const isVersionChangeSummaryFresh = ({
  base,
  target,
}: VersionChangeTask): boolean =>
  currentStatuteVersionChanges({
    stored: target.changeSummary,
    payloadRevision: target.payloadRevision,
    base:
      base === null
        ? null
        : { documentId: base.id, payloadRevision: base.payloadRevision },
  }) !== null;

/**
 * Which versions a write of `around` can have outdated: each of them (its
 * text or its window changed), its new successor and any stored summary that
 * used it as a base before the change. Missing provenance is rebuilt too.
 * Every version when no written ones are named.
 */
const scopeAround = (
  ordered: readonly VersionChangeCandidate[],
  around: readonly SafeId<"legislationDocument">[] | undefined,
): ((version: VersionChangeCandidate) => boolean) => {
  if (around === undefined) {
    return () => true;
  }
  // Stored summaries carry their base's id as plain text.
  const written = new Set<string>(around);
  const scope = new Set(around);
  for (const id of around) {
    const index = ordered.findIndex((version) => version.id === id);
    // An expression that became undated is absent from this history. Without
    // its old position, repair every stale summary in the bounded Work.
    if (index === -1) {
      return () => true;
    }
    const next = ordered.slice(index + 1).find((version) => version.eligible);
    if (next !== undefined) {
      scope.add(next.id);
    }
  }
  for (const version of ordered) {
    const parsed = v.safeParse(
      storedStatuteVersionChangesSchema,
      version.changeSummary,
    );
    // Missing provenance cannot establish a former successor. Rebuild that
    // row rather than leave an unknown summary outside the repair scope.
    if (!parsed.success) {
      scope.add(version.id);
    } else if (
      parsed.output.type !== "first" &&
      written.has(parsed.output.base.documentId)
    ) {
      scope.add(version.id);
    }
  }
  return (version) => scope.has(version.id);
};

type PlanVersionChangesOptions = {
  versions: readonly VersionChangeCandidate[];
  /**
   * The versions written: their own summaries, their current successors and
   * summaries that used them as a base. Omitted, every version is planned.
   */
  around?: readonly SafeId<"legislationDocument">[] | undefined;
};

/**
 * The summaries of one Work that need computing, oldest first. Only an
 * eligible version is summarised, and only against an eligible one: a
 * version that never applied is history in the list, never a step of it.
 */
export const planVersionChanges = ({
  around,
  versions,
}: PlanVersionChangesOptions): VersionChangeTask[] => {
  const ordered = versions.toSorted(byOpening);
  const inScope = scopeAround(ordered, around);
  const tasks: VersionChangeTask[] = [];
  let previous: VersionChangeCandidate | null = null;

  for (const version of ordered) {
    if (!version.eligible) {
      continue;
    }
    const task = { target: version, base: previous };
    previous = version;
    if (inScope(version) && !isVersionChangeSummaryFresh(task)) {
      tasks.push(task);
    }
  }

  return tasks;
};

const statesNoChange = ({ provisions, words }: StatuteChangeCounts): boolean =>
  [...Object.values(provisions), ...Object.values(words)].every(
    (count) => count === 0,
  );

type ComputedSummary = {
  summary: StoredStatuteVersionChanges;
  base: { id: SafeId<"legislationDocument">; payloadRevision: bigint } | null;
};

/**
 * The summary of one task, from the versions as they are stored now. The
 * revisions recorded are the ones read with the text, so a write that
 * lands between planning and reading is either what was compared or what
 * makes the write below refuse.
 */
const computeSummary = (
  payloads: ReadonlyMap<SafeId<"legislationDocument">, VersionChangePayload>,
  { base, target }: VersionChangeTask,
): ComputedSummary | null => {
  const newer = payloads.get(target.id);
  if (newer === undefined) {
    return null;
  }
  const provenance = {
    method: STATUTE_VERSION_CHANGES_METHOD,
    payloadRevision: storedRevision(newer.payloadRevision),
  };
  if (base === null) {
    return { summary: { type: "first", ...provenance }, base: null };
  }
  const older = payloads.get(base.id);
  if (older === undefined) {
    return null;
  }
  const baseRef = {
    documentId: base.id,
    payloadRevision: storedRevision(older.payloadRevision),
  };
  const computedBase = { id: base.id, payloadRevision: older.payloadRevision };
  const notCompared = (
    reason: "no-blocks" | "unreadable" | "comparison-failed" | "missing-text",
  ): ComputedSummary => ({
    summary: { type: "not-compared", ...provenance, base: baseRef, reason },
    base: computedBase,
  });

  if (older.type === "unreadable" || newer.type === "unreadable") {
    return notCompared("unreadable");
  }
  if (older.type === "no-blocks" || newer.type === "no-blocks") {
    return notCompared("no-blocks");
  }
  // Every provision in what is missing would count as added or removed.
  if (wideGapsOf(older.blocks).length + wideGapsOf(newer.blocks).length > 0) {
    return notCompared("missing-text");
  }
  const rows = compareStatuteBlocks({
    adapter: statuteComparisonAdapter,
    older: older.blocks,
    newer: newer.blocks,
  });
  if (Result.isError(rows)) {
    return notCompared("comparison-failed");
  }
  const counts = countStatuteChanges(rows.value);
  if (
    statesNoChange(counts) &&
    (blocksHoldTextGap(older.blocks) || blocksHoldTextGap(newer.blocks))
  ) {
    return notCompared("missing-text");
  }
  return {
    summary: {
      type: "compared",
      ...provenance,
      base: baseRef,
      counts,
    },
    base: computedBase,
  };
};

/**
 * The eligible version a row's window follows, as SQL over the row being
 * written: the same rule `planVersionChanges` applies, so the write can
 * check it still holds.
 */
const predecessorIdOf = (tx: Transaction): SQL => {
  const previous = legislationVersionPredecessorQuery(tx).as(
    "summary_predecessor",
  );
  return sql`(${tx.select({ id: previous.id }).from(previous)})`;
};

/** Work keys are shared by candidate grouping and page planning. */
export const versionChangeWorkKey = ({
  sourceId,
  eli,
  language,
}: LegislationVersionWork) => JSON.stringify([sourceId, eli, language]);

const SUMMARY_WRITE_BATCH_MAX = 100;

class VersionChangeReadLimitError extends TaggedError(
  "VersionChangeReadLimitError",
)<{
  message: string;
  cap: number;
}> {}

type PlanVersionChangeTasksOptions = {
  db: ScopedDb;
  works: readonly LegislationVersionWork[];
  around?: readonly SafeId<"legislationDocument">[] | undefined;
};

type WorkVersionChangeTask = VersionChangeTask & {
  work: LegislationVersionWork;
};

type PlanVersionChangeTasksResult = Result<
  WorkVersionChangeTask[],
  VersionChangeReadLimitError
>;

/** Read one bounded history batch, refusing a truncated predecessor sequence. */
export const planVersionChangeTasks = async ({
  db,
  works,
  around,
}: PlanVersionChangeTasksOptions): Promise<PlanVersionChangeTasksResult> => {
  if (works.length === 0) {
    return Result.ok([]);
  }
  const result = await db(
    async (tx) =>
      await readBounded(
        tx
          .select({
            sourceId: legislationDocuments.sourceId,
            eli: legislationDocuments.eli,
            language: legislationDocuments.language,
            id: legislationDocuments.id,
            versionValidFrom: legislationDocuments.versionValidFrom,
            payloadRevision: legislationDocuments.payloadRevision,
            expressionKind: legislationDocuments.expressionKind,
            windowDisposition: legislationDocuments.windowDisposition,
            changeSummary: legislationDocuments.changeSummary,
          })
          .from(legislationDocuments)
          .where(
            and(
              anyOf(
                works.map((work) =>
                  and(
                    eq(legislationDocuments.sourceId, work.sourceId),
                    eq(legislationDocuments.eli, work.eli),
                    eq(legislationDocuments.language, work.language),
                  ),
                ),
              ),
              isDated(legislationVersionRef(legislationDocuments)),
            ),
          )
          .orderBy(
            asc(legislationDocuments.sourceId),
            asc(legislationDocuments.eli),
            asc(legislationDocuments.language),
            asc(legislationDocuments.versionValidFrom),
            asc(legislationDocuments.id),
          ),
        VERSION_CHANGE_HISTORY_BATCH_MAX,
      ),
  );
  if (result.type === "overflow") {
    return Result.err(
      new VersionChangeReadLimitError({
        message:
          "Version histories exceed the comparison batch bound; use a smaller work page",
        cap: result.cap,
      }),
    );
  }
  const grouped = new Map<string, VersionChangeCandidate[]>();
  for (const work of works) {
    grouped.set(versionChangeWorkKey(work), []);
  }
  for (const row of result.rows) {
    const versions = grouped.get(versionChangeWorkKey(row));
    if (versions === undefined || row.versionValidFrom === null) {
      panic(
        "Version history query returned a row outside its work/date boundary",
      );
    }
    versions.push({
      id: row.id,
      versionValidFrom: row.versionValidFrom,
      payloadRevision: row.payloadRevision,
      eligible: isEligibleLegislationExpression(row),
      changeSummary: row.changeSummary,
    });
  }
  return Result.ok(
    works.flatMap((work) => {
      const versions = grouped.get(versionChangeWorkKey(work));
      if (versions === undefined) {
        return panic("Version history batch omitted a requested work");
      }
      return planVersionChanges({ versions, around }).map((task) => ({
        ...task,
        work,
      }));
    }),
  );
};

export type PreparedVersionChange = ComputedSummary & {
  targetId: SafeId<"legislationDocument">;
  work: LegislationVersionWork;
};

type PrepareVersionChangesOptions = {
  db: ScopedDb;
  tasks: readonly WorkVersionChangeTask[];
  readPayloads?: typeof readVersionChangePayloads | undefined;
};

/** Payloads are read outside write transactions and released after each bounded comparison batch. */
export const prepareVersionChanges = async ({
  db,
  tasks,
  readPayloads = readVersionChangePayloads,
}: PrepareVersionChangesOptions) => {
  const writes: PreparedVersionChange[] = [];
  for (const batch of chunk(tasks, VERSION_CHANGE_COMPARISON_BATCH_MAX)) {
    const ids = [
      ...new Set(
        batch.flatMap(({ target, base }) =>
          base === null ? [target.id] : [target.id, base.id],
        ),
      ),
    ];
    const payloadRead = await readPayloads({ db, ids });
    if (payloadRead.isErr()) {
      return Result.err(payloadRead.error);
    }
    const payloads = payloadRead.value;
    for (const task of batch) {
      const computed = computeSummary(payloads, task);
      if (computed !== null) {
        writes.push({
          ...computed,
          targetId: task.target.id,
          work: task.work,
        });
      }
    }
  }
  return Result.ok(writes);
};

/** Each row checks both payload revisions and its current predecessor in the same batched statement. */
export const writePreparedVersionChangesTx = async (
  tx: Transaction,
  writes: readonly PreparedVersionChange[],
): Promise<number> => {
  // Refresh callers enter without document locks. Lock every endpoint in ID order
  // before any update, so concurrent writers cannot upgrade shared locks or
  // persist a base revision from an earlier statement snapshot.
  const ids = [
    ...new Set(
      writes.flatMap(({ targetId, base }) =>
        base === null ? [targetId] : [targetId, base.id],
      ),
    ),
  ];
  await lockLegislationVersionRows(tx, ids);
  let written = 0;
  for (const batch of chunk(writes, SUMMARY_WRITE_BATCH_MAX)) {
    // One JSON parameter, so the statement text is the same for every batch
    // size. Bigint revisions travel as strings and convert by column type.
    const rows = JSON.stringify(
      batch.map(({ targetId, base, summary }) => ({
        target_id: targetId,
        target_revision: summary.payloadRevision,
        base_id: base?.id ?? null,
        base_revision: base === null ? null : base.payloadRevision.toString(),
        summary,
      })),
    );
    const current = alias(legislationDocuments, "current_base");
    const predecessor = predecessorIdOf(tx);
    // Keep the scalar bigint expression; a row projection encodes it as text.
    const baseRevision = tx
      .select({ revision: sql`${current.payloadRevision}` })
      .from(current)
      .where(eq(current.id, sql`batch.base_id`))
      .limit(1);
    const changed = await tx
      .update(legislationDocuments)
      .set({
        changeSummary: sql`batch.summary`,
        updatedAt: sql`${legislationDocuments.updatedAt}`,
      })
      .from(
        sql`jsonb_to_recordset(${rows}::text::jsonb) AS batch(target_id uuid, target_revision bigint, base_id uuid, base_revision bigint, summary jsonb)`,
      )
      .where(
        and(
          eq(legislationDocuments.id, sql`batch.target_id`),
          eq(legislationDocuments.payloadRevision, sql`batch.target_revision`),
          sql`${legislationDocuments.changeSummary} IS DISTINCT FROM batch.summary`,
          sql`${predecessor} IS NOT DISTINCT FROM batch.base_id`,
          sql`(${baseRevision}) IS NOT DISTINCT FROM batch.base_revision`,
        ),
      )
      .returning({ id: legislationDocuments.id });
    written += changed.length;
  }
  await recordSystemAudit(tx, "system:legislation-version-changes", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { summaries: written },
  });
  return written;
};

type RefreshVersionChangesOptions = {
  db: ScopedDb;
  works: readonly LegislationVersionWork[];
  around?: readonly SafeId<"legislationDocument">[] | undefined;
  readPayloads?: typeof readVersionChangePayloads | undefined;
};

/** Refresh the same canonical comparison plan used by the backfill. */
export const refreshVersionChanges = async ({
  db,
  works,
  around,
  readPayloads,
}: RefreshVersionChangesOptions) => {
  const taskPlan = await planVersionChangeTasks({
    db,
    works,
    around,
  });
  if (taskPlan.isErr()) {
    return Result.err(taskPlan.error);
  }
  const tasks = taskPlan.value;
  const preparation = await prepareVersionChanges({
    db,
    tasks,
    readPayloads,
  });
  if (preparation.isErr()) {
    return Result.err(preparation.error);
  }
  const writes = preparation.value;
  const written = await db(
    async (tx) => await writePreparedVersionChangesTx(tx, writes),
  );
  return Result.ok({
    planned: tasks.length,
    written,
    superseded: tasks.length - written,
  });
};

import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";

import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import {
  documentProcessingRuns,
  entityVersions,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { VERSION_WORD_COUNT_WORKER_KINDS } from "@/api/lib/document-processing-contract";
import { requestVersionWordCount } from "@/api/lib/entity-versions/version-word-count-request";
import { LIMITS } from "@/api/lib/limits";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import {
  createOneShotBackfillTask,
  type OneShotBackfillOptions,
} from "./one-shot-backfill";

export const BACKFILL_VERSION_WORD_COUNTS_TASK =
  "documentProcessing.backfillVersionWordCounts" as const;

/** Versions one batch looks at; it asks for far fewer. */
const PAGE_ROWS = 100;

/**
 * The walk goes through the versions twice, newest first. The second pass
 * finds what the first could not see: a version written above its cursor
 * without a request, by a move of an earlier version or by a process that
 * still ran the release before. `before` is the last id a pass looked at.
 */
type WalkPosition = { pass: "first" | "second"; before: string | null };

const SECOND_PASS = "second";
const SEPARATOR = ":";

const decodePosition = (cursor: string | null): WalkPosition => {
  if (cursor === null) {
    return { pass: "first", before: null };
  }
  if (!cursor.startsWith(SECOND_PASS)) {
    return { pass: "first", before: cursor };
  }
  const before = cursor.slice(SECOND_PASS.length + SEPARATOR.length);
  return { pass: "second", before: before === "" ? null : before };
};

const encodePosition = ({ pass, before }: WalkPosition): string | null => {
  if (pass === "first") {
    return before;
  }
  return before === null ? SECOND_PASS : `${SECOND_PASS}${SEPARATOR}${before}`;
};

/** Whether a word count still waits for the job that counts, or runs there. */
const hasUnfinishedCount = async (tx: Transaction): Promise<boolean> => {
  for (const status of ["queued", "running"] as const) {
    // db-await-in-loop: each status has a partial index of its own
    const unfinished = await tx
      .select({ id: documentProcessingRuns.id })
      .from(documentProcessingRuns)
      .where(
        and(
          eq(documentProcessingRuns.status, status),
          inArray(documentProcessingRuns.kind, VERSION_WORD_COUNT_WORKER_KINDS),
        ),
      )
      .limit(1);
    if (unfinished.length > 0) {
      return true;
    }
  }
  return false;
};

type ReadPageOptions = { before: string | null; size: number };

const readPage = async (tx: Transaction, { before, size }: ReadPageOptions) =>
  await tx
    .select({
      id: entityVersions.id,
      deletedAt: entityVersions.deletedAt,
      diffWordsAdded: entityVersions.diffWordsAdded,
      entityId: entityVersions.entityId,
      matterStatus: workspaces.status,
      organizationId: workspaces.organizationId,
      versionNumber: entityVersions.versionNumber,
      workspaceId: entityVersions.workspaceId,
    })
    .from(entityVersions)
    .innerJoin(workspaces, eq(workspaces.id, entityVersions.workspaceId))
    .where(
      before === null ? undefined : lt(entityVersions.id, sql`${before}::uuid`),
    )
    .orderBy(desc(entityVersions.id))
    .limit(size);

type VersionPage = Awaited<ReturnType<typeof readPage>>;

/** The page's versions nobody ever asked to count, whatever came of asking. */
const selectUnrequested = async (
  tx: Transaction,
  page: VersionPage,
): Promise<VersionPage> => {
  const uncounted = page.filter(
    ({ deletedAt, diffWordsAdded, matterStatus, versionNumber }) =>
      deletedAt === null &&
      diffWordsAdded === null &&
      versionNumber > 1 &&
      workspaceAcceptsWrites(matterStatus),
  );
  if (uncounted.length === 0) {
    return [];
  }
  const requested = await tx
    .selectDistinct({ versionId: documentProcessingRuns.entityVersionId })
    .from(documentProcessingRuns)
    .where(
      and(
        inArray(
          documentProcessingRuns.entityVersionId,
          uncounted.map(({ id }) => id),
        ),
        inArray(documentProcessingRuns.kind, VERSION_WORD_COUNT_WORKER_KINDS),
      ),
    )
    .limit(uncounted.length);
  const requestedIds = new Set(requested.map(({ versionId }) => versionId));
  return uncounted.filter(({ id }) => !requestedIds.has(id));
};

/**
 * Asks for the word counts of versions written before a count was requested
 * with the version. It only writes requests, a few per run and none while one
 * is unfinished, so a new version waits behind at most one such batch. A
 * version with nothing to compare is passed over with the cursor.
 */
export const createVersionWordCountBackfill = ({
  pageRows = PAGE_ROWS,
  requestsPerRun = LIMITS.versionWordCountBatchSize,
  ...options
}: OneShotBackfillOptions & { requestsPerRun?: number }): SchedulerTask =>
  createOneShotBackfillTask(
    {
      name: SCHEDULER_BACKFILL_IDS.versionWordCounts,
      tableName: "document_processing_runs",
      pageRows,
      batch: async ({ tx, cursor, size, runId, signal }) => {
        if (await hasUnfinishedCount(tx)) {
          return {
            cursor,
            done: false,
            value: 0,
            resume: "next-scheduled-run",
          };
        }
        const { pass, before } = decodePosition(cursor);
        const page = await readPage(tx, { before, size });
        const last = page.at(-1);
        if (last === undefined) {
          return pass === "second"
            ? { cursor: null, done: true, value: 0 }
            : {
                cursor: encodePosition({ pass: "second", before: null }),
                done: false,
                value: 0,
              };
        }
        let lookedAt = last.id;
        let requested = 0;
        for (const version of await selectUnrequested(tx, page)) {
          signal.throwIfAborted();
          // db-await-in-loop: one page of versions at most, read by key
          const answer = await requestVersionWordCount({
            tx,
            entityId: version.entityId,
            entityVersionId: version.id,
            organizationId: version.organizationId,
            workspaceId: version.workspaceId,
          });
          if (answer === "requested") {
            requested += 1;
          }
          if (requested === requestsPerRun) {
            lookedAt = version.id;
            break;
          }
        }
        if (requested > 0) {
          await recordSystemAudit(tx, "system:version-word-count-backfill", {
            subject: runId,
            counts: { requestedCounts: requested },
          });
        }
        return {
          cursor: encodePosition({ pass, before: lookedAt }),
          done: false,
          value: requested,
          resume: requested > 0 ? "next-scheduled-run" : "at-once",
        };
      },
      events: {
        held: "scheduler.version_word_count_backfill_held",
        leaseLost: "scheduler.version_word_count_backfill_lease_lost",
        progress: "scheduler.version_word_count_backfilled",
        failure: "Version word count backfill failed",
      },
      attribute: "versionWordCounts",
    },
    options,
  );

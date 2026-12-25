/**
 * Keeps synced SharePoint links up to date. Each link is checked by the
 * member who chose to keep it in sync, through that member's own connection:
 * the check records what it found on the link, then pulls each newer file as
 * a document version on that member's behalf. Off unless
 * `FEATURE_SHAREPOINT_SYNC` is set.
 */
import { panic, Result } from "better-result";
import { and, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";

import { SHAREPOINT_FILE_LINK_MODE } from "@stll/api-contract/sharepoint";

import { sharepointConnections, sharepointFileLinks } from "@/api/db/schema";
import type { RlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import {
  checkMemberLinks,
  LINK_CHECK_END,
  type LinkCheckEnd,
  type LinkCheckResults,
  type LinkCheckTally,
} from "@/api/handlers/sharepoint/sync/check-links";
import {
  LINK_REVISION_COLUMNS,
  type LinkRevision,
  linksAtRevisions,
} from "@/api/handlers/sharepoint/sync/link-revision";
import type { AuditExecutionContext } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateTransaction,
  withSkipLockedBatch,
} from "@/api/lib/db/aggregate-lock";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import type {
  SchedulerDb,
  SchedulerTask,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";

export const SHAREPOINT_SYNC_POLL_TASK = "sharepoint.syncPoll" as const;

export const SHAREPOINT_SYNC_POLL = {
  /** How often the job runs and how long a checked link waits for the next. */
  intervalMs: 5 * 60_000,
  /** Due links one run checks, across organizations. */
  batchLimit: 200,
  /** Due links one run checks for one organization, so none starves the rest. */
  perOrganizationLimit: 50,
  /**
   * The longest a link waits after checks in a row that could not read it.
   * The first such check keeps the interval; each next one doubles the wait
   * up to this.
   */
  retryMaxMs: 60 * 60_000,
  /**
   * Files one run downloads and stores, across organizations; the rest stay
   * `remote_ahead` and are pulled by a later run.
   */
  pullLimit: 20,
} as const;

/** Doublings of the interval after which the wait stays at its cap. */
const RETRY_DOUBLINGS_MAX = Math.ceil(
  Math.log2(SHAREPOINT_SYNC_POLL.retryMaxMs / SHAREPOINT_SYNC_POLL.intervalMs),
);

type ClaimedLink = {
  /** The link as the claim left it. */
  revision: LinkRevision;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  syncUserId: SafeId<"user">;
};

const SYNCED = sql.raw(`'${SHAREPOINT_FILE_LINK_MODE.synced}'`);

/**
 * The links one run may claim: each member's oldest due links (a member
 * Graph throttled has none until their connection's resume time), up to
 * {@link SHAREPOINT_SYNC_POLL.perOrganizationLimit} per organization, taken
 * in turns: every organization's oldest link before any organization's
 * second. The walk visits every member who checks synced links, one index
 * probe each, and reads at most that many due links per member, so no
 * organization's backlog lengthens another's wait or the walk.
 */
const claimableLinks = (now: Date) => {
  const at = sql`${now.toISOString()}::timestamptz`;
  const perOrganization = SHAREPOINT_SYNC_POLL.perOrganizationLimit;
  return sql`WITH RECURSIVE members (organization_id, sync_user_id) AS (
      (
        SELECT l.organization_id, l.sync_user_id
        FROM ${sharepointFileLinks} l
        WHERE l.mode = ${SYNCED} AND l.sync_user_id IS NOT NULL
        ORDER BY l.organization_id, l.sync_user_id
        LIMIT 1
      )
      UNION ALL
      SELECT following.organization_id, following.sync_user_id
      FROM members m
      CROSS JOIN LATERAL (
        SELECT l.organization_id, l.sync_user_id
        FROM ${sharepointFileLinks} l
        WHERE l.mode = ${SYNCED} AND l.sync_user_id IS NOT NULL
          AND (l.organization_id, l.sync_user_id) > (m.organization_id, m.sync_user_id)
        ORDER BY l.organization_id, l.sync_user_id
        LIMIT 1
      ) following
    ),
    due AS (
      SELECT oldest.id, m.organization_id, oldest.next_check_at
      FROM members m
      CROSS JOIN LATERAL (
        SELECT l.id, l.next_check_at
        FROM ${sharepointFileLinks} l
        WHERE l.mode = ${SYNCED} AND l.sync_user_id IS NOT NULL
          AND l.organization_id = m.organization_id
          AND l.sync_user_id = m.sync_user_id
          AND l.next_check_at <= ${at}
        ORDER BY l.next_check_at, l.id
        LIMIT ${perOrganization}
      ) oldest
      WHERE NOT EXISTS (
        SELECT FROM ${sharepointConnections} c
        WHERE c.organization_id = m.organization_id
          AND c.user_id = m.sync_user_id
          AND c.link_checks_resume_at > ${at}
      )
    )
    SELECT ranked.id
    FROM (
      SELECT due.id, due.next_check_at, row_number() OVER (
        PARTITION BY due.organization_id
        ORDER BY due.next_check_at, due.id
      ) AS place
      FROM due
    ) ranked
    WHERE ranked.place <= ${perOrganization}
    ORDER BY ranked.place, ranked.next_check_at, ranked.id
    LIMIT ${SHAREPOINT_SYNC_POLL.batchLimit}`;
};

/**
 * Claims due synced links by moving their next check one interval on, so a
 * run that dies leaves them due again at the next interval and two runs never
 * check one link at once.
 */
const claimDueLinks = async (
  db: SchedulerDb,
  now: Date,
): Promise<ClaimedLink[]> =>
  await withSkipLockedBatch({
    database: db,
    limit: SHAREPOINT_SYNC_POLL.batchLimit,
    order: sql`${sharepointFileLinks.nextCheckAt}, ${sharepointFileLinks.id}`,
    select: (tx) =>
      tx
        .select({
          id: sharepointFileLinks.id,
          organizationId: sharepointFileLinks.organizationId,
          workspaceId: sharepointFileLinks.workspaceId,
          syncUserId: sharepointFileLinks.syncUserId,
        })
        .from(sharepointFileLinks)
        .where(
          and(
            // The claimable set was read without locks; a link another run
            // claimed since is no longer due.
            eq(sharepointFileLinks.mode, SHAREPOINT_FILE_LINK_MODE.synced),
            isNotNull(sharepointFileLinks.syncUserId),
            lte(
              sharepointFileLinks.nextCheckAt,
              sql`${now.toISOString()}::timestamptz`,
            ),
            sql`${sharepointFileLinks.id} IN (${claimableLinks(now)})`,
          ),
        )
        .$dynamic(),
    run: async (tx, due) => {
      if (due.length === 0) {
        return [];
      }
      // audit: skip - schedules the link's next check; what the check finds is audited
      const claimed = await tx
        .update(sharepointFileLinks)
        .set({
          nextCheckAt: new Date(
            now.getTime() + SHAREPOINT_SYNC_POLL.intervalMs,
          ),
        })
        .where(
          inArray(
            sharepointFileLinks.id,
            due.map(({ id }) => id),
          ),
        )
        .returning(LINK_REVISION_COLUMNS);
      const revisions = new Map(claimed.map((link) => [link.id, link]));
      return due.map((link) => ({
        revision:
          revisions.get(link.id) ?? panic("A claim updates every due link"),
        organizationId: brandPersistedOrganizationId(link.organizationId),
        workspaceId: brandPersistedWorkspaceId(link.workspaceId),
        syncUserId: brandPersistedUserId(
          link.syncUserId ?? panic("A claimed link has a checking member"),
        ),
      }));
    },
  });

/**
 * Holds off the member's synced links until Graph's `Retry-After` has
 * passed: one write on their connection, which the claim reads.
 */
const deferMember = async ({
  db,
  organizationId,
  userId,
  until,
}: {
  db: SchedulerDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  until: Date;
}): Promise<void> => {
  await withAggregateTransaction(db, async (tx) => {
    // audit: skip - reschedules checks after Graph throttling; nothing is observed
    await tx
      .update(sharepointConnections)
      .set({
        linkChecksResumeAt: sql`greatest(${sharepointConnections.linkChecksResumeAt}, ${until.toISOString()}::timestamptz)`,
      })
      .where(
        and(
          eq(sharepointConnections.organizationId, organizationId),
          eq(sharepointConnections.userId, userId),
        ),
      );
  });
};

/**
 * Schedules the checked links' next check: a link the check could not read,
 * or held off for its member, waits twice as long as after its last such
 * check, up to {@link SHAREPOINT_SYNC_POLL.retryMaxMs}; a link it read keeps
 * the claim's one interval and its count starts over. A link written since
 * the check last read or wrote it (its member asked for a check meanwhile,
 * or a push or an import moved it) keeps the newer record and is due when the
 * claim or that write said. One statement per member's group.
 */
const scheduleNextChecks = async ({
  db,
  userId,
  results: { checked, failed, paused },
  now,
}: {
  db: SchedulerDb;
  /** The member who checked them. */
  userId: SafeId<"user">;
  results: LinkCheckResults;
  now: Date;
}): Promise<void> => {
  const missed = [...failed, ...paused];
  if (missed.length === 0 && checked.length === 0) {
    return;
  }
  const isMissed =
    missed.length === 0
      ? sql`false`
      : inArray(
          sharepointFileLinks.id,
          missed.map(({ id }) => id),
        );
  const failures = sharepointFileLinks.checkFailures;
  const waitMs = sql`least(
    ${SHAREPOINT_SYNC_POLL.intervalMs}::double precision
      * power(2, least(${failures}, ${RETRY_DOUBLINGS_MAX})),
    ${SHAREPOINT_SYNC_POLL.retryMaxMs}::double precision
  )`;
  await withAggregateTransaction(db, async (tx) => {
    // audit: skip - schedules the link's next check; what the check finds is audited
    await tx
      .update(sharepointFileLinks)
      .set({
        checkFailures: sql`case when ${isMissed} then ${failures} + 1 else 0 end`,
        nextCheckAt: sql`case when ${isMissed}
          then ${now.toISOString()}::timestamptz + ${waitMs} * interval '1 millisecond'
          else ${sharepointFileLinks.nextCheckAt} end`,
      })
      .where(
        and(
          linksAtRevisions([...missed, ...checked]),
          // A link made a snapshot, or handed to another member, since the
          // claim is not this check's to schedule.
          eq(sharepointFileLinks.mode, SHAREPOINT_FILE_LINK_MODE.synced),
          eq(sharepointFileLinks.syncUserId, userId),
          sql`(${isMissed} or ${failures} > 0)`,
        ),
      );
  });
};

type CheckGroup = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  links: LinkRevision[];
};

/** One group per member and matter, in claim order. */
const groupClaimed = (claimed: readonly ClaimedLink[]): CheckGroup[] => {
  const groups = new Map<string, CheckGroup>();
  for (const link of claimed) {
    const key = `${link.organizationId}:${link.workspaceId}:${link.syncUserId}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        organizationId: link.organizationId,
        workspaceId: link.workspaceId,
        userId: link.syncUserId,
        links: [link.revision],
      });
    } else {
      group.links.push(link.revision);
    }
  }
  return [...groups.values()];
};

type PollCounts = LinkCheckTally & {
  claimed: number;
  throttledOrganizations: number;
};

/** A member's check that stopped on an unexpected error; its links back off. */
const groupCheckFailed = failureSink({
  event: "sharepoint.link_check_group_failed",
  expected: [],
});

type CheckGroupOptions = {
  db: SchedulerDb;
  database: RlsDatabase<Transaction> | undefined;
  group: CheckGroup;
  now: Date;
  /** The wall-clock time, for a delay Graph counts from its answer. */
  wallClock: () => Date;
  pullBudget: number;
  context: Pick<SchedulerTaskContext, "logger" | "runId" | "signal">;
};

/** The member's check, attributed to this task's run on their behalf. */
const checkGroup = async ({
  db,
  database,
  group,
  now,
  wallClock,
  pullBudget,
  context: { logger, runId, signal },
}: CheckGroupOptions): Promise<{
  tally: LinkCheckTally;
  end: LinkCheckEnd["type"];
}> => {
  const actor = createRootRunActor(
    {
      organizationId: group.organizationId,
      workspaceId: group.workspaceId,
      userId: group.userId,
      runId,
    },
    () => runId,
    database,
  );
  const execution: AuditExecutionContext = {
    performer: { type: "service", id: SHAREPOINT_SYNC_POLL_TASK, name: null },
    trigger: {
      type: "schedule",
      ownerUserId: group.userId,
      source: SHAREPOINT_SYNC_POLL_TASK,
    },
    runId,
  };
  const checked = await Result.tryPromise(
    async () =>
      await checkMemberLinks({
        actor,
        links: group.links,
        now,
        execution,
        pullBudget,
        logger,
        signal,
      }),
  );
  const empty = {
    unchanged: 0,
    written: 0,
    superseded: 0,
    failed: 0,
    paused: 0,
    pullsStarted: 0,
    pulled: 0,
    deferred: 0,
    refused: 0,
  } satisfies LinkCheckTally;
  if (Result.isError(checked) && signal.aborted) {
    // A stopped run leaves its links due as claimed; it is no failure of theirs.
    return { tally: empty, end: LINK_CHECK_END.done };
  }
  if (Result.isError(checked)) {
    // One member's failing check backs off their links and leaves the
    // other members' checks to run.
    observeFailure(checked.error, {
      sink: groupCheckFailed,
      ctx: { organizationId: group.organizationId },
    });
    await scheduleNextChecks({
      db,
      userId: group.userId,
      results: { checked: [], failed: [...group.links], paused: [] },
      now,
    });
    return {
      tally: { ...empty, failed: group.links.length },
      end: LINK_CHECK_END.done,
    };
  }
  const { tally, results, end } = checked.value;
  await scheduleNextChecks({ db, userId: group.userId, results, now });
  switch (end.type) {
    case LINK_CHECK_END.done:
      return { tally, end: end.type };
    case LINK_CHECK_END.throttled:
      await deferMember({
        db,
        organizationId: group.organizationId,
        userId: group.userId,
        until: new Date(wallClock().getTime() + end.retryAfterMs),
      });
      return { tally, end: end.type };
    default:
      end satisfies never;
      return panic("Unhandled SharePoint link check end");
  }
};

type SharepointSyncPollTaskOptions = {
  /** The RLS database each member's run actor opens; defaults to the app's. */
  database?: RlsDatabase<Transaction>;
  /** A monotonic clock in milliseconds; defaults to `performance.now()`. */
  clock?: () => number;
};

export const createSharepointSyncPollTask =
  ({
    database,
    clock = () => performance.now(),
  }: SharepointSyncPollTaskOptions): SchedulerTask =>
  async ({ db, dueAt, logger, runId, signal }) => {
    if (!isDeploymentFeatureEnabled("FEATURE_SHAREPOINT_SYNC")) {
      return;
    }
    const now = dueAt.toDate();
    const startedAt = clock();
    // The slot decides what is due. A `Retry-After` counts from Graph's
    // answer, which a late run gets after its slot: the claim plus the time
    // this run has spent.
    const wallClock = () =>
      new Date(dueAt.claimedAtDate().getTime() + (clock() - startedAt));
    const claimed = await claimDueLinks(db, now);
    const counts: PollCounts = {
      claimed: claimed.length,
      unchanged: 0,
      written: 0,
      superseded: 0,
      failed: 0,
      paused: 0,
      pullsStarted: 0,
      pulled: 0,
      deferred: 0,
      refused: 0,
      throttledOrganizations: 0,
    };
    const throttled = new Set<SafeId<"organization">>();
    for (const group of groupClaimed(claimed)) {
      if (signal.aborted) {
        break;
      }
      // Graph may throttle the whole tenant: the organization's other
      // members wait for the next run, which checks them again.
      if (throttled.has(group.organizationId)) {
        continue;
      }
      // db-await-in-loop: one member's Graph reads at a time, so a throttled tenant stops before its next request.
      const { tally, end } = await checkGroup({
        db,
        database,
        group,
        now,
        wallClock,
        pullBudget: SHAREPOINT_SYNC_POLL.pullLimit - counts.pullsStarted,
        context: { logger, runId, signal },
      });
      counts.unchanged += tally.unchanged;
      counts.written += tally.written;
      counts.superseded += tally.superseded;
      counts.failed += tally.failed;
      counts.paused += tally.paused;
      counts.pullsStarted += tally.pullsStarted;
      counts.pulled += tally.pulled;
      counts.deferred += tally.deferred;
      counts.refused += tally.refused;
      if (end === LINK_CHECK_END.throttled) {
        throttled.add(group.organizationId);
      }
    }
    counts.throttledOrganizations = throttled.size;
    logger.info("scheduler.sharepoint_sync_poll", counts);
  };

export const pollSharepointLinks = createSharepointSyncPollTask({});

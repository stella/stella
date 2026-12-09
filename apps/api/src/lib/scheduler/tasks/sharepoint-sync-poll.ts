/**
 * Checks synced SharePoint links for changes made in SharePoint. Each link is
 * checked by the member who chose to keep it in sync, through that member's
 * own connection; the check records what it found on the link and changes no
 * document. Off unless `FEATURE_SHAREPOINT_SYNC` is set.
 */
import { panic } from "better-result";
import { and, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  sharepointFileLinks,
} from "@/api/db/schema";
import type { RlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import {
  checkMemberLinks,
  LINK_CHECK_END,
  type LinkCheckEnd,
  type LinkCheckTally,
} from "@/api/handlers/sharepoint/sync/check-links";
import type { AuditExecutionContext } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withSkipLockedBatch } from "@/api/lib/db/aggregate-lock";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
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
   * Due links one run looks at to fill the batch fairly. The scan is oldest
   * first, so an organization with more due links than this ahead of
   * another's delays that one until its backlog fits the scan.
   */
  scanLimit: 800,
} as const;

type ClaimedLink = {
  id: SafeId<"sharepointFileLink">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  syncUserId: SafeId<"user">;
};

/**
 * Up to {@link SHAREPOINT_SYNC_POLL.perOrganizationLimit} of `due` per
 * organization, oldest first, at most {@link SHAREPOINT_SYNC_POLL.batchLimit}.
 */
const pickFairly = <T extends { organizationId: string }>(
  due: readonly T[],
): T[] => {
  const perOrganization = new Map<string, number>();
  const picked: T[] = [];
  for (const link of due) {
    if (picked.length === SHAREPOINT_SYNC_POLL.batchLimit) {
      break;
    }
    const taken = perOrganization.get(link.organizationId) ?? 0;
    if (taken < SHAREPOINT_SYNC_POLL.perOrganizationLimit) {
      perOrganization.set(link.organizationId, taken + 1);
      picked.push(link);
    }
  }
  return picked;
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
    limit: SHAREPOINT_SYNC_POLL.scanLimit,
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
            eq(sharepointFileLinks.mode, SHAREPOINT_FILE_LINK_MODE.synced),
            isNotNull(sharepointFileLinks.syncUserId),
            lte(
              sharepointFileLinks.nextCheckAt,
              sql`${now.toISOString()}::timestamptz`,
            ),
          ),
        )
        .$dynamic(),
    run: async (tx, due) => {
      const picked = pickFairly(due);
      if (picked.length === 0) {
        return [];
      }
      // audit: skip - schedules the link's next check; what the check finds is audited
      await tx
        .update(sharepointFileLinks)
        .set({
          nextCheckAt: new Date(
            now.getTime() + SHAREPOINT_SYNC_POLL.intervalMs,
          ),
        })
        .where(
          inArray(
            sharepointFileLinks.id,
            picked.map(({ id }) => id),
          ),
        );
      return picked.map((link) => ({
        id: link.id,
        organizationId: brandPersistedOrganizationId(link.organizationId),
        workspaceId: brandPersistedWorkspaceId(link.workspaceId),
        syncUserId: brandPersistedUserId(
          link.syncUserId ?? panic("A claimed link has a checking member"),
        ),
      }));
    },
  });

/**
 * Holds off an organization's synced links until Graph's `Retry-After` has
 * passed. Throttling applies to the tenant, so the other members' links wait
 * too.
 */
const deferOrganization = async ({
  db,
  organizationId,
  until,
}: {
  db: SchedulerDb;
  organizationId: SafeId<"organization">;
  until: Date;
}): Promise<void> => {
  // audit: skip - reschedules checks after Graph throttling; nothing is observed
  await db
    .update(sharepointFileLinks)
    .set({
      nextCheckAt: sql`greatest(${sharepointFileLinks.nextCheckAt}, ${until})`,
    })
    .where(
      and(
        eq(sharepointFileLinks.organizationId, organizationId),
        eq(sharepointFileLinks.mode, SHAREPOINT_FILE_LINK_MODE.synced),
      ),
    );
};

type CheckGroup = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  linkIds: SafeId<"sharepointFileLink">[];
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
        linkIds: [link.id],
      });
    } else {
      group.linkIds.push(link.id);
    }
  }
  return [...groups.values()];
};

type PollCounts = LinkCheckTally & {
  claimed: number;
  throttledOrganizations: number;
};

type CheckGroupOptions = {
  db: SchedulerDb;
  database: RlsDatabase<Transaction> | undefined;
  group: CheckGroup;
  now: Date;
  /** The wall-clock time, for a delay Graph counts from its answer. */
  wallClock: () => Date;
  context: Pick<SchedulerTaskContext, "logger" | "runId" | "signal">;
};

/** The member's check, attributed to this task's run on their behalf. */
const checkGroup = async ({
  db,
  database,
  group,
  now,
  wallClock,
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
  const { tally, end } = await checkMemberLinks({
    actor,
    linkIds: group.linkIds,
    now,
    execution,
    logger,
    signal,
  });
  switch (end.type) {
    case LINK_CHECK_END.done:
      return { tally, end: end.type };
    case LINK_CHECK_END.throttled:
      await deferOrganization({
        db,
        organizationId: group.organizationId,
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
      throttledOrganizations: 0,
    };
    const throttled = new Set<SafeId<"organization">>();
    for (const group of groupClaimed(claimed)) {
      if (signal.aborted) {
        break;
      }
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
        context: { logger, runId, signal },
      });
      counts.unchanged += tally.unchanged;
      counts.written += tally.written;
      counts.superseded += tally.superseded;
      counts.failed += tally.failed;
      counts.paused += tally.paused;
      if (end === LINK_CHECK_END.throttled) {
        throttled.add(group.organizationId);
      }
    }
    counts.throttledOrganizations = throttled.size;
    logger.info("scheduler.sharepoint_sync_poll", counts);
  };

export const pollSharepointLinks = createSharepointSyncPollTask({});

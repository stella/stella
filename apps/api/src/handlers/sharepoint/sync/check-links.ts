import { panic, Result } from "better-result";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_REFUSAL_CODE,
} from "@stll/api-contract/sharepoint";
/**
 * One member's check of their synced links: reads each item through the
 * member's own connection while their access to the matter holds, records
 * what SharePoint reported on the link, then pulls each newer file as a
 * document version written on the member's behalf.
 */
import { pushEach } from "@stll/collections";
import type { PermissionInput } from "@stll/permissions";

import { sharepointFileLinks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { BACKGROUND_RETRY_AFTER_MAX_MS } from "@/api/handlers/sharepoint/graph-client";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  knownEtagOf,
  LINK_CHANGE,
  type ObservedLink,
  observeLink,
} from "@/api/handlers/sharepoint/sync/link-observation";
import {
  PULL_OUTCOME,
  type PullableLink,
  pullLink,
  type PullOutcome,
  type PullWriter,
} from "@/api/handlers/sharepoint/sync/pull-link";
import {
  type RecordedLinkChange,
  recordLinkChange,
} from "@/api/handlers/sharepoint/sync/record-link-change";
import {
  readRemoteItemsOneByOne,
  REMOTE_ITEM_READ,
  REMOTE_READ_END,
} from "@/api/handlers/sharepoint/sync/remote-item-reader";
import {
  type AuditExecutionContext,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import {
  hasCurrentActiveWorkspaceMemberPermission,
  requireCurrentActiveWorkspaceMemberPermission,
} from "@/api/lib/db/member-authority";
import {
  type TimestampCasToken,
  timestampCasToken,
} from "@/api/lib/db/timestamp-cas";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";

/** A link the check could not read or record; it is due again next interval. */
const checkFailed = failureSink({
  event: "sharepoint.link_check_failed",
  expected: [],
});

/**
 * A link as this check last read or wrote it. Its generation names the
 * remote record; a check a member asked for that finds the file as it was
 * writes none, so the row's time of writing names that one.
 */
export type LinkRevision = {
  id: SafeId<"sharepointFileLink">;
  generation: number;
  updatedAt: TimestampCasToken;
};

export const LINK_REVISION_COLUMNS = {
  id: sharepointFileLinks.id,
  generation: sharepointFileLinks.generation,
  updatedAt: timestampCasToken(sharepointFileLinks.updatedAt),
} as const;

const revisionOf = ({
  id,
  generation,
  updatedAt,
}: LinkRevision): LinkRevision => ({ id, generation, updatedAt });

/** Matches each link that nothing wrote since its revision. */
export const linksAtRevisions = (revisions: readonly LinkRevision[]): SQL =>
  sql`(${sharepointFileLinks.id}, ${sharepointFileLinks.generation}, ${sharepointFileLinks.updatedAt}) in (${sql.join(
    revisions.map(
      ({ id, generation, updatedAt }) =>
        sql`(${id}::uuid, ${generation}::integer, ${updatedAt}::timestamptz)`,
    ),
    sql`, `,
  )})`;

/** The link at `generation`, or null when it has moved on from it. */
const readRevision = async (
  tx: Transaction,
  actor: LinkCheckActor,
  { id, generation }: Pick<LinkRevision, "id" | "generation">,
): Promise<LinkRevision | null> => {
  const rows = await tx
    .select(LINK_REVISION_COLUMNS)
    .from(sharepointFileLinks)
    .where(
      and(
        eq(sharepointFileLinks.id, id),
        eq(sharepointFileLinks.workspaceId, actor.workspaceId),
        eq(sharepointFileLinks.generation, generation),
      ),
    )
    .limit(1);
  return rows.at(0) ?? null;
};

type HeldLink = ObservedLink &
  LinkRevision & {
    entityId: SafeId<"entity">;
    driveId: string;
    itemId: string;
  };

type LinkRead = { type: "held"; links: HeldLink[] } | { type: "access-lost" };

type LinkCheckActor = RootRunActor<"schedulerJobRun">;

const holdAccess = async (
  actor: LinkCheckActor,
  tx: Transaction,
): Promise<boolean> => {
  const hold = await holdMemberAccessOnTx(tx, {
    organizationId: actor.organizationId,
    userId: actor.userId,
    workspaceIds: [actor.workspaceId],
  });
  return hold.type === "held" && hold.workspaceIds.length === 1;
};

/** The member's links, read while their access to the matter holds. */
const readHeldLinks = async (
  actor: LinkCheckActor,
  linkIds: readonly SafeId<"sharepointFileLink">[],
): Promise<LinkRead> =>
  await actor.inputDb(async (tx): Promise<LinkRead> => {
    if (!(await holdAccess(actor, tx))) {
      return { type: "access-lost" };
    }
    const links = await tx
      .select({
        ...LINK_REVISION_COLUMNS,
        entityId: sharepointFileLinks.entityId,
        driveId: sharepointFileLinks.driveId,
        itemId: sharepointFileLinks.itemId,
        status: sharepointFileLinks.status,
        remoteEtag: sharepointFileLinks.remoteEtag,
        remoteCtag: sharepointFileLinks.remoteCtag,
        webUrl: sharepointFileLinks.webUrl,
        seenEtag: sharepointFileLinks.seenEtag,
      })
      .from(sharepointFileLinks)
      .where(
        and(
          inArray(sharepointFileLinks.id, [...linkIds]),
          eq(sharepointFileLinks.workspaceId, actor.workspaceId),
          eq(sharepointFileLinks.mode, SHAREPOINT_FILE_LINK_MODE.synced),
          eq(sharepointFileLinks.syncUserId, actor.userId),
        ),
      );
    return { type: "held", links };
  });

const WRITE_OUTCOME = {
  written: "written",
  /** The link moved on since it was read; the newer record stands. */
  superseded: "superseded",
  accessLost: "access-lost",
} as const;

type WriteOutcome =
  | { type: typeof WRITE_OUTCOME.written; revision: LinkRevision }
  | { type: typeof WRITE_OUTCOME.superseded }
  | { type: typeof WRITE_OUTCOME.accessLost };

type WriteChangeOptions = {
  actor: LinkCheckActor;
  execution: AuditExecutionContext;
  link: HeldLink;
  change: RecordedLinkChange;
  now: Date;
};

/** Records one change if nothing wrote the link since the check read it. */
const writeChange = async ({
  actor,
  execution,
  link,
  change,
  now,
}: WriteChangeOptions): Promise<WriteOutcome> => {
  const recordAuditEvent = createBackgroundAuditRecorder({
    organizationId: actor.organizationId,
    workspaceId: actor.workspaceId,
    userId: actor.userId,
    execution,
  });
  return await actor.writeDb(async (tx): Promise<WriteOutcome> => {
    if (!(await holdAccess(actor, tx))) {
      return { type: WRITE_OUTCOME.accessLost };
    }
    const recorded = await recordLinkChange({
      tx,
      link,
      change,
      guard: linksAtRevisions([link]),
      now,
      workspaceId: actor.workspaceId,
      recordAuditEvent,
    });
    if (!recorded) {
      return { type: WRITE_OUTCOME.superseded };
    }
    const revision = await readRevision(tx, actor, {
      id: link.id,
      generation: link.generation + 1,
    });
    return {
      type: WRITE_OUTCOME.written,
      revision:
        revision ?? panic("A recorded change holds its link until it commits"),
    };
  });
};

/** What one member's check did with each of their links. */
export type LinkCheckTally = {
  unchanged: number;
  written: number;
  superseded: number;
  failed: number;
  /** Not checked: the member lost access or their connection lapsed. */
  paused: number;
  /** Pulls started; each downloads one file. */
  pullsStarted: number;
  /** New document versions written. */
  pulled: number;
  /** Not pulled: the document is open for editing. */
  deferred: number;
  /** The newer file cannot become a version; the link is `pull_failed`. */
  refused: number;
};

export const LINK_CHECK_END = {
  done: "done",
  throttled: "throttled",
} as const;

/**
 * Why the check stopped. A throttled check left links unread; an aborted one
 * ends `done`, since the caller holds the aborted signal.
 */
export type LinkCheckEnd =
  | { type: typeof LINK_CHECK_END.done }
  | { type: typeof LINK_CHECK_END.throttled; retryAfterMs: number };

/**
 * Which links the check read and recorded (and pulled, where SharePoint was
 * ahead), and which it could not: those it failed on, and those it held off
 * because their member cannot check them now. The caller schedules each
 * link's next check from these, while the link still stands at its revision.
 * A link something else wrote meanwhile is in none: that record is newer.
 */
export type LinkCheckResults = {
  checked: LinkRevision[];
  failed: LinkRevision[];
  paused: LinkRevision[];
};

export type MemberLinkCheck = {
  tally: LinkCheckTally;
  results: LinkCheckResults;
  end: LinkCheckEnd;
};

/**
 * The member's connection cannot be used now: SharePoint is off for the
 * organization (403, 404), the member never connected (404), or must
 * reconnect (409). Nothing reaches Graph; the links wait for the member.
 */
const PAUSED_CONNECTION_STATUSES: ReadonlySet<number> = new Set([
  403, 404, 409,
]);

const isPausedConnection = (error: unknown): boolean =>
  HandlerError.is(error) && PAUSED_CONNECTION_STATUSES.has(error.status);

const DONE = { type: LINK_CHECK_END.done } as const;

type CheckMemberLinksOptions = {
  actor: LinkCheckActor;
  /** The links to check, as their claim left them. */
  links: readonly LinkRevision[];
  now: Date;
  /** Who the check's audit events name as performing it. */
  execution: AuditExecutionContext;
  /** How many files the check may download after reading the items. */
  pullBudget: number;
} & Pick<SchedulerTaskContext, "logger" | "signal">;

export const checkMemberLinks = async ({
  actor,
  links: claimed,
  now,
  execution,
  pullBudget,
  logger,
  signal,
}: CheckMemberLinksOptions): Promise<MemberLinkCheck> => {
  const tally: LinkCheckTally = {
    unchanged: 0,
    written: 0,
    superseded: 0,
    failed: 0,
    paused: 0,
    pullsStarted: 0,
    pulled: 0,
    deferred: 0,
    refused: 0,
  };
  const results: LinkCheckResults = { checked: [], failed: [], paused: [] };
  const read = await readHeldLinks(
    actor,
    claimed.map(({ id }) => id),
  );
  if (read.type === "access-lost") {
    tally.paused += claimed.length;
    pushEach(results.paused, claimed);
    logger.warn("sharepoint.link_check_member_access_lost", {
      "organization.id": actor.organizationId,
      "workspace.id": actor.workspaceId,
    });
    return { tally, results, end: DONE };
  }
  // A claimed link the read no longer finds moved on since the claim (a
  // snapshot now, or another member checks it), or the member's matter access
  // hides it. Scheduling it as held off backs the hidden one off; the one that
  // moved on no longer stands at its claim's revision.
  const readable = new Set(read.links.map(({ id }) => id));
  const unread = claimed.filter(({ id }) => !readable.has(id));
  tally.superseded += unread.length;
  pushEach(results.paused, unread);
  if (read.links.length === 0) {
    return { tally, results, end: DONE };
  }
  const readRevisions = read.links.map(revisionOf);
  const byId = new Map<string, (typeof read.links)[number]>();
  for (const link of read.links) {
    byId.set(link.id, link);
  }
  const batch = await withSharepointGraph({
    capability: "files.read",
    organizationId: actor.organizationId,
    userId: actor.userId,
    safeDb: actor.inputSafeDb,
    recordAuditEvent: createBackgroundAuditRecorder({
      organizationId: actor.organizationId,
      workspaceId: null,
      userId: actor.userId,
      execution,
    }),
    signal,
    call: async (graphAccess) =>
      await readRemoteItemsOneByOne({
        graphAccess,
        items: read.links.map((link) => ({
          linkId: link.id,
          driveId: link.driveId,
          itemId: link.itemId,
          knownEtag: knownEtagOf(link),
        })),
        signal,
      }),
  });
  if (Result.isError(batch)) {
    if (isPausedConnection(batch.error)) {
      tally.paused += read.links.length;
      pushEach(results.paused, readRevisions);
      return { tally, results, end: DONE };
    }
    tally.failed += read.links.length;
    pushEach(results.failed, readRevisions);
    observeFailure(batch.error, {
      sink: checkFailed,
      ctx: { organizationId: actor.organizationId, phase: "read_batch" },
    });
    return { tally, results, end: DONE };
  }
  for (const item of batch.value.reads) {
    const link = byId.get(item.linkId) ?? panic("A read names a held link");
    if (item.type === REMOTE_ITEM_READ.failed) {
      tally.failed += 1;
      results.failed.push(revisionOf(link));
      observeFailure(item.error, {
        sink: checkFailed,
        ctx: { entityId: link.entityId, phase: "read_item" },
      });
      continue;
    }
    const change = observeLink(link, item.observation);
    if (change.type === LINK_CHANGE.unchanged) {
      tally.unchanged += 1;
      results.checked.push(revisionOf(link));
      continue;
    }
    const written = await Result.tryPromise(
      // db-await-in-loop: each changed link commits in its own fenced transaction, so one refused write keeps the others; a member's batch bounds the loop.
      async () => await writeChange({ actor, execution, link, change, now }),
    );
    if (Result.isError(written)) {
      tally.failed += 1;
      results.failed.push(revisionOf(link));
      observeFailure(written.error, {
        sink: checkFailed,
        ctx: { entityId: link.entityId, phase: "write_link" },
      });
      continue;
    }
    switch (written.value.type) {
      case WRITE_OUTCOME.written:
        tally.written += 1;
        results.checked.push(written.value.revision);
        break;
      case WRITE_OUTCOME.superseded:
        tally.superseded += 1;
        break;
      case WRITE_OUTCOME.accessLost:
        tally.paused += 1;
        results.paused.push(revisionOf(link));
        break;
      default:
        written.value satisfies never;
        return panic("Unhandled SharePoint link write outcome");
    }
  }
  const { end } = batch.value;
  switch (end.type) {
    case REMOTE_READ_END.complete:
      return {
        tally,
        results,
        end: await pullAheadLinks({
          actor,
          // Only links this check read: one it failed to read already backs
          // off, and is not pulled on an older reading.
          links: [...results.checked],
          now,
          execution,
          pullBudget,
          signal,
          tally,
          results,
        }),
      };
    case REMOTE_READ_END.aborted:
      return { tally, results, end: DONE };
    case REMOTE_READ_END.throttled:
      return {
        tally,
        results,
        end: { type: LINK_CHECK_END.throttled, retryAfterMs: end.retryAfterMs },
      };
    default:
      end satisfies never;
      return panic("Unhandled SharePoint read end");
  }
};

/** Documents of the member that may take a new version as them. */
const PULL_PERMISSIONS = {
  entity: ["update"],
} as const satisfies PermissionInput;

type PullRead =
  | { type: "held"; links: PullableLink[] }
  /** The member may not write the documents: their ahead links wait. */
  | { type: "access-lost"; linkIds: SafeId<"sharepointFileLink">[] };

/** The links SharePoint holds a newer file for, as the check left them. */
const readAheadLinks = async (
  actor: LinkCheckActor,
  revisions: readonly LinkRevision[],
): Promise<PullRead> =>
  await actor.inputDb(async (tx): Promise<PullRead> => {
    const permitted = await hasCurrentActiveWorkspaceMemberPermission({
      db: tx,
      organizationId: actor.organizationId,
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      permissions: PULL_PERMISSIONS,
    });
    const links = await tx
      .select({
        ...LINK_REVISION_COLUMNS,
        entityId: sharepointFileLinks.entityId,
        driveId: sharepointFileLinks.driveId,
        itemId: sharepointFileLinks.itemId,
        status: sharepointFileLinks.status,
        remoteEtag: sharepointFileLinks.remoteEtag,
        remoteCtag: sharepointFileLinks.remoteCtag,
        webUrl: sharepointFileLinks.webUrl,
        remoteContentHash: sharepointFileLinks.remoteContentHash,
        syncedVersionId: sharepointFileLinks.syncedVersionId,
      })
      .from(sharepointFileLinks)
      .where(
        and(
          linksAtRevisions(revisions),
          eq(sharepointFileLinks.workspaceId, actor.workspaceId),
          eq(sharepointFileLinks.mode, SHAREPOINT_FILE_LINK_MODE.synced),
          eq(sharepointFileLinks.syncUserId, actor.userId),
          eq(
            sharepointFileLinks.status,
            SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
          ),
        ),
      );
    return permitted
      ? { type: "held", links }
      : { type: "access-lost", linkIds: links.map(({ id }) => id) };
  });

type PullAheadLinksOptions = Omit<CheckMemberLinksOptions, "logger"> & {
  tally: LinkCheckTally;
  results: LinkCheckResults;
};

/**
 * A link the check read whose pull then could not run or failed: it is
 * scheduled as missed, so a file that keeps failing backs off like one the
 * check cannot read.
 */
const markPullMissed = (
  results: LinkCheckResults,
  linkId: SafeId<"sharepointFileLink">,
  missed: "failed" | "paused",
): void => {
  results[missed].push(takeChecked(results, linkId));
};

/** Takes a link out of those the check read, to place it anew. */
const takeChecked = (
  results: LinkCheckResults,
  linkId: SafeId<"sharepointFileLink">,
): LinkRevision => {
  const revision =
    results.checked.find(({ id }) => id === linkId) ??
    panic("A pull ran for a link this check did not read");
  results.checked = results.checked.filter(({ id }) => id !== linkId);
  return revision;
};

/**
 * Pulls, one at a time, each link the check left `remote_ahead`. A pull that
 * fails backs its link off; it does not stop the rest.
 */
const pullAheadLinks = async ({
  actor,
  links,
  now,
  execution,
  pullBudget,
  signal,
  tally,
  results,
}: PullAheadLinksOptions): Promise<LinkCheckEnd> => {
  if (pullBudget <= 0 || links.length === 0) {
    return DONE;
  }
  const read = await readAheadLinks(actor, links);
  if (read.type === "access-lost") {
    tally.paused += read.linkIds.length;
    for (const linkId of read.linkIds) {
      markPullMissed(results, linkId, "paused");
    }
    return DONE;
  }
  if (read.links.length === 0) {
    return DONE;
  }
  const recordAuditEvent = createBackgroundAuditRecorder({
    organizationId: actor.organizationId,
    workspaceId: actor.workspaceId,
    userId: actor.userId,
    execution,
  });
  const writer: PullWriter = {
    safeDb: actor.writeSafeDb,
    // The version's transaction holds the member's access and rechecks their
    // permission first, before the version writer's locks.
    authority: {
      type: "current-member",
      authorize: async (tx) => {
        await requireCurrentActiveWorkspaceMemberPermission({
          db: tx,
          organizationId: actor.organizationId,
          userId: actor.userId,
          workspaceId: actor.workspaceId,
          permissions: PULL_PERMISSIONS,
        });
      },
    },
    organizationId: actor.organizationId,
    workspaceId: actor.workspaceId,
    userId: actor.userId,
    recordAuditEvent,
  };
  const session = {
    capability: "files.read" as const,
    organizationId: actor.organizationId,
    userId: actor.userId,
    safeDb: actor.inputSafeDb,
    recordAuditEvent: createBackgroundAuditRecorder({
      organizationId: actor.organizationId,
      workspaceId: null,
      userId: actor.userId,
      execution,
    }),
    signal,
  };
  const isAborted = () => signal.aborted;
  let groupPullsStarted = 0;
  for (const [position, link] of read.links.entries()) {
    if (isAborted() || groupPullsStarted >= pullBudget) {
      break;
    }
    // Each pull takes the connection's token as it stands then, so a batch
    // that outlasts one token never presents it expired.
    const outcome = await Result.tryPromise(
      async () =>
        // One download at a time bounds memory to one file and stops at the
        // first throttling answer.
        await withSharepointGraph({
          ...session,
          call: async (graphAccess) =>
            await pullLink({
              graphAccess,
              link,
              writer,
              trigger: { type: "refresh" },
              now,
              retryAfterMaxMs: BACKGROUND_RETRY_AFTER_MAX_MS,
              signal,
            }),
        }),
    );
    if (isAborted()) {
      break;
    }
    if (Result.isError(outcome)) {
      groupPullsStarted += 1;
      tally.pullsStarted += 1;
      tally.failed += 1;
      markPullMissed(results, link.id, "failed");
      observeFailure(outcome.error, {
        sink: checkFailed,
        ctx: { entityId: link.entityId, phase: "pull" },
      });
      continue;
    }
    if (Result.isError(outcome.value)) {
      groupPullsStarted += 1;
      tally.pullsStarted += 1;
      const { error } = outcome.value;
      if (!HandlerError.is(error)) {
        tally.failed += 1;
        markPullMissed(results, link.id, "failed");
        observeFailure(error, {
          sink: checkFailed,
          ctx: { entityId: link.entityId, phase: "pull" },
        });
        continue;
      }
      if (error.code === SHAREPOINT_REFUSAL_CODE.throttled) {
        return {
          type: LINK_CHECK_END.throttled,
          retryAfterMs:
            error.retryAfterMs ??
            panic("A throttling refusal carries its Retry-After"),
        };
      }
      // The connection cannot be used now (off, gone, or a revoked grant the
      // session marked for reconnect): the links not yet pulled wait as their
      // member's links do.
      const missed = isPausedConnection(error) ? "paused" : "failed";
      const unpulled = read.links.slice(position);
      tally[missed] += unpulled.length;
      for (const { id } of unpulled) {
        markPullMissed(results, id, missed);
      }
      if (missed === "failed") {
        observeFailure(error, {
          sink: checkFailed,
          ctx: { organizationId: actor.organizationId, phase: "pull_batch" },
        });
      }
      return DONE;
    }
    if (
      outcome.value.value.type !== PULL_OUTCOME.deferred ||
      outcome.value.value.downloaded
    ) {
      groupPullsStarted += 1;
      tally.pullsStarted += 1;
    }
    const pulled = countPull(tally, outcome.value.value, link.entityId);
    switch (pulled) {
      case PULLED_LINK.asRead:
        break;
      case PULLED_LINK.missed:
        markPullMissed(results, link.id, "failed");
        break;
      case PULLED_LINK.superseded:
        takeChecked(results, link.id);
        break;
      case PULLED_LINK.written: {
        takeChecked(results, link.id);
        const revision = await actor.inputDb(
          // db-await-in-loop: follows the one pull this pass made; the run's pull limit bounds it.
          async (tx) =>
            await readRevision(tx, actor, {
              id: link.id,
              generation: link.generation + 1,
            }),
        );
        if (revision !== null) {
          results.checked.push(revision);
        }
        break;
      }
      default:
        pulled satisfies never;
        return panic("Unhandled link after a SharePoint pull");
    }
  }
  return DONE;
};

/** How a pull left its link. */
const PULLED_LINK = {
  /** As the check read it. */
  asRead: "as_read",
  /** At its next generation. */
  written: "written",
  /** As it was, and the pull must back off. */
  missed: "missed",
  /** As something else wrote it meanwhile. */
  superseded: "superseded",
} as const;

type PulledLink = (typeof PULLED_LINK)[keyof typeof PULLED_LINK];

/** Counts the pull's outcome and answers how it left the link. */
const countPull = (
  tally: LinkCheckTally,
  outcome: PullOutcome,
  entityId: SafeId<"entity">,
): PulledLink => {
  switch (outcome.type) {
    case PULL_OUTCOME.pulled:
      tally.pulled += 1;
      return PULLED_LINK.written;
    case PULL_OUTCOME.inSync:
      tally.written += 1;
      return PULLED_LINK.written;
    case PULL_OUTCOME.deferred:
      tally.deferred += 1;
      return PULLED_LINK.asRead;
    case PULL_OUTCOME.superseded:
      tally.superseded += 1;
      return PULLED_LINK.superseded;
    case PULL_OUTCOME.refused:
      // An ahead link moves to `pull_failed` with it.
      tally.refused += 1;
      return PULLED_LINK.written;
    case PULL_OUTCOME.retry:
      tally.failed += 1;
      observeFailure(outcome.error, {
        sink: checkFailed,
        ctx: { entityId, phase: "pull" },
      });
      return PULLED_LINK.missed;
    default:
      outcome satisfies never;
      return panic("Unhandled SharePoint pull outcome");
  }
};

import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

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
import { linkStatusAuditEvent } from "@/api/handlers/sharepoint/file-links";
import { BACKGROUND_RETRY_AFTER_MAX_MS } from "@/api/handlers/sharepoint/graph-client";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  knownEtagOf,
  LINK_CHANGE,
  type LinkChange,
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
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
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

type HeldLink = ObservedLink & {
  id: SafeId<"sharepointFileLink">;
  entityId: SafeId<"entity">;
  driveId: string;
  itemId: string;
  generation: number;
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
        id: sharepointFileLinks.id,
        entityId: sharepointFileLinks.entityId,
        driveId: sharepointFileLinks.driveId,
        itemId: sharepointFileLinks.itemId,
        status: sharepointFileLinks.status,
        remoteEtag: sharepointFileLinks.remoteEtag,
        remoteCtag: sharepointFileLinks.remoteCtag,
        seenEtag: sharepointFileLinks.seenEtag,
        generation: sharepointFileLinks.generation,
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

type WriteOutcome = (typeof WRITE_OUTCOME)[keyof typeof WRITE_OUTCOME];

type WriteChangeOptions = {
  actor: LinkCheckActor;
  execution: AuditExecutionContext;
  link: HeldLink;
  change: Exclude<LinkChange, { type: typeof LINK_CHANGE.unchanged }>;
  now: Date;
};

/** Records one change, fenced on the generation the check read. */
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
      return WRITE_OUTCOME.accessLost;
    }
    const fence = { fence: link.generation, nextFence: link.generation + 1 };
    const recordTransitionAuditEvent = async (
      auditTx: Transaction,
      row: { status: ObservedLink["status"] },
    ) => {
      // A rename in sync, or a newer ETag while ahead, changes no status.
      if (row.status === link.status) {
        return;
      }
      await recordAuditEvent(
        auditTx,
        linkStatusAuditEvent({
          workspaceId: actor.workspaceId,
          entityId: link.entityId,
          linkId: link.id,
          from: link.status,
          to: row.status,
        }),
      );
    };
    const spec = TRANSITIONS.sharepointFileLinks;
    const moved = await (async () => {
      switch (change.type) {
        case LINK_CHANGE.inSync:
          return await transition({
            tx,
            spec,
            id: link.id,
            options: {
              from: [
                SHAREPOINT_FILE_LINK_STATUS.inSync,
                SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
                SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
                SHAREPOINT_FILE_LINK_STATUS.accessLost,
                SHAREPOINT_FILE_LINK_STATUS.pullFailed,
                SHAREPOINT_FILE_LINK_STATUS.pushRefused,
              ],
              to: SHAREPOINT_FILE_LINK_STATUS.inSync,
              ...fence,
              set: {
                remoteEtag: change.remoteEtag,
                remoteCtag: change.remoteCtag,
                seenEtag: null,
                seenAt: null,
                observedAt: null,
                failureCode: null,
              },
            },
            recordTransitionAuditEvent,
          });
        case LINK_CHANGE.remoteAhead:
          return await transition({
            tx,
            spec,
            id: link.id,
            options: {
              from: [
                SHAREPOINT_FILE_LINK_STATUS.inSync,
                SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
                SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
                SHAREPOINT_FILE_LINK_STATUS.accessLost,
                SHAREPOINT_FILE_LINK_STATUS.pullFailed,
                SHAREPOINT_FILE_LINK_STATUS.pushRefused,
              ],
              to: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
              ...fence,
              set: {
                seenEtag: change.seenEtag,
                seenAt: now,
                observedAt: null,
                failureCode: null,
              },
            },
            recordTransitionAuditEvent,
          });
        case LINK_CHANGE.remoteUnavailable:
          return await transition({
            tx,
            spec,
            id: link.id,
            options: {
              from: [
                SHAREPOINT_FILE_LINK_STATUS.inSync,
                SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
                SHAREPOINT_FILE_LINK_STATUS.accessLost,
                SHAREPOINT_FILE_LINK_STATUS.pullFailed,
                SHAREPOINT_FILE_LINK_STATUS.pushBlocked,
                SHAREPOINT_FILE_LINK_STATUS.pushRefused,
              ],
              to: SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
              ...fence,
              set: {
                seenEtag: null,
                seenAt: null,
                observedAt: now,
                failureCode: null,
              },
            },
            recordTransitionAuditEvent,
          });
        case LINK_CHANGE.accessLost:
          return await transition({
            tx,
            spec,
            id: link.id,
            options: {
              from: [
                SHAREPOINT_FILE_LINK_STATUS.inSync,
                SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
                SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
                SHAREPOINT_FILE_LINK_STATUS.pullFailed,
                SHAREPOINT_FILE_LINK_STATUS.pushBlocked,
                SHAREPOINT_FILE_LINK_STATUS.pushRefused,
              ],
              to: SHAREPOINT_FILE_LINK_STATUS.accessLost,
              ...fence,
              set: {
                seenEtag: null,
                seenAt: null,
                observedAt: now,
                failureCode: null,
              },
            },
            recordTransitionAuditEvent,
          });
        default:
          change satisfies never;
          return panic("Unhandled SharePoint link change");
      }
    })();
    return moved.type === "transitioned"
      ? WRITE_OUTCOME.written
      : WRITE_OUTCOME.superseded;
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
 * link's next check from these.
 */
export type LinkCheckResults = {
  checked: SafeId<"sharepointFileLink">[];
  failed: SafeId<"sharepointFileLink">[];
  paused: SafeId<"sharepointFileLink">[];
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
  linkIds: readonly SafeId<"sharepointFileLink">[];
  now: Date;
  /** Who the check's audit events name as performing it. */
  execution: AuditExecutionContext;
  /** How many files the check may download after reading the items. */
  pullBudget: number;
} & Pick<SchedulerTaskContext, "logger" | "signal">;

export const checkMemberLinks = async ({
  actor,
  linkIds,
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
  const read = await readHeldLinks(actor, linkIds);
  if (read.type === "access-lost") {
    tally.paused += linkIds.length;
    pushEach(results.paused, linkIds);
    logger.warn("sharepoint.link_check_member_access_lost", {
      "organization.id": actor.organizationId,
      "workspace.id": actor.workspaceId,
    });
    return { tally, results, end: DONE };
  }
  // A claimed link the read no longer finds moved on since the claim (a
  // snapshot now, or another member checks it), or the member's matter access
  // hides it. Scheduling it as held off backs the hidden one off; the one that
  // moved on is no longer this check's to schedule.
  const readable = new Set(read.links.map(({ id }) => id));
  const unread = linkIds.filter((id) => !readable.has(id));
  tally.superseded += unread.length;
  pushEach(results.paused, unread);
  if (read.links.length === 0) {
    return { tally, results, end: DONE };
  }
  const readIds = read.links.map(({ id }) => id);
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
    call: async (accessToken) =>
      await readRemoteItemsOneByOne({
        accessToken,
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
      pushEach(results.paused, readIds);
      return { tally, results, end: DONE };
    }
    tally.failed += read.links.length;
    pushEach(results.failed, readIds);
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
      results.failed.push(link.id);
      observeFailure(item.error, {
        sink: checkFailed,
        ctx: { entityId: link.entityId, phase: "read_item" },
      });
      continue;
    }
    const change = observeLink(link, item.observation);
    if (change.type === LINK_CHANGE.unchanged) {
      tally.unchanged += 1;
      results.checked.push(link.id);
      continue;
    }
    const written = await Result.tryPromise(
      // db-await-in-loop: each changed link commits in its own fenced transaction, so one refused write keeps the others; a member's batch bounds the loop.
      async () => await writeChange({ actor, execution, link, change, now }),
    );
    if (Result.isError(written)) {
      tally.failed += 1;
      results.failed.push(link.id);
      observeFailure(written.error, {
        sink: checkFailed,
        ctx: { entityId: link.entityId, phase: "write_link" },
      });
      continue;
    }
    switch (written.value) {
      case WRITE_OUTCOME.written:
        tally.written += 1;
        results.checked.push(link.id);
        break;
      case WRITE_OUTCOME.superseded:
        tally.superseded += 1;
        results.checked.push(link.id);
        break;
      case WRITE_OUTCOME.accessLost:
        tally.paused += 1;
        results.paused.push(link.id);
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
          linkIds: [...results.checked],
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

/** The member's links SharePoint holds a newer file for. */
const readAheadLinks = async (
  actor: LinkCheckActor,
  linkIds: readonly SafeId<"sharepointFileLink">[],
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
        id: sharepointFileLinks.id,
        entityId: sharepointFileLinks.entityId,
        driveId: sharepointFileLinks.driveId,
        itemId: sharepointFileLinks.itemId,
        status: sharepointFileLinks.status,
        remoteEtag: sharepointFileLinks.remoteEtag,
        remoteCtag: sharepointFileLinks.remoteCtag,
        webUrl: sharepointFileLinks.webUrl,
        remoteContentHash: sharepointFileLinks.remoteContentHash,
        syncedVersionId: sharepointFileLinks.syncedVersionId,
        generation: sharepointFileLinks.generation,
      })
      .from(sharepointFileLinks)
      .where(
        and(
          inArray(sharepointFileLinks.id, [...linkIds]),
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
  if (!results.checked.includes(linkId)) {
    panic("A pull ran for a link this check did not read");
  }
  results.checked = results.checked.filter((id) => id !== linkId);
  results[missed].push(linkId);
};

/**
 * Pulls, one at a time, each link the check left `remote_ahead`. A pull that
 * fails backs its link off; it does not stop the rest.
 */
const pullAheadLinks = async ({
  actor,
  linkIds,
  now,
  execution,
  pullBudget,
  signal,
  tally,
  results,
}: PullAheadLinksOptions): Promise<LinkCheckEnd> => {
  if (pullBudget <= 0) {
    return DONE;
  }
  const read = await readAheadLinks(actor, linkIds);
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
        // db-await-in-loop: one download at a time bounds memory to one file and stops at the first throttling answer
        await withSharepointGraph({
          ...session,
          call: async (accessToken) =>
            await pullLink({
              accessToken,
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
    if (countPull(tally, outcome.value.value, link.entityId)) {
      markPullMissed(results, link.id, "failed");
    }
  }
  return DONE;
};

/** Counts the pull's outcome; true when the pull missed and must back off. */
const countPull = (
  tally: LinkCheckTally,
  outcome: PullOutcome,
  entityId: SafeId<"entity">,
): boolean => {
  switch (outcome.type) {
    case PULL_OUTCOME.pulled:
      tally.pulled += 1;
      return false;
    case PULL_OUTCOME.inSync:
      tally.written += 1;
      return false;
    case PULL_OUTCOME.deferred:
      tally.deferred += 1;
      return false;
    case PULL_OUTCOME.superseded:
      tally.superseded += 1;
      return false;
    case PULL_OUTCOME.refused:
      tally.refused += 1;
      return false;
    case PULL_OUTCOME.retry:
      tally.failed += 1;
      observeFailure(outcome.error, {
        sink: checkFailed,
        ctx: { entityId, phase: "pull" },
      });
      return true;
    default:
      outcome satisfies never;
      return panic("Unhandled SharePoint pull outcome");
  }
};

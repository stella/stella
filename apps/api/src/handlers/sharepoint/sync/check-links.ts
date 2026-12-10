/**
 * One member's check of their synced links: reads each item through the
 * member's own connection while their access to the matter holds, and
 * records what SharePoint reported on the link. Changes no document.
 */
import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
} from "@stll/api-contract/sharepoint";

import { sharepointFileLinks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { linkStatusAuditEvent } from "@/api/handlers/sharepoint/file-links";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  knownEtagOf,
  LINK_CHANGE,
  type LinkChange,
  type ObservedLink,
  observeLink,
} from "@/api/handlers/sharepoint/sync/link-observation";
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
              ],
              to: SHAREPOINT_FILE_LINK_STATUS.inSync,
              ...fence,
              set: {
                remoteEtag: change.remoteEtag,
                remoteCtag: change.remoteCtag,
                seenEtag: null,
                seenAt: null,
                observedAt: null,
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
              ],
              to: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
              ...fence,
              set: { seenEtag: change.seenEtag, seenAt: now, observedAt: null },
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
              ],
              to: SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
              ...fence,
              set: { seenEtag: null, seenAt: null, observedAt: now },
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
              ],
              to: SHAREPOINT_FILE_LINK_STATUS.accessLost,
              ...fence,
              set: { seenEtag: null, seenAt: null, observedAt: now },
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
 * Which links the check read and recorded, and which it could not: those it
 * failed on, and those it held off because their member cannot check them
 * now. The caller schedules each link's next check from these.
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
} & Pick<SchedulerTaskContext, "logger" | "signal">;

export const checkMemberLinks = async ({
  actor,
  linkIds,
  now,
  execution,
  logger,
  signal,
}: CheckMemberLinksOptions): Promise<MemberLinkCheck> => {
  const tally: LinkCheckTally = {
    unchanged: 0,
    written: 0,
    superseded: 0,
    failed: 0,
    paused: 0,
  };
  const results: LinkCheckResults = { checked: [], failed: [], paused: [] };
  const read = await readHeldLinks(actor, linkIds);
  if (read.type === "access-lost") {
    tally.paused += linkIds.length;
    results.paused.push(...linkIds);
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
  results.paused.push(...unread);
  if (read.links.length === 0) {
    return { tally, results, end: DONE };
  }
  const readIds = read.links.map(({ id }) => id);
  const byId = new Map(read.links.map((link) => [link.id, link]));
  const batch = await withSharepointGraph({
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
      results.paused.push(...readIds);
      return { tally, results, end: DONE };
    }
    tally.failed += read.links.length;
    results.failed.push(...readIds);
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

/**
 * Reads what SharePoint holds now for the items a matter keeps in sync. One
 * interface, so the check can move from one read per item to a drive delta
 * without its callers changing.
 */
import { panic, Result } from "better-result";

import {
  SHAREPOINT_GRAPH_REFUSAL_CODE,
  type SharepointGraphRefusalCode,
} from "@stll/api-contract/sharepoint";

import {
  DRIVE_ITEM_READ,
  getSharepointDriveItemIfChanged,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AccessToken } from "@/api/lib/secret-brands";

/** One linked item to check, with the ETag the link last saw it carry. */
type WatchedItem = {
  linkId: SafeId<"sharepointFileLink">;
  driveId: string;
  itemId: string;
  knownEtag: string;
};

export const REMOTE_OBSERVATION = {
  notModified: "not_modified",
  current: "current",
  unavailable: "unavailable",
  accessLost: "access_lost",
} as const;

/** What SharePoint reported for one item. */
export type RemoteItemObservation =
  /** The item still carries the known ETag. */
  | { type: typeof REMOTE_OBSERVATION.notModified }
  /** The item carries an ETag other than the known one. */
  | {
      type: typeof REMOTE_OBSERVATION.current;
      eTag: string;
      /** Changes only with the content; absent when Graph omits it. */
      cTag: string | null;
    }
  /** Graph has no such item for the member: deleted, moved or unshared. */
  | { type: typeof REMOTE_OBSERVATION.unavailable }
  /** The checking member can no longer read the item. */
  | { type: typeof REMOTE_OBSERVATION.accessLost };

export const REMOTE_ITEM_READ = {
  observed: "observed",
  failed: "failed",
} as const;

type RemoteItemRead =
  | {
      type: typeof REMOTE_ITEM_READ.observed;
      linkId: SafeId<"sharepointFileLink">;
      observation: RemoteItemObservation;
    }
  /** This item could not be read now; the others are unaffected. */
  | {
      type: typeof REMOTE_ITEM_READ.failed;
      linkId: SafeId<"sharepointFileLink">;
      error: HandlerError;
    };

export const REMOTE_READ_END = {
  complete: "complete",
  throttled: "throttled",
  aborted: "aborted",
} as const;

/** Why reading stopped; items after the stop were not read. */
type RemoteReadEnd =
  | { type: typeof REMOTE_READ_END.complete }
  | { type: typeof REMOTE_READ_END.throttled; retryAfterMs: number }
  | { type: typeof REMOTE_READ_END.aborted };

type RemoteReadBatch = {
  reads: RemoteItemRead[];
  end: RemoteReadEnd;
};

type ReadRemoteItemsOptions = {
  accessToken: AccessToken;
  items: readonly WatchedItem[];
  signal: AbortSignal;
};

/**
 * Reads a batch of items as one member. A revoked grant fails the whole
 * batch, so the Graph session marks the connection for reconnect.
 */
export type RemoteItemReader = (
  options: ReadRemoteItemsOptions,
) => Promise<Result<RemoteReadBatch, SharepointGraphError>>;

const SHAREPOINT_GRAPH_REFUSAL_CODES: ReadonlySet<string> = new Set(
  Object.values(SHAREPOINT_GRAPH_REFUSAL_CODE),
);

const isSharepointGraphRefusal = (
  code: string | undefined,
): code is SharepointGraphRefusalCode =>
  code !== undefined && SHAREPOINT_GRAPH_REFUSAL_CODES.has(code);

/** One conditional read per item; stops at the first throttling answer. */
export const readRemoteItemsOneByOne: RemoteItemReader = async ({
  accessToken,
  items,
  signal,
}) => {
  const reads: RemoteItemRead[] = [];
  for (const { linkId, driveId, itemId, knownEtag } of items) {
    if (signal.aborted) {
      return Result.ok({ reads, end: { type: REMOTE_READ_END.aborted } });
    }
    const read = await getSharepointDriveItemIfChanged({
      accessToken,
      driveId,
      itemId,
      ifNoneMatch: knownEtag,
    });
    if (Result.isOk(read)) {
      reads.push(
        read.value.type === DRIVE_ITEM_READ.notModified
          ? {
              type: REMOTE_ITEM_READ.observed,
              linkId,
              observation: { type: REMOTE_OBSERVATION.notModified },
            }
          : readOfCurrent({ linkId, item: read.value.item, knownEtag }),
      );
      continue;
    }
    const { code } = read.error;
    if (!isSharepointGraphRefusal(code)) {
      reads.push({ type: REMOTE_ITEM_READ.failed, linkId, error: read.error });
      continue;
    }
    switch (code) {
      case SHAREPOINT_GRAPH_REFUSAL_CODE.reconnectRequired:
      case SHAREPOINT_GRAPH_REFUSAL_CODE.accountRefused:
        return Result.err(read.error);
      case SHAREPOINT_GRAPH_REFUSAL_CODE.throttled:
        return Result.ok({
          reads,
          end: {
            type: REMOTE_READ_END.throttled,
            retryAfterMs:
              read.error.retryAfterMs ??
              panic("A throttling refusal carries its Retry-After"),
          },
        });
      case SHAREPOINT_GRAPH_REFUSAL_CODE.notFound:
        reads.push({
          type: REMOTE_ITEM_READ.observed,
          linkId,
          observation: { type: REMOTE_OBSERVATION.unavailable },
        });
        break;
      case SHAREPOINT_GRAPH_REFUSAL_CODE.accessDenied:
        reads.push({
          type: REMOTE_ITEM_READ.observed,
          linkId,
          observation: { type: REMOTE_OBSERVATION.accessLost },
        });
        break;
      case SHAREPOINT_GRAPH_REFUSAL_CODE.notConnected:
      case SHAREPOINT_GRAPH_REFUSAL_CODE.invalidCursor:
      case SHAREPOINT_GRAPH_REFUSAL_CODE.notAFile:
      case SHAREPOINT_GRAPH_REFUSAL_CODE.fileTooLarge:
        reads.push({
          type: REMOTE_ITEM_READ.failed,
          linkId,
          error: read.error,
        });
        break;
      default:
        code satisfies never;
        return panic("Unhandled SharePoint refusal");
    }
  }
  return Result.ok({ reads, end: { type: REMOTE_READ_END.complete } });
};

type ReadOfCurrentOptions = {
  linkId: SafeId<"sharepointFileLink">;
  item: { eTag: string | null; cTag: string | null };
  knownEtag: string;
};

/**
 * A 200 that still carries the known ETag means Graph ignored the
 * condition; it reports no change all the same.
 */
const readOfCurrent = ({
  linkId,
  item: { eTag, cTag },
  knownEtag,
}: ReadOfCurrentOptions): RemoteItemRead => {
  if (eTag === null) {
    return {
      type: REMOTE_ITEM_READ.failed,
      linkId,
      error: new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        message: "Microsoft Graph did not report the file's version",
      }),
    };
  }
  return {
    type: REMOTE_ITEM_READ.observed,
    linkId,
    observation:
      eTag === knownEtag
        ? { type: REMOTE_OBSERVATION.notModified }
        : { type: REMOTE_OBSERVATION.current, eTag, cTag },
  };
};

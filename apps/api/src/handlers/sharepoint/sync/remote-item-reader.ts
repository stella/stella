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
  type GraphAccess,
  GraphAccessRefused,
  type GraphRequestError,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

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
      /** Null when Graph omits it. */
      webUrl: string | null;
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

/** How one read of an item ended, before anything is recorded. */
export const ITEM_READ_END = {
  observed: "observed",
  /** Microsoft did not answer about the item; others may still be read. */
  failed: "failed",
  /** Microsoft asked to wait before any further request. */
  throttled: "throttled",
  /** The member's connection cannot be used: no item can be read with it. */
  connectionRefused: "connection_refused",
} as const;

export type ItemReadEnd =
  | {
      type: typeof ITEM_READ_END.observed;
      observation: RemoteItemObservation;
      /** The refusal that says so, when no item came back. */
      refusal: GraphRequestError | null;
    }
  | {
      type: typeof ITEM_READ_END.failed | typeof ITEM_READ_END.throttled;
      error: GraphRequestError;
    }
  | {
      type: typeof ITEM_READ_END.connectionRefused;
      error: GraphAccessRefused;
    };

/**
 * What each refusal of a read says about the item. A refusal that names the
 * item is an observation of it; any other leaves the item unread.
 */
const ITEM_READ_REFUSAL = {
  [SHAREPOINT_GRAPH_REFUSAL_CODE.notFound]: REMOTE_OBSERVATION.unavailable,
  [SHAREPOINT_GRAPH_REFUSAL_CODE.accessDenied]: REMOTE_OBSERVATION.accessLost,
  [SHAREPOINT_GRAPH_REFUSAL_CODE.throttled]: ITEM_READ_END.throttled,
  [SHAREPOINT_GRAPH_REFUSAL_CODE.invalidCursor]: ITEM_READ_END.failed,
  [SHAREPOINT_GRAPH_REFUSAL_CODE.notAFile]: ITEM_READ_END.failed,
  [SHAREPOINT_GRAPH_REFUSAL_CODE.fileTooLarge]: ITEM_READ_END.failed,
} as const satisfies Record<
  SharepointGraphRefusalCode,
  | typeof REMOTE_OBSERVATION.unavailable
  | typeof REMOTE_OBSERVATION.accessLost
  | typeof ITEM_READ_END.failed
  | typeof ITEM_READ_END.throttled
>;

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
  graphAccess: GraphAccess;
  items: readonly WatchedItem[];
  signal: AbortSignal;
};

/** Reads a batch of items as one member; losing the access fails it whole. */
export type RemoteItemReader = (
  options: ReadRemoteItemsOptions,
) => Promise<Result<RemoteReadBatch, GraphAccessRefused>>;

const SHAREPOINT_GRAPH_REFUSAL_CODES: ReadonlySet<string> = new Set(
  Object.values(SHAREPOINT_GRAPH_REFUSAL_CODE),
);

const isSharepointGraphRefusal = (
  code: string | undefined,
): code is SharepointGraphRefusalCode =>
  code !== undefined && SHAREPOINT_GRAPH_REFUSAL_CODES.has(code);

export const refusedItemRead = (error: SharepointGraphError): ItemReadEnd => {
  if (GraphAccessRefused.is(error)) {
    return { type: ITEM_READ_END.connectionRefused, error };
  }
  if (!isSharepointGraphRefusal(error.code)) {
    return { type: ITEM_READ_END.failed, error };
  }
  const said = ITEM_READ_REFUSAL[error.code];
  switch (said) {
    case REMOTE_OBSERVATION.unavailable:
    case REMOTE_OBSERVATION.accessLost:
      return {
        type: ITEM_READ_END.observed,
        observation: { type: said },
        refusal: error,
      };
    case ITEM_READ_END.failed:
    case ITEM_READ_END.throttled:
      return { type: said, error };
    default:
      said satisfies never;
      return panic("Unhandled SharePoint refusal");
  }
};

type ReadRemoteItemOptions = {
  graphAccess: GraphAccess;
  item: Omit<WatchedItem, "linkId">;
  retryAfterMaxMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

/** One conditional read of one item. */
export const readRemoteItem = async ({
  graphAccess,
  item: { driveId, itemId, knownEtag },
  retryAfterMaxMs,
  signal,
}: ReadRemoteItemOptions): Promise<ItemReadEnd> => {
  const read = await getSharepointDriveItemIfChanged({
    graphAccess,
    driveId,
    itemId,
    ifNoneMatch: knownEtag,
    retryAfterMaxMs,
    signal,
  });
  if (Result.isError(read)) {
    return refusedItemRead(read.error);
  }
  return read.value.type === DRIVE_ITEM_READ.notModified
    ? {
        type: ITEM_READ_END.observed,
        observation: { type: REMOTE_OBSERVATION.notModified },
        refusal: null,
      }
    : readOfCurrent({ item: read.value.item, knownEtag });
};

/** One conditional read per item; stops at the first throttling answer. */
export const readRemoteItemsOneByOne: RemoteItemReader = async ({
  graphAccess,
  items,
  signal,
}) => {
  const reads: RemoteItemRead[] = [];
  const isAborted = () => signal.aborted;
  for (const { linkId, ...item } of items) {
    if (isAborted()) {
      return Result.ok({ reads, end: { type: REMOTE_READ_END.aborted } });
    }
    const read = await readRemoteItem({ graphAccess, item, signal });
    // A read cut off with its run says nothing about the file.
    if (isAborted()) {
      return Result.ok({ reads, end: { type: REMOTE_READ_END.aborted } });
    }
    switch (read.type) {
      case ITEM_READ_END.observed:
        reads.push({
          type: REMOTE_ITEM_READ.observed,
          linkId,
          observation: read.observation,
        });
        break;
      case ITEM_READ_END.failed:
        reads.push({
          type: REMOTE_ITEM_READ.failed,
          linkId,
          error: read.error,
        });
        break;
      case ITEM_READ_END.throttled:
        return Result.ok({
          reads,
          end: {
            type: REMOTE_READ_END.throttled,
            retryAfterMs:
              read.error.retryAfterMs ??
              panic("A throttling refusal carries its Retry-After"),
          },
        });
      case ITEM_READ_END.connectionRefused:
        return Result.err(read.error);
      default:
        read satisfies never;
        return panic("Unhandled SharePoint item read");
    }
  }
  return Result.ok({ reads, end: { type: REMOTE_READ_END.complete } });
};

type ReadOfCurrentOptions = {
  item: { eTag: string | null; cTag: string | null; webUrl: string | null };
  knownEtag: string;
};

/**
 * A 200 that still carries the known ETag means Graph ignored the
 * condition; it reports no change all the same.
 */
const readOfCurrent = ({
  item: { eTag, cTag, webUrl },
  knownEtag,
}: ReadOfCurrentOptions): ItemReadEnd => {
  if (eTag === null) {
    return {
      type: ITEM_READ_END.failed,
      error: new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        message: "Microsoft Graph did not report the file's version",
      }),
    };
  }
  return {
    type: ITEM_READ_END.observed,
    refusal: null,
    observation:
      eTag === knownEtag
        ? { type: REMOTE_OBSERVATION.notModified }
        : { type: REMOTE_OBSERVATION.current, eTag, cTag, webUrl },
  };
};

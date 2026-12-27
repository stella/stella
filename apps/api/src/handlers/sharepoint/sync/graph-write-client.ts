/**
 * Writes a linked file's content back to SharePoint through a Graph upload
 * session guarded by `If-Match`: Graph refuses the session while the item
 * carries another tag, so a write never lands over a change it has not seen.
 * A new file is created through a session that fails on a name the folder
 * already holds, so it never replaces a file either.
 *
 * The session's upload URL is pre-authenticated. It is followed only to a
 * Microsoft file host, and fragment requests carry no bearer token, so the
 * token never leaves Graph's own host.
 */
import { panic, Result } from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_REFUSAL,
  type SharepointWriteRefusalKind,
} from "@stll/api-contract/sharepoint";
import { readBodyJsonWithIdleDeadline } from "@stll/fetch/body-reader";
import { Temporal } from "@stll/time";

import {
  BACKGROUND_RETRY_AFTER_MAX_MS,
  driveChildPathOf,
  driveItemPathOf,
  fetchSharepointFileHost,
  type GraphAccess,
  GraphAccessRefused,
  isSharepointFileHostUrl,
  parseRetryAfterMs,
  sendGraphPost,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import { isReconnectRequired } from "@/api/lib/auth/microsoft365/graph-token";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/** Graph wants fragments in multiples of 320 KiB; sixteen make 5 MiB. */
export const UPLOAD_FRAGMENT_BYTES = 16 * 320 * 1024;
const GRAPH_WRITE_TIMEOUT_MS = 10_000;
/** A fragment is up to 5 MiB, so its answer gets longer than a read's. */
const FRAGMENT_TIMEOUT_MS = 60_000;
const UPLOAD_JSON_MAX_BYTES = 64 * 1024;
/** Fragment requests in a row that may bring no progress before the write gives up. */
const FRAGMENT_ATTEMPTS = 3;
/** Graph may forget a session (it expires); the write starts one again. */
const SESSION_STARTS = 2;
/** A write sends no fragment once it has run this long. */
const UPLOAD_BUDGET_MS = 8 * 60_000;
/**
 * How long after it starts a write can still commit: the last fragment it
 * sends may take its whole timeout. A caller that waits this long before it
 * writes the same file again cannot race the earlier write.
 */
export const UPLOAD_COMMIT_WINDOW_MS = UPLOAD_BUDGET_MS + FRAGMENT_TIMEOUT_MS;
const RETRYABLE_FRAGMENT_STATUSES = new Set([416, 500, 502, 504]);

/**
 * The member's connection gave the write no access. It carries that failure
 * whole, which ends the call.
 */
export const ACCESS_REFUSED = "access_refused";

/**
 * Why a write was not confirmed. A kind alone does not say whether the
 * write's bytes landed; the `UploadFailure` that carries it does.
 */
export type SharepointWriteRefusal =
  /** The item no longer carries the tag the write was based on. */
  | { kind: typeof SHAREPOINT_WRITE_REFUSAL.remoteChanged }
  /** The item is checked out or open for editing. */
  | { kind: typeof SHAREPOINT_WRITE_REFUSAL.remoteLocked }
  /** Deleted, moved or unshared. */
  | { kind: typeof SHAREPOINT_WRITE_REFUSAL.remoteUnavailable }
  | { kind: typeof SHAREPOINT_WRITE_REFUSAL.accessDenied }
  | { kind: typeof SHAREPOINT_WRITE_REFUSAL.quotaExceeded }
  | { kind: typeof ACCESS_REFUSED; refused: GraphAccessRefused }
  | { kind: typeof SHAREPOINT_WRITE_REFUSAL.throttled; retryAfterMs: number }
  | {
      kind: typeof SHAREPOINT_WRITE_REFUSAL.upstream;
      message: string;
      cause?: unknown;
    };

export const UPLOAD_FAILURE = {
  /** No fragment that could commit the write went unanswered: none of its bytes landed. */
  refused: "refused",
  /**
   * The answer to a fragment that could commit the write was lost, so its
   * bytes may be in SharePoint; the refusal is what the write met after.
   */
  unconfirmed: "unconfirmed",
} as const;

/** A refusal a replacing write and a new file share. */
type SharedRefusal = Exclude<
  SharepointWriteRefusal,
  { kind: typeof SHAREPOINT_WRITE_REFUSAL.remoteChanged }
>;

/**
 * Why a new file was not created. A refused creation leaves the folder as it
 * was. `remote_unavailable` and `access_denied` name the folder.
 */
export type SharepointCreateRefusal =
  | SharedRefusal
  /** The folder holds an item of that name. */
  | { kind: typeof SHAREPOINT_WRITE_REFUSAL.nameTaken };

type UploadRefusal = SharepointWriteRefusal | SharepointCreateRefusal;

/** How a write that returned no commit ended. */
export type UploadFailure<
  TRefusal extends UploadRefusal = SharepointWriteRefusal,
> = {
  type: (typeof UPLOAD_FAILURE)[keyof typeof UPLOAD_FAILURE];
  refusal: TRefusal;
};

const upstream = (message: string, cause?: unknown): SharedRefusal => ({
  kind: SHAREPOINT_WRITE_REFUSAL.upstream,
  message,
  cause,
});

/** The kind an attempt's record keeps of its refusal. */
export const recordedRefusal = (
  refusal: UploadRefusal,
): SharepointWriteRefusalKind => {
  if (refusal.kind !== ACCESS_REFUSED) {
    return refusal.kind;
  }
  return isReconnectRequired(refusal.refused.refusal)
    ? SHAREPOINT_WRITE_REFUSAL.reconnectRequired
    : SHAREPOINT_WRITE_REFUSAL.upstream;
};

/**
 * What a call fails with for a refused write. Each code's hint names the step
 * that lets a later write land; a lost access stays the call's own failure.
 */
export const writeRefusalError = (
  refusal: SharepointWriteRefusal,
): SharepointGraphError => {
  switch (refusal.kind) {
    case SHAREPOINT_WRITE_REFUSAL.remoteChanged:
      return new HandlerError({
        status: 409,
        code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
        message:
          "The SharePoint file changed since the last sync; this version was not confirmed written",
        hint: "Compare the SharePoint file with this version before writing again.",
      });
    case SHAREPOINT_WRITE_REFUSAL.remoteLocked:
      return new HandlerError({
        status: 409,
        code: SHAREPOINT_REFUSAL_CODE.remoteLocked,
        message: "The SharePoint file is checked out or open for editing",
        hint: "Close the file or check it in within SharePoint, then write again.",
      });
    case SHAREPOINT_WRITE_REFUSAL.remoteUnavailable:
      return new HandlerError({
        status: 404,
        code: SHAREPOINT_REFUSAL_CODE.remoteDeleted,
        message: "The linked SharePoint file was deleted, moved or unshared",
      });
    case SHAREPOINT_WRITE_REFUSAL.accessDenied:
      return new HandlerError({
        status: 403,
        code: SHAREPOINT_REFUSAL_CODE.accessDenied,
        message: "Microsoft denied writing to this SharePoint file",
        hint: "Ask the file's owner for edit access in SharePoint.",
      });
    case SHAREPOINT_WRITE_REFUSAL.quotaExceeded:
      return new HandlerError({
        status: 409,
        code: SHAREPOINT_REFUSAL_CODE.quotaExceeded,
        message: "The SharePoint site has no storage left for this file",
        hint: "Free storage in the SharePoint site, then write again.",
      });
    case ACCESS_REFUSED:
      return refusal.refused;
    case SHAREPOINT_WRITE_REFUSAL.throttled:
      return new HandlerError({
        status: 429,
        code: SHAREPOINT_REFUSAL_CODE.throttled,
        message: "Microsoft Graph is throttling requests",
        retryable: true,
        retryAfterMs: refusal.retryAfterMs,
      });
    case SHAREPOINT_WRITE_REFUSAL.upstream:
      return new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        message: refusal.message,
        cause: refusal.cause,
      });
    default:
      refusal satisfies never;
      return panic("Unhandled SharePoint write refusal");
  }
};

/**
 * What a call fails with for a new file SharePoint did not create. A refusal
 * of the folder names the folder; the rest fail as a write's.
 */
export const createRefusalError = (
  refusal: SharepointCreateRefusal,
): SharepointGraphError => {
  switch (refusal.kind) {
    case SHAREPOINT_WRITE_REFUSAL.nameTaken:
      return new HandlerError({
        status: 409,
        code: SHAREPOINT_REFUSAL_CODE.nameTaken,
        message:
          "The SharePoint folder already holds an item of that name; nothing was written",
        hint: "Choose another file name or folder.",
      });
    case SHAREPOINT_WRITE_REFUSAL.accessDenied:
      return new HandlerError({
        status: 403,
        code: SHAREPOINT_REFUSAL_CODE.destinationDenied,
        message: "Microsoft denied adding files to this SharePoint folder",
        hint: "Choose a folder you may add files to, or ask its owner for access.",
      });
    case SHAREPOINT_WRITE_REFUSAL.remoteUnavailable:
      return new HandlerError({
        status: 404,
        code: SHAREPOINT_REFUSAL_CODE.notFound,
        message: "The SharePoint folder was deleted, moved or unshared",
        hint: "Choose the folder again.",
      });
    case SHAREPOINT_WRITE_REFUSAL.remoteLocked:
    case SHAREPOINT_WRITE_REFUSAL.quotaExceeded:
    case ACCESS_REFUSED:
    case SHAREPOINT_WRITE_REFUSAL.throttled:
    case SHAREPOINT_WRITE_REFUSAL.upstream:
      return writeRefusalError(refusal);
    default:
      refusal satisfies never;
      return panic("Unhandled SharePoint create refusal");
  }
};

/** The refusal Graph's own host answers with, before any fragment. */
const sessionRefusal = <TRefusal extends UploadRefusal>(
  response: Response,
  target: UploadTarget<TRefusal>,
): TRefusal | SharedRefusal => {
  if (response.status === target.sessionConflictStatus) {
    return target.conflict;
  }
  switch (response.status) {
    case 403:
      return { kind: SHAREPOINT_WRITE_REFUSAL.accessDenied };
    case 404:
    case 410:
      return { kind: SHAREPOINT_WRITE_REFUSAL.remoteUnavailable };
    case 423:
      return { kind: SHAREPOINT_WRITE_REFUSAL.remoteLocked };
    case 507:
      return { kind: SHAREPOINT_WRITE_REFUSAL.quotaExceeded };
    case 429:
    case 503:
      return throttled(response);
    default:
      return upstream(
        `Microsoft Graph refused the upload session (HTTP ${response.status})`,
      );
  }
};

const throttled = (response: Response): SharedRefusal => ({
  kind: SHAREPOINT_WRITE_REFUSAL.throttled,
  // The wait is recorded on the link, not slept on, so a long one is kept.
  retryAfterMs: parseRetryAfterMs(
    response.headers.get("retry-after"),
    BACKGROUND_RETRY_AFTER_MAX_MS,
  ),
});

/** The item as the committing request left it. */
export type UploadedDriveItem = { eTag: string; cTag: string | null };

/** A file the committing request created. */
export type CreatedDriveItem = UploadedDriveItem & {
  id: string;
  webUrl: string;
};

/** The committed item as Graph answered for it. */
type CommittedItem = UploadedDriveItem & { id: string; webUrl: string | null };

/** Where an upload session's bytes go, and how Graph refuses them. */
type UploadTarget<TRefusal extends UploadRefusal> = {
  /** Path below the Graph base URL the session opens on. */
  sessionPath: string;
  sessionHeaders: Record<string, string>;
  conflictBehavior: "replace" | "fail";
  /** Graph's status for a failed condition when the session opens. */
  sessionConflictStatus: 409 | 412;
  /** The refusal for a failed condition, at the opening or the commit. */
  conflict: TRefusal;
  /** The item the commit must name; null when the commit creates it. */
  itemId: string | null;
};

const uploadSessionSchema = v.looseObject({ uploadUrl: v.string() });
const sessionStatusSchema = v.looseObject({
  nextExpectedRanges: v.array(v.string()),
});
const committedItemSchema = v.looseObject({
  id: v.string(),
  eTag: v.string(),
  cTag: v.optional(v.string()),
  webUrl: v.optional(v.string()),
});

const readJson = async (
  response: Response,
): Promise<Result<unknown, SharedRefusal>> =>
  await Result.tryPromise({
    try: async (): Promise<unknown> =>
      await readBodyJsonWithIdleDeadline(response, {
        idleMs: GRAPH_WRITE_TIMEOUT_MS,
        maxBytes: UPLOAD_JSON_MAX_BYTES,
      }),
    catch: (cause) =>
      upstream("Microsoft Graph returned an unreadable upload answer", cause),
  });

const discard = async (response: Response) => {
  await Promise.allSettled([response.body?.cancel()]);
};

type UploadContentOptions = {
  graphAccess: GraphAccess;
  driveId: string;
  itemId: string;
  /** The whole file; at least one byte. */
  bytes: Uint8Array;
  /** The tag the write is based on; Graph refuses it once the item moved on. */
  ifMatch: string;
  /**
   * Stops the write: nothing is sent once it aborts, and a commit it cut off
   * stays unconfirmed. Null for a write that runs to its own time limit.
   */
  signal: AbortSignal | null;
};

/** Opens an upload session for the target's bytes. */
const createUploadSession = async <TRefusal extends UploadRefusal>({
  graphAccess,
  target,
  signal,
}: Omit<UploadOptions<TRefusal>, "bytes">): Promise<
  Result<URL, TRefusal | SharedRefusal>
> => {
  const response = await sendGraphPost({
    graphAccess,
    path: `${target.sessionPath}/createUploadSession`,
    headers: target.sessionHeaders,
    json: {
      item: { "@microsoft.graph.conflictBehavior": target.conflictBehavior },
    },
    signal: signal ?? undefined,
  });
  if (Result.isError(response)) {
    const { error } = response;
    return Result.err(
      GraphAccessRefused.is(error)
        ? { kind: ACCESS_REFUSED, refused: error }
        : upstream(error.message, error),
    );
  }
  if (!response.value.ok) {
    await discard(response.value);
    return Result.err(sessionRefusal(response.value, target));
  }
  const body = await readJson(response.value);
  if (Result.isError(body)) {
    return body;
  }
  const parsed = v.safeParse(uploadSessionSchema, body.value);
  const uploadUrl = parsed.success ? URL.parse(parsed.output.uploadUrl) : null;
  return uploadUrl !== null && isSharepointFileHostUrl(uploadUrl)
    ? Result.ok(uploadUrl)
    : Result.err(
        upstream("Microsoft Graph returned an unusable upload session URL"),
      );
};

const FRAGMENT_ANSWER = {
  /** The session expects more bytes from `nextOffset`. */
  accepted: "accepted",
  committed: "committed",
  /** Graph no longer knows the session: it expired or was completed. */
  sessionGone: "session_gone",
  /** Nothing usable came back; the session's status says what arrived. */
  retry: "retry",
  refused: "refused",
} as const;

type FragmentAnswer<TRefusal> =
  | { type: typeof FRAGMENT_ANSWER.accepted; nextOffset: number }
  | { type: typeof FRAGMENT_ANSWER.committed; item: CommittedItem }
  | { type: typeof FRAGMENT_ANSWER.sessionGone }
  | { type: typeof FRAGMENT_ANSWER.retry }
  | {
      type: typeof FRAGMENT_ANSWER.refused;
      refusal: TRefusal | SharedRefusal;
    };

/** The first byte the session still expects, from `nextExpectedRanges`. */
const nextOffsetOf = (body: unknown, total: number): number | null => {
  const parsed = v.safeParse(sessionStatusSchema, body);
  const range = parsed.success ? parsed.output.nextExpectedRanges.at(0) : null;
  const start = range?.split("-").at(0);
  const offset = parseIntegerToken(start, {
    sign: "unsigned",
    min: 0,
  }).unwrapOr(null);
  return offset !== null && offset < total ? offset : null;
};

type UploadHostAnswer<TRefusal extends UploadRefusal> = {
  response: Response;
  target: UploadTarget<TRefusal>;
  total: number;
};

/** What a fragment or status answer from the upload host means. */
const readUploadHostAnswer = async <TRefusal extends UploadRefusal>({
  response,
  target,
  total,
}: UploadHostAnswer<TRefusal>): Promise<FragmentAnswer<TRefusal>> => {
  switch (response.status) {
    case 200:
    case 201:
    case 202: {
      const body = await readJson(response);
      if (Result.isError(body)) {
        return { type: FRAGMENT_ANSWER.retry };
      }
      if (response.status === 202) {
        const nextOffset = nextOffsetOf(body.value, total);
        return nextOffset === null
          ? { type: FRAGMENT_ANSWER.retry }
          : { type: FRAGMENT_ANSWER.accepted, nextOffset };
      }
      // A status read answers 200 with the ranges still expected.
      const nextOffset = nextOffsetOf(body.value, total);
      if (nextOffset !== null) {
        return { type: FRAGMENT_ANSWER.accepted, nextOffset };
      }
      // A commit answer the write cannot use still means the bytes may have
      // landed: the session's status says what arrived.
      const item = v.safeParse(committedItemSchema, body.value);
      if (
        !item.success ||
        (target.itemId !== null && item.output.id !== target.itemId)
      ) {
        return { type: FRAGMENT_ANSWER.retry };
      }
      const { id, eTag, cTag, webUrl } = item.output;
      return {
        type: FRAGMENT_ANSWER.committed,
        item: { id, eTag, cTag: cTag ?? null, webUrl: webUrl ?? null },
      };
    }
    case 404:
      await discard(response);
      return { type: FRAGMENT_ANSWER.sessionGone };
    // The upload host's answer when the item changed, or a file of the name
    // appeared, while the bytes were on their way.
    case 409:
    case 412:
      await discard(response);
      return { type: FRAGMENT_ANSWER.refused, refusal: target.conflict };
    case 423:
      await discard(response);
      return {
        type: FRAGMENT_ANSWER.refused,
        refusal: { kind: SHAREPOINT_WRITE_REFUSAL.remoteLocked },
      };
    case 507:
      await discard(response);
      return {
        type: FRAGMENT_ANSWER.refused,
        refusal: { kind: SHAREPOINT_WRITE_REFUSAL.quotaExceeded },
      };
    case 429:
    case 503:
      await discard(response);
      return { type: FRAGMENT_ANSWER.refused, refusal: throttled(response) };
    default:
      await discard(response);
      // The upload host answers for a pre-authenticated URL, not for the
      // stored grant: its 401 or 403 fails this write, never the grant.
      return RETRYABLE_FRAGMENT_STATUSES.has(response.status)
        ? { type: FRAGMENT_ANSWER.retry }
        : {
            type: FRAGMENT_ANSWER.refused,
            refusal: upstream(
              `The SharePoint upload session refused a fragment (HTTP ${response.status})`,
            ),
          };
  }
};

type UploadHostRequest<TRefusal extends UploadRefusal> = {
  permit: ThirdPartyOutboundPermit;
  uploadUrl: URL;
  target: UploadTarget<TRefusal>;
  bytes: Uint8Array;
  signal: AbortSignal | null;
  /** Absent for a status read. */
  fragment: { start: number; end: number } | null;
};

type SendFragmentsOptions<TRefusal extends UploadRefusal> = Omit<
  UploadHostRequest<TRefusal>,
  "fragment"
> & {
  /** Epoch milliseconds after which no fragment is sent. */
  deadline: number;
  /** How the write's failure reads before this session. */
  failure: UploadFailure["type"];
};

const sendToUploadHost = async <TRefusal extends UploadRefusal>({
  permit,
  uploadUrl,
  target,
  bytes,
  signal,
  fragment,
}: UploadHostRequest<TRefusal>): Promise<FragmentAnswer<TRefusal>> => {
  const sent = await fetchSharepointFileHost(
    uploadUrl,
    fragment === null
      ? {
          permit,
          method: "GET",
          maxBytes: UPLOAD_JSON_MAX_BYTES,
          signal: signal ?? undefined,
          timeout: { type: "headers", ms: FRAGMENT_TIMEOUT_MS },
        }
      : {
          permit,
          maxBytes: UPLOAD_JSON_MAX_BYTES,
          method: "PUT",
          headers: {
            "Content-Range": `bytes ${fragment.start}-${fragment.end - 1}/${bytes.byteLength}`,
          },
          body: bytes.subarray(fragment.start, fragment.end),
          signal: signal ?? undefined,
          timeout: { type: "headers", ms: FRAGMENT_TIMEOUT_MS },
        },
  );
  return Result.isError(sent)
    ? { type: FRAGMENT_ANSWER.retry }
    : await readUploadHostAnswer({
        response: sent.value,
        target,
        total: bytes.byteLength,
      });
};

/**
 * Cancels a session that ended without a commit. While a file is locked,
 * Graph refuses a new session on it for as long as an earlier one is open,
 * so a session left behind would turn the next write's refusal from the lock
 * into an upstream failure. Best effort: the session expires on its own, the
 * write's refusal stands whatever this answers, and a failure is not
 * reported, because the upload URL carries the grant.
 */
const cancelUploadSession = async (
  uploadUrl: URL,
  permit: ThirdPartyOutboundPermit,
): Promise<void> => {
  const sent = await fetchSharepointFileHost(uploadUrl, {
    permit,
    maxBytes: UPLOAD_JSON_MAX_BYTES,
    method: "DELETE",
    timeout: { type: "headers", ms: GRAPH_WRITE_TIMEOUT_MS },
  });
  if (Result.isOk(sent)) {
    await discard(sent.value);
  }
};

const SESSION_END = {
  committed: "committed",
  gone: "gone",
  refused: "refused",
} as const;

type SessionEnd<TRefusal extends UploadRefusal> =
  | { type: typeof SESSION_END.committed; item: CommittedItem }
  /** `failure`: how the write's failure reads after this session. */
  | { type: typeof SESSION_END.gone; failure: UploadFailure["type"] }
  | {
      type: typeof SESSION_END.refused;
      failure: UploadFailure<TRefusal | SharedRefusal>;
    };

/**
 * Sends the bytes through one session. A lost or unusable answer is followed
 * by a status read, and the upload resumes from the first byte the session
 * still expects. Once the answer to the fragment carrying the last byte is
 * lost or unusable, the write stays unconfirmed: that fragment may have
 * committed, even after its answer timed out.
 */
const sendFragments = async <TRefusal extends UploadRefusal>({
  permit,
  uploadUrl,
  target,
  bytes,
  signal,
  deadline,
  failure: before,
}: SendFragmentsOptions<TRefusal>): Promise<SessionEnd<TRefusal>> => {
  let failure = before;
  const refused = (
    refusal: TRefusal | SharedRefusal,
  ): SessionEnd<TRefusal> => ({
    type: SESSION_END.refused,
    failure: { type: failure, refusal },
  });
  let offset = 0;
  // The furthest byte the session has asked for. A session that asks for
  // earlier bytes again is replayed, which is not progress.
  let reached = 0;
  let failures = 0;
  // Each pass either moves `reached` forward or spends one of the failures.
  while (failures < FRAGMENT_ATTEMPTS) {
    if (signal?.aborted === true) {
      return refused(upstream("The SharePoint upload was stopped"));
    }
    if (Temporal.Now.instant().epochMilliseconds >= deadline) {
      return refused(upstream("The SharePoint upload ran out of time"));
    }
    const end = Math.min(offset + UPLOAD_FRAGMENT_BYTES, bytes.byteLength);
    const answer = await sendToUploadHost({
      permit,
      uploadUrl,
      target,
      bytes,
      signal,
      fragment: { start: offset, end },
    });
    if (end === bytes.byteLength && answer.type === FRAGMENT_ANSWER.retry) {
      failure = UPLOAD_FAILURE.unconfirmed;
    }
    const next =
      answer.type === FRAGMENT_ANSWER.retry
        ? await sendToUploadHost({
            permit,
            uploadUrl,
            target,
            bytes,
            signal,
            fragment: null,
          })
        : answer;
    switch (next.type) {
      case FRAGMENT_ANSWER.committed:
        return { type: SESSION_END.committed, item: next.item };
      case FRAGMENT_ANSWER.sessionGone:
        return { type: SESSION_END.gone, failure };
      case FRAGMENT_ANSWER.refused:
        return refused(next.refusal);
      case FRAGMENT_ANSWER.accepted:
        failures = next.nextOffset > reached ? 0 : failures + 1;
        reached = Math.max(reached, next.nextOffset);
        offset = next.nextOffset;
        break;
      case FRAGMENT_ANSWER.retry:
        failures += 1;
        break;
      default:
        next satisfies never;
        return panic("Unhandled upload fragment answer");
    }
  }
  return refused(upstream("The SharePoint upload stopped making progress"));
};

type UploadOptions<TRefusal extends UploadRefusal> = {
  graphAccess: GraphAccess;
  target: UploadTarget<TRefusal>;
  /** The whole file; at least one byte. */
  bytes: Uint8Array;
  signal: AbortSignal | null;
};

/**
 * Sends `bytes` to the target through a session, started again once if
 * Graph forgets it. A lost or unusable answer can hide a commit: the session
 * is gone either way, and the session started again is refused, as the
 * target's conflict unless Graph refuses it sooner for another reason
 * (throttling, a lock), or the write gives up as `upstream`. Such a failure is
 * `unconfirmed`; a `refused` one proves none of the bytes landed. A session
 * that ends refused is cancelled, so it does not stand in the way of the
 * next write. No commit comes later than `UPLOAD_COMMIT_WINDOW_MS` after the
 * call.
 */
const upload = async <TRefusal extends UploadRefusal>({
  graphAccess,
  target,
  bytes,
  signal,
}: UploadOptions<TRefusal>): Promise<
  Result<CommittedItem, UploadFailure<TRefusal | SharedRefusal>>
> => {
  if (bytes.byteLength === 0) {
    return panic("An upload session cannot carry an empty file");
  }
  const deadline = Temporal.Now.instant().epochMilliseconds + UPLOAD_BUDGET_MS;
  let failure: UploadFailure["type"] = UPLOAD_FAILURE.refused;
  for (let start = 0; start < SESSION_STARTS; start += 1) {
    const uploadUrl = await createUploadSession({
      graphAccess,
      target,
      signal,
    });
    if (Result.isError(uploadUrl)) {
      return Result.err({ type: failure, refusal: uploadUrl.error });
    }
    // Annotated: `failure` is reassigned from `end` below, so inferring
    // `end` from a call that reads `failure` would be circular.
    const end: SessionEnd<TRefusal> = await sendFragments({
      permit: graphAccess.permit,
      uploadUrl: uploadUrl.value,
      target,
      bytes,
      signal,
      deadline,
      failure,
    });
    switch (end.type) {
      case SESSION_END.committed:
        return Result.ok(end.item);
      case SESSION_END.refused:
        await cancelUploadSession(uploadUrl.value, graphAccess.permit);
        return Result.err(end.failure);
      // Graph no longer knows the session: there is nothing to cancel.
      case SESSION_END.gone:
        failure = end.failure;
        continue;
      default:
        end satisfies never;
        return panic("Unhandled upload session end");
    }
  }
  return Result.err({
    type: failure,
    refusal: upstream("Microsoft Graph dropped the upload session twice"),
  });
};

/**
 * Replaces the item's content with `bytes` if it still carries `ifMatch`,
 * and returns the tags the commit gave it. The write lands whole or not at
 * all; after a lost answer the session started again is refused as
 * `remote_changed` unless Graph refuses it sooner (see `upload`).
 */
export const uploadDriveItemContent = async ({
  graphAccess,
  driveId,
  itemId,
  bytes,
  ifMatch,
  signal,
}: UploadContentOptions): Promise<Result<UploadedDriveItem, UploadFailure>> => {
  const uploaded = await upload({
    graphAccess,
    bytes,
    signal,
    target: {
      sessionPath: driveItemPathOf({ driveId, itemId }),
      sessionHeaders: { "If-Match": ifMatch },
      conflictBehavior: "replace",
      sessionConflictStatus: 412,
      conflict: { kind: SHAREPOINT_WRITE_REFUSAL.remoteChanged },
      itemId,
    },
  });
  return uploaded.map(({ eTag, cTag }) => ({ eTag, cTag }));
};

type CreateFileOptions = {
  graphAccess: GraphAccess;
  driveId: string;
  /** A folder's item id, or `SHAREPOINT_ROOT_ITEM_ID`. */
  parentItemId: string;
  /** A name `checkSharepointFileName` accepts. */
  fileName: string;
  /** The whole file; at least one byte. */
  bytes: Uint8Array;
  /**
   * Stops the write: nothing is sent once it aborts, and a commit it cut off
   * stays unconfirmed. Null for a write that runs to its own time limit.
   */
  signal: AbortSignal | null;
};

/**
 * Creates `fileName` in the folder with `bytes`, unless the folder holds an
 * item of that name. The file is created whole or not at all; after a lost
 * answer the session started again is refused as `name_taken` unless Graph
 * refuses it sooner (see `upload`). An `unconfirmed` failure may hide this
 * write's file: only the file now in the folder can tell.
 */
export const createDriveItemWithContent = async ({
  graphAccess,
  driveId,
  parentItemId,
  fileName,
  bytes,
  signal,
}: CreateFileOptions): Promise<
  Result<CreatedDriveItem, UploadFailure<SharepointCreateRefusal>>
> =>
  (
    await upload({
      graphAccess,
      bytes,
      signal,
      target: {
        sessionPath: driveChildPathOf({ driveId, parentItemId, fileName }),
        sessionHeaders: {},
        conflictBehavior: "fail",
        sessionConflictStatus: 409,
        conflict: { kind: SHAREPOINT_WRITE_REFUSAL.nameTaken },
        itemId: null,
      },
    })
  ).andThen(({ webUrl, ...item }) =>
    webUrl === null
      ? // The file landed; the caller finds it by its name.
        Result.err({
          type: UPLOAD_FAILURE.unconfirmed,
          refusal: upstream(
            "Microsoft Graph created the file without its address",
          ),
        })
      : Result.ok({ ...item, webUrl }),
  );

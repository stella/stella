import { panic, Result } from "better-result";

import type {
  DesktopEditSessionRealtimeEvent,
  OrganizationRealtimeEvent,
  UserRealtimeEvent,
  WorkspaceRealtimeEvent,
} from "@stll/api-contract";
import { SSE_HEARTBEAT_FRAME } from "@stll/api-contract/sse-heartbeat";
import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { sleep } from "@stll/concurrency/sleep";

import {
  CACHE_CONTROL_HEADER,
  SSE_CACHE_CONTROL,
  SSE_MEDIA_TYPE,
} from "@/api/http/cache";
import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { connectionErrorFields, errorTag } from "@/api/lib/errors/utils";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createRedisClient } from "@/api/lib/redis-client";
import {
  brandPersistedChatThreadId,
  brandPersistedChatTurnId,
  brandPersistedDesktopEditSessionId,
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import {
  defaultSseBroadcastPublisher,
  INSTANCE_ID,
  parseRedisPayload,
  REDIS_CHANNEL,
  type SseBroadcastPublisher,
} from "@/api/lib/sse-broadcast";
import { requireSessionCredentialIssuer } from "@/api/lib/synthetic-principal/credential-policy";

/** Keep-alive interval in milliseconds (20 seconds). */
const KEEP_ALIVE_INTERVAL_MS = 20_000;

type SSEConnection = {
  controller: ReadableStreamDefaultController;
  organizationId: SafeId<"organization">;
  sessionId: string;
  userId: SafeId<"user">;
};

type WorkspaceConnectionAuthorizationLookup = {
  sessionIds: readonly string[];
  workspaceId: SafeId<"workspace">;
};

type WorkspaceConnectionAuthorizer = (
  lookup: WorkspaceConnectionAuthorizationLookup,
) => Promise<ReadonlySet<string>>;

/**
 * Whether one user still holds an active membership in the organization their
 * user-channel connections were opened for, and which of their browser
 * sessions among `sessionIds` are still live. The user channel is its own
 * routing table, so this is the only membership question it has to ask — no
 * workspace bucket is scanned to find a user's streams.
 */
type UserConnectionAuthorizer = (lookup: {
  organizationId: SafeId<"organization">;
  sessionIds: readonly string[];
  userId: SafeId<"user">;
}) => Promise<UserConnectionAudience>;

export type UserConnectionAudience = {
  readonly member: boolean;
  /** Only ever non-empty for a member. */
  readonly liveSessionIds: ReadonlySet<string>;
};

/** Workspace ID → connected SSE streams on THIS instance. */
const connections = new Map<SafeId<"workspace">, Set<SSEConnection>>();
const workspaceDeliveryTails = new Map<SafeId<"workspace">, Promise<void>>();
let authorizeWorkspaceConnections: WorkspaceConnectionAuthorizer | null = null;

/**
 * One user-channel stream. It carries the organization it was opened for so a
 * notification raised in one firm never invalidates a tab the same person has
 * open on another firm, and so revocation can close exactly the streams whose
 * membership went away.
 */
type UserSSEConnection = {
  controller: ReadableStreamDefaultController;
  organizationId: SafeId<"organization">;
  holder: UserStreamHolder;
};

/**
 * Who holds a user-channel stream. `id` keys the per-holder stream cap: the
 * browser session, or for an app's access token the `oauth-client:` id its
 * requests carry, so one app's streams for a person share one cap whichever
 * device or refreshed token opened them. `kind` is the stream's binding kind
 * and decides what each delivery re-checks: a browser session must still be
 * live; a credential has no session row, so delivery re-checks the
 * organization membership and the bound-stream sweep revalidates the token
 * itself.
 */
type UserStreamHolder = {
  readonly id: string;
  readonly kind: SseStreamBinding["kind"];
};

const holdsUserStream = (
  audience: UserConnectionAudience,
  holder: UserStreamHolder,
): boolean => {
  switch (holder.kind) {
    case "session":
      return audience.liveSessionIds.has(holder.id);
    case "credential":
      return audience.member;
    default:
      holder.kind satisfies never;
      return panic(`Unhandled user stream holder: ${String(holder.kind)}`);
  }
};

/** User ID → that user's connected streams on THIS instance. */
const userConnections = new Map<SafeId<"user">, Set<UserSSEConnection>>();
const userDeliveryTails = new Map<SafeId<"user">, Promise<void>>();
let authorizeUserConnection: UserConnectionAuthorizer | null = null;

type OrgIndexedConnection =
  | {
      kind: "workspace";
      workspaceId: SafeId<"workspace">;
      connection: SSEConnection;
    }
  | {
      kind: "user";
      userId: SafeId<"user">;
      connection: UserSSEConnection;
    };

/** Organization ID → all workspace and user SSE connections on THIS instance. */
const organizationConnections = new Map<
  SafeId<"organization">,
  Set<OrgIndexedConnection>
>();
const orgEntryByConnection = new WeakMap<
  StreamConnection,
  OrgIndexedConnection
>();

const addToOrganizationIndex = (entry: OrgIndexedConnection): void => {
  const { organizationId } = entry.connection;
  let orgSet = organizationConnections.get(organizationId);
  if (!orgSet) {
    orgSet = new Set();
    organizationConnections.set(organizationId, orgSet);
  }
  orgSet.add(entry);
  orgEntryByConnection.set(entry.connection, entry);
};

const removeFromOrganizationIndex = (connection: StreamConnection): void => {
  const entry = orgEntryByConnection.get(connection);
  if (!entry) {
    return;
  }
  orgEntryByConnection.delete(connection);
  const { organizationId } = entry.connection;
  const orgSet = organizationConnections.get(organizationId);
  if (!orgSet) {
    return;
  }
  orgSet.delete(entry);
  if (
    orgSet.size === 0 &&
    organizationConnections.get(organizationId) === orgSet
  ) {
    organizationConnections.delete(organizationId);
  }
};

const encoder = new TextEncoder();

const formatSSE = (
  event: OrganizationRealtimeEvent | UserRealtimeEvent | WorkspaceRealtimeEvent,
): Uint8Array => {
  const payload = JSON.stringify(event);
  return encoder.encode(`data: ${payload}\n\n`);
};

/**
 * One keep-alive frame, written by the two things that keep a stream alive:
 * the registry sweep below, whose purpose is the sweep itself — a connection
 * whose enqueue fails is dropped from the routing table — and the response
 * heartbeat further down, which owns wire liveness for every event stream.
 */
const HEARTBEAT_CHUNK = encoder.encode(SSE_HEARTBEAT_FRAME);

// ── Response heartbeat ──────────────────────────────────
//
// Every `text/event-stream` response this service serves, and the timer that
// keeps one writing while its producer is silent.
//
// An event stream that goes quiet is indistinguishable from a dead connection
// to everything between this process and the browser. The CDN and the load
// balancer in front of it both give up after 60 s without a byte, and a chat
// turn whose model thinks through a tool result produces no events for longer
// than that: the edge drops the connection mid-turn, the provider request is
// aborted, and the answer is lost. The frames written here are comments the
// event-stream grammar tells every reader to ignore, so they reset those idle
// timers without adding an event.
//
// `sseResponse` builds a stream this service authors; `withSseHeartbeat` wraps
// one a library produced. Both are the same writer, so an event stream cannot
// be served without it.

/**
 * Streams forbid transformation; `x-accel-buffering` also prevents buffering.
 */
const SSE_HEADERS = {
  [CACHE_CONTROL_HEADER]: SSE_CACHE_CONTROL,
  connection: "keep-alive",
  "content-type": SSE_MEDIA_TYPE,
  "x-accel-buffering": "no",
} as const;

/**
 * Whether a response another layer produced is an event stream, read off the
 * media type alone: the parameters after it (`; charset=utf-8`) are not part
 * of the answer.
 */
export const isEventStreamResponse = (response: Response): boolean =>
  response.headers
    .get("content-type")
    ?.split(";")
    .at(0)
    ?.trim()
    .toLowerCase() === SSE_MEDIA_TYPE;

// ── Stream bindings ─────────────────────────────────────
//
// An event stream outlives the request that authorized it, so its credential
// can end while it still delivers: a session signed out elsewhere, revoked
// from the account page, or expired. Every event stream is served bound to
// the credential that opened it, and a sweep ends each one whose credential
// no longer holds, exactly as if its client had disconnected. The sweep reads
// the credential's live state, never a cached copy, so a stream never
// outlives its credential by more than one interval
// (`LIMITS.sseCredentialRecheckMs`), on any path a credential can end.

const SESSION_LIVENESS_READ_FAILURE_SINK = failureSink({
  event: "sse.session_liveness_read_failed",
  expected: [],
});
const CREDENTIAL_REVALIDATION_FAILURE_SINK = failureSink({
  event: "sse.credential_revalidation_failed",
  expected: [],
});
const GRANT_REVALIDATION_FAILURE_SINK = failureSink({
  event: "sse.grant_revalidation_failed",
  expected: [],
});
const BOUND_STREAM_CANCEL_FAILURE_SINK = failureSink({
  event: "sse.bound_stream_cancel_failed",
  expected: [],
});

/** What authorized an event stream. */
export type SseStreamBinding =
  /** A session: the stream ends once the session is gone or expired. */
  | { kind: "session"; sessionId: string; userId: SafeId<"user"> }
  /**
   * Any other credential. `revalidate` repeats the credential's own check and
   * resolves `false` once it no longer holds; a rejection means the check
   * could not run, and the stream waits for the next sweep.
   */
  | { kind: "credential"; revalidate: () => Promise<boolean> };

type SseSessionBinding = Extract<SseStreamBinding, { kind: "session" }>;

/**
 * The binding for a member handler's stream: the browser session that asked,
 * or the credential an app's access token carries in its place. Stream
 * handlers are MCP-internal, so a caller without either (MCP) never reaches
 * one; arriving here without one is a wiring error.
 */
export const memberSessionStreamBinding = ({
  session,
  user,
}: {
  session: { readonly id: string | null; readonly stream?: SseStreamBinding };
  user: { readonly id: SafeId<"user"> };
}): SseStreamBinding => {
  if (session.stream !== undefined) {
    return session.stream;
  }
  return session.id === null
    ? panic("An event stream opened for a caller without a browser session")
    : { kind: "session", sessionId: session.id, userId: user.id };
};

/** The ids among `sessions` whose session exists, belongs to that user and
 *  has not expired. */
export type SseSessionLivenessReader = (
  sessions: readonly Omit<SseSessionBinding, "kind">[],
) => Promise<ReadonlySet<string>>;

/**
 * A right narrower than the credential that a stream also needs to keep, such
 * as reading one chat thread shared with its holder. `holds` repeats that
 * access check against live state and answers `false` once the right is
 * gone; an error means the check could not run, and the stream waits for the
 * next sweep. The sweep asks it beside the credential's own check, so losing
 * the right ends the stream within one interval, as signing out does.
 */
export type SseStreamGrant = {
  holds: () => Promise<Result<boolean, unknown>>;
};

type BoundStream = {
  binding: SseStreamBinding;
  grant: SseStreamGrant | null;
  end: () => void;
};

/** Every event stream open on THIS instance, with what authorized it. */
const boundStreams = new Set<BoundStream>();

/**
 * End every bound stream whose credential no longer holds. All sessions are
 * read in one call, whatever the number of streams; a read or a
 * revalidation that fails ends nothing, and the next sweep asks again.
 */
export const sweepBoundStreams = async (
  readLiveSessions: SseSessionLivenessReader,
): Promise<void> => {
  const streams = [...boundStreams];
  const sessions = new Map<string, Omit<SseSessionBinding, "kind">>();
  for (const { binding } of streams) {
    if (binding.kind === "session") {
      sessions.set(binding.sessionId, {
        sessionId: binding.sessionId,
        userId: binding.userId,
      });
    }
  }
  const live =
    sessions.size === 0
      ? Result.ok(new Set<string>())
      : await Result.tryPromise(
          async () => await readLiveSessions([...sessions.values()]),
        );
  if (Result.isError(live)) {
    observeFailure(live.error, { sink: SESSION_LIVENESS_READ_FAILURE_SINK });
  }
  await Promise.all(
    streams.map(async ({ binding, grant, end }) => {
      if (binding.kind === "session") {
        if (Result.isOk(live) && !live.value.has(binding.sessionId)) {
          end();
          return;
        }
      } else {
        const held = await Result.tryPromise(binding.revalidate);
        if (Result.isError(held)) {
          observeFailure(held.error, {
            sink: CREDENTIAL_REVALIDATION_FAILURE_SINK,
          });
        } else if (!held.value) {
          end();
          return;
        }
      }
      if (grant === null) {
        return;
      }
      const granted = Result.flatten(await Result.tryPromise(grant.holds));
      if (Result.isError(granted)) {
        observeFailure(granted.error, {
          sink: GRANT_REVALIDATION_FAILURE_SINK,
        });
        return;
      }
      if (!granted.value) {
        end();
      }
    }),
  );
};

/** The reason a bound stream's producer is cancelled with. */
const CREDENTIAL_ENDED = "The credential that opened this stream has ended.";

type HeartbeatState = "closed" | "open";

/**
 * The reader's owner is the stream returned below: it holds the lock for the
 * whole response and gives it up by reading to EOF or by cancelling, both of
 * which end the source.
 */
const takeStreamReaderOwnership = <T>(body: ReadableStream<T>) =>
  body.getReader();

const withHeartbeatFrames = (
  source: ReadableStream<Uint8Array>,
  binding: SseStreamBinding,
  grant: SseStreamGrant | null,
): ReadableStream<Uint8Array> => {
  const reader = takeStreamReaderOwnership(source);
  let state: HeartbeatState = "open";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let bound: BoundStream | undefined;

  const disarm = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const closeHeartbeat = (): void => {
    state = "closed";
    disarm();
    if (bound !== undefined) {
      boundStreams.delete(bound);
    }
  };
  // Armed from the last byte written, not on a fixed schedule: a stream that is
  // producing already keeps the connection busy and must not be padded.
  const arm = (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): void => {
    disarm();
    timer = setTimeout(() => {
      timer = undefined;
      if (state === "closed") {
        return;
      }
      controller.enqueue(HEARTBEAT_CHUNK);
      arm(controller);
    }, LIMITS.sseHeartbeatMs);
  };

  return new ReadableStream<Uint8Array>({
    start: (controller) => {
      arm(controller);
      // Ending for the credential is the client leaving: the producer is
      // cancelled as on a disconnect (the chat viewer detaches, the turn runs
      // on), and the reader sees the stream end.
      bound = {
        binding,
        grant,
        end: () => {
          if (state === "closed") {
            return;
          }
          closeHeartbeat();
          closeControllerQuietly(controller);
          detached(
            async () =>
              reader.cancel(CREDENTIAL_ENDED).catch((error: unknown) => {
                observeFailure(error, {
                  sink: BOUND_STREAM_CANCEL_FAILURE_SINK,
                });
              }),
            "sse.cancel-bound-stream",
          );
        },
      };
      boundStreams.add(bound);
    },
    pull: async (controller) => {
      const result = await Result.tryPromise({
        try: async () => await reader.read(),
        catch: (cause) => cause,
      });
      if (Result.isError(result)) {
        closeHeartbeat();
        controller.error(result.error);
        return;
      }
      // The consumer can cancel while that read is outstanding, and a
      // cancelled stream rejects both `close` and `enqueue`.
      if (state === "closed") {
        return;
      }
      if (result.value.done) {
        closeHeartbeat();
        controller.close();
        return;
      }
      controller.enqueue(result.value.value);
      arm(controller);
    },
    cancel: async (reason) => {
      closeHeartbeat();
      // The producer learns the consumer left through its own `cancel`: for the
      // chat stream that is what aborts the provider request.
      await reader.cancel(reason);
    },
  });
};

/**
 * Serve a stream this service authors as Server-Sent Events. Owns the response
 * headers as well as the heartbeat, so an event stream cannot be served with a
 * cacheable or buffered one.
 */
export const sseResponse = (
  body: ReadableStream<Uint8Array>,
  binding: SseStreamBinding,
): Response =>
  new Response(withHeartbeatFrames(body, binding, null), {
    headers: SSE_HEADERS,
  });

/**
 * Add the heartbeat to an event-stream `Response` built elsewhere: the chat
 * stream, which a library encodes and whose cancel path aborts the provider,
 * and the MCP transport, which owns its own body. Status, status text, and
 * headers carry over untouched. A `grant` the stream also needs is
 * revalidated with its credential (`SseStreamGrant`).
 */
export const withSseHeartbeat = (
  response: Response,
  binding: SseStreamBinding,
  grant: SseStreamGrant | null = null,
): Response => {
  const body =
    response.body ?? panic("Event-stream response was built without a body");
  return new Response(withHeartbeatFrames(body, binding, grant), {
    headers: [...response.headers],
    status: response.status,
    statusText: response.statusText,
  });
};

// ── Connection registry ─────────────────────────────────

/**
 * Close one stream controller best-effort. `close()` throws for a controller
 * that is already closed or errored, and every caller here is tearing that
 * connection down anyway, so the failure carries no information.
 */
const closeControllerQuietly = (
  controller: ReadableStreamDefaultController,
): void =>
  Result.try(() => {
    controller.close();
  }).unwrapOr(undefined);

type StreamConnection = { controller: ReadableStreamDefaultController };

type EnqueueOrDropOptions<TConnection extends StreamConnection> = {
  chunk: Uint8Array;
  connection: TConnection;
  set: Set<TConnection>;
};

/**
 * Push a chunk to one stream, dropping the connection when its controller is
 * gone. `enqueue` fails for a closed or errored stream; that failure is this
 * module's self-heal signal for a connection nothing reads any more.
 */
const enqueueOrDrop = <TConnection extends StreamConnection>({
  chunk,
  connection,
  set,
}: EnqueueOrDropOptions<TConnection>): void => {
  const enqueued = Result.try(() => {
    connection.controller.enqueue(chunk);
  });
  if (Result.isError(enqueued)) {
    set.delete(connection);
    removeFromOrganizationIndex(connection);
  }
};

type AddStreamWithinLimitOptions<TConnection extends StreamConnection> = {
  close: (connection: TConnection) => void;
  connection: TConnection;
  limit: number;
  /** Whether a registered stream belongs to the same holder as `connection`. */
  sameHolder: (registered: TConnection) => boolean;
  set: Set<TConnection>;
};

/**
 * Register a stream, keeping at most `limit` streams per holder in `set`: the
 * holder's oldest streams beyond it are removed and closed. The newest stream
 * is the one a reconnecting client reads, so closing older ones never ends the
 * stream the client is waiting on.
 */
export const addStreamWithinLimit = <TConnection extends StreamConnection>({
  close,
  connection,
  limit,
  sameHolder,
  set,
}: AddStreamWithinLimitOptions<TConnection>): void => {
  set.add(connection);
  const held = [...set].filter(sameHolder);
  for (const stale of held.slice(0, Math.max(0, held.length - limit))) {
    set.delete(stale);
    close(stale);
  }
};

/**
 * Register a new SSE connection for a workspace.
 * Returns a ReadableStream that stays open until the client disconnects.
 */
type SubscribeOptions = {
  organizationId: SafeId<"organization">;
  sessionId: string;
  signal: AbortSignal;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

export const subscribe = ({
  organizationId,
  sessionId,
  signal,
  userId,
  workspaceId,
}: SubscribeOptions): ReadableStream<Uint8Array> => {
  requireSessionCredentialIssuer("realtime", { userId, organizationId });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // The request signal can already be aborted here: the async auth
      // macro that runs before subscribe() awaits, and the client can
      // disconnect in that window. An already-aborted signal never fires
      // a fresh "abort" event, so registering the connection would leak
      // it for the process lifetime (nothing reads the orphaned stream,
      // so enqueue never throws and the self-heal delete paths never
      // run). Treat it as an immediately-closed connection: close the
      // controller and never register.
      if (signal.aborted) {
        closeControllerQuietly(controller);
        return;
      }

      const conn: SSEConnection = {
        controller,
        organizationId,
        sessionId,
        userId,
      };

      let set = connections.get(workspaceId);
      if (!set) {
        set = new Set();
        connections.set(workspaceId, set);
      }
      addStreamWithinLimit({
        close: (stale) => {
          removeFromOrganizationIndex(stale);
          closeControllerQuietly(stale.controller);
        },
        connection: conn,
        limit: LIMITS.sseStreamsPerSession,
        sameHolder: (registered) => registered.sessionId === sessionId,
        set,
      });
      addToOrganizationIndex({
        kind: "workspace",
        workspaceId,
        connection: conn,
      });

      const cleanup = () => {
        set.delete(conn);
        removeFromOrganizationIndex(conn);
        if (set.size === 0 && connections.get(workspaceId) === set) {
          connections.delete(workspaceId);
        }
        closeControllerQuietly(controller);
      };

      signal.addEventListener("abort", cleanup, { once: true });
    },
  });

  return stream;
};

type SubscribeUserOptions = {
  organizationId: SafeId<"organization">;
  holder: UserStreamHolder;
  signal: AbortSignal;
  userId: SafeId<"user">;
};

/**
 * Register a user-scoped SSE connection. Mirrors `subscribe`, including its
 * already-aborted guard, but registers into the user routing table so a
 * per-user event never has to scan workspace buckets to find its recipient.
 */
export const subscribeUser = ({
  organizationId,
  holder,
  signal,
  userId,
}: SubscribeUserOptions): ReadableStream<Uint8Array> => {
  requireSessionCredentialIssuer("realtime", { userId, organizationId });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Same hazard as `subscribe`: the async auth macro awaits before this
      // runs, so the client may already be gone and an aborted signal never
      // fires a fresh "abort" event.
      if (signal.aborted) {
        closeControllerQuietly(controller);
        return;
      }

      const conn: UserSSEConnection = {
        controller,
        organizationId,
        holder,
      };

      let set = userConnections.get(userId);
      if (!set) {
        set = new Set();
        userConnections.set(userId, set);
      }
      addStreamWithinLimit({
        close: (stale) => {
          removeFromOrganizationIndex(stale);
          closeControllerQuietly(stale.controller);
        },
        connection: conn,
        limit: LIMITS.sseStreamsPerSession,
        sameHolder: (registered) =>
          registered.holder.kind === holder.kind &&
          registered.holder.id === holder.id,
        set,
      });
      addToOrganizationIndex({
        kind: "user",
        userId,
        connection: conn,
      });

      const cleanup = () => {
        set.delete(conn);
        removeFromOrganizationIndex(conn);
        if (set.size === 0 && userConnections.get(userId) === set) {
          userConnections.delete(userId);
        }
        closeControllerQuietly(controller);
      };

      signal.addEventListener("abort", cleanup, { once: true });
    },
  });

  return stream;
};

const closeLocalUserConnections = (
  userId: SafeId<"user">,
  organizationId: SafeId<"organization">,
): void => {
  const set = userConnections.get(userId);
  if (!set) {
    return;
  }

  for (const conn of set) {
    if (conn.organizationId !== organizationId) {
      continue;
    }
    set.delete(conn);
    removeFromOrganizationIndex(conn);
    closeControllerQuietly(conn.controller);
  }

  if (set.size === 0 && userConnections.get(userId) === set) {
    userConnections.delete(userId);
  }
};

const closeLocalWorkspaceUserConnections = (
  workspaceId: SafeId<"workspace">,
  userId: SafeId<"user">,
): void => {
  const set = connections.get(workspaceId);
  if (!set) {
    return;
  }

  for (const conn of set) {
    if (conn.userId !== userId) {
      continue;
    }
    set.delete(conn);
    removeFromOrganizationIndex(conn);
    closeControllerQuietly(conn.controller);
  }

  if (set.size === 0 && connections.get(workspaceId) === set) {
    connections.delete(workspaceId);
  }
};

// ── Local delivery ──────────────────────────────────────

const closeConnection = (
  set: Set<SSEConnection>,
  conn: SSEConnection,
): void => {
  set.delete(conn);
  removeFromOrganizationIndex(conn);
  closeControllerQuietly(conn.controller);
};

/** Reauthorize current access before pushing an event to local connections. */
const broadcastLocal = async (
  workspaceId: SafeId<"workspace">,
  event: WorkspaceRealtimeEvent,
): Promise<void> => {
  const set = connections.get(workspaceId);
  if (!set) {
    return;
  }

  const targets = [...set];
  const authorizer = authorizeWorkspaceConnections;
  if (!authorizer) {
    for (const conn of targets) {
      closeConnection(set, conn);
    }
    if (set.size === 0 && connections.get(workspaceId) === set) {
      connections.delete(workspaceId);
    }
    logger.error("sse.workspace_authorizer_missing");
    return;
  }

  const sessionIds = [
    ...new Set(targets.map((connection) => connection.sessionId)),
  ];
  // The raw failure is what the log names, so it is carried through
  // unwrapped; wrapping it would rename `error.type` in the sink.
  const reauthorized = await Result.tryPromise({
    try: async () => await authorizer({ sessionIds, workspaceId }),
    catch: (cause) => cause,
  });
  if (Result.isError(reauthorized)) {
    for (const conn of targets) {
      closeConnection(set, conn);
    }
    if (set.size === 0 && connections.get(workspaceId) === set) {
      connections.delete(workspaceId);
    }
    logger.error("sse.workspace_reauthorization_failed", {
      "error.type": errorTag(reauthorized.error),
    });
    return;
  }
  const authorizedSessionIds = reauthorized.value;

  const chunk = formatSSE(event);

  for (const conn of targets) {
    if (!set.has(conn)) {
      continue;
    }
    if (!authorizedSessionIds.has(conn.sessionId)) {
      closeConnection(set, conn);
      continue;
    }
    enqueueOrDrop({ chunk, connection: conn, set });
  }

  if (set.size === 0 && connections.get(workspaceId) === set) {
    connections.delete(workspaceId);
  }
};

/**
 * Reauthorize the recipient's membership before pushing to their streams, the
 * same way `broadcastLocal` does for a workspace: a user removed from the
 * organization between connecting and this event must have the stream closed
 * rather than keep receiving change pings for a tenant they left.
 */
const broadcastLocalToUser = async (
  userId: SafeId<"user">,
  organizationId: SafeId<"organization">,
  event: UserRealtimeEvent,
): Promise<void> => {
  const set = userConnections.get(userId);
  if (!set) {
    return;
  }

  const targets = [...set].filter(
    (conn) => conn.organizationId === organizationId,
  );
  if (targets.length === 0) {
    return;
  }

  const closeTargets = () => {
    for (const conn of targets) {
      set.delete(conn);
      removeFromOrganizationIndex(conn);
      closeControllerQuietly(conn.controller);
    }
    if (set.size === 0 && userConnections.get(userId) === set) {
      userConnections.delete(userId);
    }
  };

  const authorizer = authorizeUserConnection;
  if (!authorizer) {
    closeTargets();
    logger.error("sse.user_authorizer_missing");
    return;
  }

  const reauthorized = await Result.tryPromise({
    try: async () =>
      await authorizer({
        organizationId,
        sessionIds: targets.flatMap(({ holder }) =>
          holder.kind === "session" ? [holder.id] : [],
        ),
        userId,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(reauthorized)) {
    closeTargets();
    logger.error("sse.user_reauthorization_failed", {
      "error.type": errorTag(reauthorized.error),
    });
    return;
  }

  const chunk = formatSSE(event);
  for (const conn of targets) {
    if (!set.has(conn)) {
      continue;
    }
    if (!holdsUserStream(reauthorized.value, conn.holder)) {
      set.delete(conn);
      removeFromOrganizationIndex(conn);
      closeControllerQuietly(conn.controller);
      continue;
    }
    enqueueOrDrop({ chunk, connection: conn, set });
  }

  if (set.size === 0 && userConnections.get(userId) === set) {
    userConnections.delete(userId);
  }
};

type WorkspaceDeliveryOperation = () => Promise<void> | void;

/** Preserve Redis and inline event order without blocking unrelated workspaces. */
const queueWorkspaceDelivery = (
  workspaceId: SafeId<"workspace">,
  operation: WorkspaceDeliveryOperation,
): void => {
  const previous = workspaceDeliveryTails.get(workspaceId) ?? Promise.resolve();
  const current = previous.then(async () => {
    const delivered = await Result.tryPromise({
      try: async () => await operation(),
      catch: (cause) => cause,
    });
    if (Result.isError(delivered)) {
      logger.error("sse.workspace_delivery_failed", {
        "error.type": errorTag(delivered.error),
      });
    }
    return undefined;
  });
  workspaceDeliveryTails.set(workspaceId, current);
  detached(
    async () =>
      current
        .then(() => {
          if (workspaceDeliveryTails.get(workspaceId) === current) {
            workspaceDeliveryTails.delete(workspaceId);
          }
          return undefined;
        })
        .catch((error: unknown) => {
          logger.error("sse.workspace_queue_cleanup_failed", {
            "error.type": errorTag(error),
          });
        }),
    "sse.release-workspace-delivery-tail",
  );
};

/** Serialize one user's deliveries without blocking unrelated users. */
const queueUserDelivery = (
  userId: SafeId<"user">,
  operation: WorkspaceDeliveryOperation,
): void => {
  const previous = userDeliveryTails.get(userId) ?? Promise.resolve();
  const current = previous.then(async () => {
    const delivered = await Result.tryPromise({
      try: async () => await operation(),
      catch: (cause) => cause,
    });
    if (Result.isError(delivered)) {
      logger.error("sse.user_delivery_failed", {
        "error.type": errorTag(delivered.error),
      });
    }
    return undefined;
  });
  userDeliveryTails.set(userId, current);
  detached(
    async () =>
      current
        .then(() => {
          if (userDeliveryTails.get(userId) === current) {
            userDeliveryTails.delete(userId);
          }
          return undefined;
        })
        .catch((error: unknown) => {
          logger.error("sse.user_queue_cleanup_failed", {
            "error.type": errorTag(error),
          });
        }),
    "sse.release-user-delivery-tail",
  );
};

/**
 * Push an SSE event to local connections for an entire organization: every
 * matter stream, which refreshes that matter's views, and every user stream,
 * which each signed-in tab holds wherever it is, so organization-wide lists
 * (contacts, for one) refresh on pages that have no matter open. The event is
 * content-free — a resource type, never an id — like the rest of this fan-out.
 */
const broadcastLocalToOrganization = (
  organizationId: SafeId<"organization">,
  event: OrganizationRealtimeEvent,
): void => {
  const orgSet = organizationConnections.get(organizationId);
  if (!orgSet) {
    return;
  }

  const chunk = formatSSE(event);

  for (const entry of orgSet) {
    if (entry.kind === "workspace") {
      const set = connections.get(entry.workspaceId);
      if (!set) {
        removeFromOrganizationIndex(entry.connection);
        continue;
      }
      enqueueOrDrop({ chunk, connection: entry.connection, set });
      if (set.size === 0 && connections.get(entry.workspaceId) === set) {
        connections.delete(entry.workspaceId);
      }
    } else {
      const set = userConnections.get(entry.userId);
      if (!set) {
        removeFromOrganizationIndex(entry.connection);
        continue;
      }
      enqueueOrDrop({ chunk, connection: entry.connection, set });
      if (set.size === 0 && userConnections.get(entry.userId) === set) {
        userConnections.delete(entry.userId);
      }
    }
  }
};

// ── Cross-instance broadcast via Redis pub/sub ──────────
//
// The subscriber receives messages from all instances and delivers to
// local SSE connections. Publishing lives in sse-broadcast.ts so the
// scheduler can publish without importing this connection registry.

/**
 * Whether a looped-back workspace/organization payload is one THIS instance
 * already delivered inline during a subscriber attach/reattach window (when
 * `subscriptionLive` was false at broadcast time but Redis had already accepted
 * our SUBSCRIBE, so the event both delivered inline and comes back on the
 * loopback). Dropping only that duplicate copy keeps own events exactly-once
 * without affecting other instances' events, which never carry our origin id
 * and must still deliver via loopback. Absent fields (older-format publisher on
 * a rolling deploy) never match, so such messages always deliver.
 */
const isOwnInlineDelivery = (payload: {
  originInstanceId?: string | undefined;
  deliveredInline?: boolean | undefined;
}): boolean =>
  payload.deliveredInline === true && payload.originInstanceId === INSTANCE_ID;

/**
 * Route one already-received Redis payload. Parsing and ID branding both
 * reject a malformed message by failing, so this runs under the
 * `Result.try` in `handleMessage` rather than validating defensively here.
 */
const dispatchRedisMessage = (message: string): void => {
  const parsed = parseRedisPayload(message);
  if (!parsed) {
    return;
  }
  if (parsed.scope === "mcp-tool-projection") {
    if (parsed.originInstanceId !== INSTANCE_ID) {
      mcpToolProjectionDeliveryHandler?.({
        organizationId: brandPersistedOrganizationId(parsed.id),
        userId:
          parsed.userId === undefined
            ? undefined
            : brandPersistedUserId(parsed.userId),
      });
    }
    return;
  }
  if (parsed.scope === "chat-turn-handover") {
    // This replica's own release already rang its adopter in process.
    if (parsed.originInstanceId !== INSTANCE_ID) {
      chatTurnHandoverDeliveryHandler?.({
        organizationId: brandPersistedOrganizationId(parsed.organizationId),
        threadId: brandPersistedChatThreadId(parsed.threadId),
        turnId: brandPersistedChatTurnId(parsed.id),
        userId: brandPersistedUserId(parsed.userId),
      });
    }
    return;
  }
  if (parsed.scope === "user-access-revoked") {
    const userId = brandPersistedUserId(parsed.id);
    const organizationId = brandPersistedOrganizationId(parsed.organizationId);
    queueUserDelivery(userId, () => {
      closeLocalUserConnections(userId, organizationId);
    });
    return;
  }
  if (parsed.scope === "user") {
    if (isOwnInlineDelivery(parsed)) {
      return;
    }
    const userId = brandPersistedUserId(parsed.id);
    const organizationId = brandPersistedOrganizationId(parsed.organizationId);
    queueUserDelivery(userId, async () =>
      broadcastLocalToUser(userId, organizationId, parsed.event),
    );
    return;
  }
  if (parsed.scope === "workspace-access-revoked") {
    const workspaceId = brandPersistedWorkspaceId(parsed.id);
    queueWorkspaceDelivery(workspaceId, () => {
      closeLocalWorkspaceUserConnections(
        workspaceId,
        brandPersistedUserId(parsed.userId),
      );
    });
    return;
  }
  if (parsed.scope === "workspace") {
    if (isOwnInlineDelivery(parsed)) {
      return;
    }
    const workspaceId = brandPersistedWorkspaceId(parsed.id);
    queueWorkspaceDelivery(workspaceId, async () =>
      broadcastLocal(workspaceId, parsed.event),
    );
  } else if (parsed.scope === "organization") {
    if (isOwnInlineDelivery(parsed)) {
      return;
    }
    broadcastLocalToOrganization(
      brandPersistedOrganizationId(parsed.id),
      parsed.event,
    );
  } else if (parsed.originInstanceId !== INSTANCE_ID) {
    sessionDeliveryHandler?.(
      brandPersistedDesktopEditSessionId(parsed.id),
      parsed.event,
    );
  }
};

const handleMessage = (message: string): void => {
  const dispatched = Result.try({
    try: () => {
      dispatchRedisMessage(message);
    },
    catch: (cause) => cause,
  });
  if (Result.isError(dispatched)) {
    logger.warn("sse.invalid_redis_message", {
      "error.type": errorTag(dispatched.error),
      "payload.bytes": message.length,
    });
  }
};

/** Close a removed member's streams on every API replica before later events. */
export const revokeWorkspaceSseAccess = async (
  workspaceId: SafeId<"workspace">,
  userId: SafeId<"user">,
): Promise<void> => {
  closeLocalWorkspaceUserConnections(workspaceId, userId);
  await activePublisher()
    .publishWorkspaceAccessRevoked(workspaceId, userId, {
      originInstanceId: INSTANCE_ID,
    })
    .catch((error: unknown) => {
      logger.error("sse.access_revocation_publish_failed", {
        "error.type": errorTag(error),
      });
    });
};

/**
 * Close one user's streams for an organization on every API replica. Called
 * when the membership behind those streams goes away, so a revoked member's
 * open tabs stop receiving change pings before the next event rather than at
 * their next request.
 */
export const revokeUserSseAccess = async (
  userId: SafeId<"user">,
  organizationId: SafeId<"organization">,
): Promise<void> => {
  closeLocalUserConnections(userId, organizationId);
  await activePublisher()
    .publishUserAccessRevoked(userId, organizationId, {
      originInstanceId: INSTANCE_ID,
    })
    .catch((error: unknown) => {
      logger.error("sse.user_access_revocation_publish_failed", {
        "error.type": errorTag(error),
      });
    });
};

/**
 * Broadcast a user-scoped event to every API instance. Same inline/loopback
 * reasoning as `broadcast`: when this instance has no attached subscriber the
 * published event never comes back, so it is delivered locally here and the
 * origin metadata lets the receiver drop the duplicate loopback copy.
 */
export const broadcastToUser = (
  userId: SafeId<"user">,
  organizationId: SafeId<"organization">,
  event: UserRealtimeEvent,
): void => {
  afterCommit(() => {
    const deliveredLocally = !hasAttachedSubscriber();
    if (deliveredLocally) {
      queueUserDelivery(userId, async () =>
        broadcastLocalToUser(userId, organizationId, event),
      );
    }

    // loss-ok: the event only says what changed; the next read, or a page that
    // connects again, shows the stored state
    detached(
      async () =>
        activePublisher()
          .publishUserEvent(userId, organizationId, event, {
            originInstanceId: INSTANCE_ID,
            deliveredInline: deliveredLocally,
          })
          .catch((error: unknown) => {
            logger.warn("sse.redis_publish_failed", {
              "error.type": errorTag(error),
            });
            if (!deliveredLocally) {
              queueUserDelivery(userId, async () =>
                broadcastLocalToUser(userId, organizationId, event),
              );
            }
          }),
      "sse.publish-user-event",
    );
  });
};

/**
 * Broadcast an SSE event to all API instances via Redis pub/sub.
 * Every instance (including this one) receives the message on the
 * subscriber connection and delivers to its local SSE connections.
 *
 * Like every broadcast here it goes out once the caller's writes commit
 * (`afterCommit`): a reader that refetches on it must find them.
 */
export const broadcast = (
  workspaceId: SafeId<"workspace">,
  event: WorkspaceRealtimeEvent,
  {
    publishWorkspace,
  }: {
    publishWorkspace?:
      SseBroadcastPublisher["publishWorkspaceEvent"] | undefined;
  } = {},
): void => {
  afterCommit(() => {
    // When this instance has no attached subscriber it never receives its
    // own published message back through the Redis loopback, so deliver
    // locally inline. This must not depend on the publisher's health: the
    // publisher is a separate lazy connection that can be healthy while the
    // subscriber never attached, in which case a successful publish would
    // otherwise reach no local client. When a subscriber IS attached, the
    // loopback (handleMessage → broadcastLocal) delivers locally, so
    // delivering inline as well would double-deliver — hence the guard on
    // the attach state evaluated here, at broadcast time. During an attach
    // window the guard can read "not attached" while Redis has already accepted
    // our SUBSCRIBE, so the event both delivers inline AND loops back; the
    // origin metadata below lets handleMessage drop that duplicate loopback copy.
    const deliveredLocally = !hasAttachedSubscriber();
    if (deliveredLocally) {
      queueWorkspaceDelivery(workspaceId, async () =>
        broadcastLocal(workspaceId, event),
      );
    }

    const publishWorkspaceEvent =
      publishWorkspace ?? activePublisher().publishWorkspaceEvent;
    // loss-ok: the event only says what changed; the next read, or a page that
    // connects again, shows the stored state
    detached(
      async () =>
        publishWorkspaceEvent(workspaceId, event, {
          originInstanceId: INSTANCE_ID,
          deliveredInline: deliveredLocally,
        }).catch((error: unknown) => {
          logger.warn("sse.redis_publish_failed", {
            "error.type": errorTag(error),
          });
          // Fallback: deliver locally when Redis is unavailable so
          // single-instance deployments still get SSE invalidation. Skip it
          // when we already delivered inline above to avoid double delivery.
          if (!deliveredLocally) {
            queueWorkspaceDelivery(workspaceId, async () =>
              broadcastLocal(workspaceId, event),
            );
          }
        }),
      "sse.publish-workspace",
    );
  });
};

export const broadcastToOrganization = (
  organizationId: SafeId<"organization">,
  event: OrganizationRealtimeEvent,
): void => {
  afterCommit(() => {
    const deliveredLocally = !hasAttachedSubscriber();
    if (deliveredLocally) {
      broadcastLocalToOrganization(organizationId, event);
    }

    // loss-ok: the event only says what changed; the next read, or a page that
    // connects again, shows the stored state
    detached(
      async () =>
        activePublisher()
          .publishOrganizationEvent(organizationId, event, {
            originInstanceId: INSTANCE_ID,
            deliveredInline: deliveredLocally,
          })
          .catch((error: unknown) => {
            logger.warn("sse.redis_publish_failed", {
              "error.type": errorTag(error),
            });
            if (!deliveredLocally) {
              broadcastLocalToOrganization(organizationId, event);
            }
          }),
      "sse.publish-organization-event",
    );
  });
};

// ── MCP tool projections ────────────────────────────────
//
// Live MCP sessions are held by the replica that serves their stream. The
// tool-freshness module registers a handler here so a projection change
// written on another replica reprojects this replica's sessions too.

type McpToolProjectionChange = {
  organizationId: SafeId<"organization">;
  userId?: SafeId<"user"> | undefined;
};

let mcpToolProjectionDeliveryHandler:
  ((change: McpToolProjectionChange) => void) | null = null;

/** Register this replica's handler for projection changes made elsewhere. */
export const registerMcpToolProjectionDelivery = (
  handler: (change: McpToolProjectionChange) => void,
): void => {
  mcpToolProjectionDeliveryHandler = handler;
};

/**
 * Publish attempts for one projection change. Nothing else re-announces a
 * change, so a publish lost to a brief Redis outage would leave the other
 * replicas' clients on a stale list until they reconnect.
 */
const MCP_TOOL_PROJECTION_PUBLISH_ATTEMPTS = 3;
const MCP_TOOL_PROJECTION_RETRY_BASE_MS = 250;
const MCP_TOOL_PROJECTION_PUBLISH_FAILURE_SINK = failureSink({
  event: "sse.mcp_tool_projection_publish_failed",
  expected: [],
});

const publishMcpToolProjectionAttempt = async (
  change: McpToolProjectionChange,
  attempt: number,
): Promise<void> => {
  const published = await Result.tryPromise({
    try: async () => {
      await activePublisher().publishMcpToolProjectionChange(change, {
        originInstanceId: INSTANCE_ID,
      });
    },
    catch: (cause) => cause,
  });
  if (!Result.isError(published)) {
    return;
  }
  const exhausted = attempt + 1 >= MCP_TOOL_PROJECTION_PUBLISH_ATTEMPTS;
  observeFailure(published.error, {
    sink: MCP_TOOL_PROJECTION_PUBLISH_FAILURE_SINK,
    ctx: {
      phase: exhausted ? "abandoned" : "retrying",
      step: `attempt_${attempt + 1}_of_${MCP_TOOL_PROJECTION_PUBLISH_ATTEMPTS}`,
    },
  });
  if (exhausted) {
    return;
  }
  await activeRetryWait()(
    backoffDelay(attempt, { baseMs: MCP_TOOL_PROJECTION_RETRY_BASE_MS }),
  );
  await publishMcpToolProjectionAttempt(change, attempt + 1);
};

/**
 * Announce a projection change to the other replicas, retrying a failed
 * publish with backoff. Never rejects. The caller reprojects its own
 * sessions; its looped-back copy is ignored.
 */
export const announceMcpToolProjectionChange = async (
  change: McpToolProjectionChange,
): Promise<void> => {
  await publishMcpToolProjectionAttempt(change, 0);
};

// ── Chat turn handovers ─────────────────────────────────
//
// A stopping replica releases its local chat turns for another to adopt. The
// adopter registers a handler here so a release on another replica reaches
// it at once; its sweep finds a release whose announcement was lost.

type ChatTurnHandover = {
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
  userId: SafeId<"user">;
};

let chatTurnHandoverDeliveryHandler: ((turn: ChatTurnHandover) => void) | null =
  null;

/** Register this replica's adopter for turns released elsewhere. */
export const registerChatTurnHandoverDelivery = (
  handler: ((turn: ChatTurnHandover) => void) | null,
): void => {
  chatTurnHandoverDeliveryHandler = handler;
};

const CHAT_TURN_HANDOVER_PUBLISH_FAILURE_SINK = failureSink({
  event: "sse.chat_turn_handover_publish_failed",
  expected: [],
});

/**
 * Announce a released turn to the other replicas, once and without waiting:
 * the releasing replica is stopping, and an adopter's sweep finds a turn
 * whose announcement was lost.
 */
export const announceChatTurnHandover = (turn: ChatTurnHandover): void => {
  afterCommit(() => {
    // loss-ok: the adoption sweep finds a released turn nobody was told of
    detached(async () => {
      const published = await Result.tryPromise(
        async () =>
          await activePublisher().publishChatTurnHandover(turn, {
            originInstanceId: INSTANCE_ID,
          }),
      );
      if (Result.isError(published)) {
        observeFailure(published.error, {
          sink: CHAT_TURN_HANDOVER_PUBLISH_FAILURE_SINK,
        });
      }
    }, "sse.publish-chat-turn-handover");
  });
};

// ── Desktop-edit session events ─────────────────────────
//
// Session-scoped SSE rides the same Redis channel as workspace
// broadcasts. The desktop-edit-session-events module owns the
// per-instance connection registry; it registers a local-delivery
// handler here so cross-instance session messages reach its streams.

type SessionDeliveryHandler = (
  sessionId: SafeId<"desktopEditSession">,
  event: DesktopEditSessionRealtimeEvent,
) => void;

let sessionDeliveryHandler: SessionDeliveryHandler | null = null;

/**
 * Register the local-delivery handler for session-scoped events.
 * Called once at startup by the desktop-edit-session-events module.
 */
export const registerSessionDelivery = (
  handler: SessionDeliveryHandler,
): void => {
  sessionDeliveryHandler = handler;
};

/**
 * Broadcast a desktop-edit session event to all API instances via
 * Redis pub/sub. Falls back to local delivery when Redis is
 * unavailable so single-instance deployments still get events.
 */
export const broadcastSessionEvent = (
  sessionId: SafeId<"desktopEditSession">,
  event: DesktopEditSessionRealtimeEvent,
): void => {
  afterCommit(() => {
    sessionDeliveryHandler?.(sessionId, event);

    // loss-ok: the event only says what changed; the next read, or a page that
    // connects again, shows the stored state
    detached(
      async () =>
        activePublisher()
          .publishSessionEvent(sessionId, event, {
            originInstanceId: INSTANCE_ID,
          })
          .catch((error: unknown) => {
            logger.warn("sse.redis_publish_failed", {
              "error.type": errorTag(error),
            });
          }),
      "sse.publish-session-event",
    );
  });
};

// ── Keep-alive heartbeat ────────────────────────────────

const sendKeepAlive = () => {
  const chunk = HEARTBEAT_CHUNK;

  for (const [workspaceId, set] of connections) {
    for (const conn of set) {
      enqueueOrDrop({ chunk, connection: conn, set });
    }
    if (set.size === 0 && connections.get(workspaceId) === set) {
      connections.delete(workspaceId);
    }
  }

  for (const [userId, set] of userConnections) {
    for (const conn of set) {
      enqueueOrDrop({ chunk, connection: conn, set });
    }
    if (set.size === 0 && userConnections.get(userId) === set) {
      userConnections.delete(userId);
    }
  }
};

const closeLocalConnections = (): void => {
  for (const set of connections.values()) {
    for (const connection of set) {
      closeControllerQuietly(connection.controller);
    }
  }
  connections.clear();

  for (const set of userConnections.values()) {
    for (const connection of set) {
      closeControllerQuietly(connection.controller);
    }
  }
  userConnections.clear();
  organizationConnections.clear();
};

// ── Lifecycle ────────────────────────────────────────────
//
// Importing this module must have no side effects: route-level realtime
// producers pull it into many processes, so an eager Redis connection or timer
// would fire for every process that imports the route tree, including the
// route-table guards and the test runner. `startSse`/`stopSse` make
// the keep-alive timer and the cross-instance Redis subscriber an explicit
// lifecycle that only the server's boot/shutdown path drives, mirroring the
// BullMQ `init*Worker` / `.close()` pairs in server.ts.

/**
 * One running instance of the SSE lifecycle: the keep-alive timer, plus the
 * Redis subscriber once its (async) connection attempt has attached. Object
 * identity — not a boolean flag — is what `stopSse` and the in-flight
 * connect callback use to tell "this lifecycle" apart from "whatever
 * lifecycle is active now," including a stop+restart that happens between
 * the connect's await points.
 */
type SseRedisClient = Pick<
  ReturnType<typeof createRedisClient>,
  "close" | "connected" | "onReconnect" | "subscribe"
>;
type CreateSseRedisClient = () => SseRedisClient;
/**
 * Both reauthorization seams the SSE registries need, passed as one object so
 * adding a channel cannot silently leave its authorizer unset (which would
 * close every connection on that channel's first event).
 */
export type SseConnectionAuthorizers = {
  /** Live session state for the bound-stream sweep. */
  sessions: SseSessionLivenessReader;
  user: UserConnectionAuthorizer;
  workspace: WorkspaceConnectionAuthorizer;
};

/** Waits before a failed cross-replica publish is retried. */
type SseRetryWait = (delayMs: number) => Promise<void>;

type StartSseDependencies = {
  createClient?: CreateSseRedisClient | undefined;
  publisher?: SseBroadcastPublisher | undefined;
  retryWait?: SseRetryWait | undefined;
};

type SseLifecycle = {
  createClient: CreateSseRedisClient;
  /** Runs `sweepBoundStreams` every `LIMITS.sseCredentialRecheckMs`. */
  credentialSweepTimer: ReturnType<typeof setInterval>;
  keepAliveTimer: ReturnType<typeof setInterval>;
  /** Every scope's cross-instance publish goes through this one publisher. */
  publisher: SseBroadcastPublisher;
  retryWait: SseRetryWait;
  subscriber: SseRedisClient | null;
  /**
   * Whether `subscriber` currently holds a live SUBSCRIBE on its present
   * connection. Set true only after a confirmed subscribe on the active
   * client; set false the moment a reconnect is observed (the old connection's
   * subscription is gone) and while a replacement client is attaching. Distinct
   * from the socket's `connected` flag because Bun reconnects the socket
   * WITHOUT re-issuing SUBSCRIBE — so a `connected` client can be silently deaf.
   */
  subscriptionLive: boolean;
  /**
   * Pending retry timer for the next attach attempt, or null when an attempt is
   * running or a subscriber is attached. Each failed attempt schedules the next
   * via `setTimeout` and returns, so attempts never await one another (no
   * unbounded promise/stack chain over a long outage). `stopSse` clears it.
   */
  attachTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Monotonic delivery generation. Each attach captures the current value in
   * its subscribe callback; every invalidation (a candidate that failed, the
   * deaf client on reconnect, the active subscriber at shutdown) bumps it. The
   * callback delivers only while its captured generation still equals this, so
   * a stale client whose `close()` threw — leaving its pub/sub callback live —
   * can never deliver alongside its replacement, regardless of `close()`
   * behaviour. This is structural: it does not depend on cleanup succeeding.
   */
  generation: number;
};

let activeLifecycle: SseLifecycle | null = null;

/**
 * The publisher the running lifecycle was started with, or the process-wide
 * one before `startSse` (see the ordering note on `startSse`).
 */
const activePublisher = (): SseBroadcastPublisher =>
  activeLifecycle?.publisher ?? defaultSseBroadcastPublisher;

const activeRetryWait = (): SseRetryWait => activeLifecycle?.retryWait ?? sleep;

/**
 * Whether this instance currently has a live, subscribed Redis subscriber. Used
 * by `broadcast`/`broadcastToOrganization` to decide whether they must deliver
 * locally inline: without a subscribed subscriber a published event never loops
 * back to this instance, so local clients would be missed even when the
 * (independent) publisher connection is healthy.
 *
 * Requires BOTH the socket to be `connected` AND `subscriptionLive`. Bun's
 * RedisClient auto-reconnects a dropped subscriber but does NOT re-issue
 * SUBSCRIBE, so `connected` alone would report a reconnected-but-deaf client as
 * attached and silently drop this instance's events. During the disconnected
 * window (`connected` false) and the reconnect/reattach window
 * (`subscriptionLive` false) this returns false, routing broadcasts to inline
 * local delivery so nothing is missed.
 */
const hasAttachedSubscriber = (): boolean =>
  Boolean(
    activeLifecycle?.subscriber?.connected && activeLifecycle.subscriptionLive,
  );

/**
 * Backoff ramp for retrying the subscriber attach. A transient Redis blip at
 * boot must not leave this instance permanently deaf (publisher healthy,
 * subscriber never attached), and — since inline local delivery only covers
 * this instance's own events — a longer outage must self-heal on recovery
 * rather than miss every other replica's events until the process restarts.
 * So after this ramp, retries continue forever at the steady capped interval.
 */
const SUBSCRIBER_ATTACH_RETRY_DELAYS_MS = [200, 500, 1000, 2000, 5000];

/** Capped interval every retry uses once the ramp above is exhausted. */
const SUBSCRIBER_ATTACH_STEADY_DELAY_MS = 5000;

/**
 * When retrying at the steady interval, escalate to a single error log the
 * moment the ramp is exhausted, then warn only every Nth steady attempt so a
 * prolonged outage does not spam the logs (≈ once per minute at 5s).
 */
const SUBSCRIBER_ATTACH_STEADY_LOG_EVERY = 12;

/**
 * Close a subscriber client best-effort: a throwing `close()` (mirroring how
 * `stopSse` already treats it) must never abort the caller. This matters most
 * on the attach-failure and reconnect-teardown paths, where an exception here
 * would skip the retry scheduling and leave the instance permanently deaf.
 */
const closeSubscriberQuietly = (client: SseRedisClient): void => {
  const closed = Result.try({
    try: () => {
      client.close();
    },
    catch: (cause) => cause,
  });
  if (Result.isError(closed)) {
    logger.warn("sse.redis_close_failed", {
      "error.type": errorTag(closed.error),
    });
  }
};

/**
 * Run one attach attempt for `lifecycle`. On success it attaches the subscriber
 * and wires reconnect handling; on failure it logs and schedules the NEXT
 * attempt via a timer, then returns. Attempts therefore never await one another
 * — no unbounded promise/stack chain builds up over a long outage. Bails
 * whenever `lifecycle` is no longer the active one, so a stop (or stop+restart)
 * during a connect or a backoff never attaches a stale subscriber.
 */
const runAttachAttempt = async (
  lifecycle: SseLifecycle,
  attempt: number,
): Promise<void> => {
  if (activeLifecycle !== lifecycle) {
    return;
  }

  // The client is constructed inside the wrapper so a throwing constructor
  // becomes a typed failure instead of escaping as an unhandled rejection.
  // The candidate is tracked outside it because the failure path has to close
  // whatever was already built.
  let subscriber: SseRedisClient | undefined;
  // `connectionErrorFields` reports the failure's own code, errno and syscall,
  // so the cause is carried through unwrapped rather than re-tagged.
  const attempted = await Result.tryPromise({
    try: async () => {
      subscriber = lifecycle.createClient();
      const attached = subscriber;
      // Capture the generation this client is attaching under. The callback
      // stays authorized to deliver only while the lifecycle's generation still
      // matches; any later invalidation bumps it, structurally silencing a
      // stale client even if its close() failed and left this callback live.
      const attachGeneration = lifecycle.generation;
      await attached.subscribe(REDIS_CHANNEL, (message) => {
        if (
          activeLifecycle === lifecycle &&
          lifecycle.generation === attachGeneration
        ) {
          handleMessage(message);
        }
      });
      if (activeLifecycle !== lifecycle) {
        // stopSse (and possibly a subsequent startSse) ran while the connection
        // was still being established; do not attach a stale subscriber to a
        // lifecycle that is no longer the active one.
        closeSubscriberQuietly(attached);
        return;
      }
      lifecycle.subscriber = attached;
      lifecycle.subscriptionLive = true;
      // Bun auto-reconnects a dropped subscriber but does NOT re-issue
      // SUBSCRIBE, and re-subscribing on the SAME client double-registers the
      // callback (both verified against a mock RESP3 server), which would
      // double-deliver every event locally. So on any reconnect, drop this
      // now-deaf client and attach a fresh one, which subscribes exactly once
      // on the new connection. Exactly-once local delivery holds because
      // `subscriptionLive` is false for the whole deaf/reattach window, routing
      // broadcasts to inline delivery until the replacement is subscribed. The
      // initial connect fired before this handler was registered, so it runs
      // only for genuine reconnects.
      attached.onReconnect(() => {
        if (
          activeLifecycle !== lifecycle ||
          lifecycle.subscriber !== attached
        ) {
          return;
        }
        lifecycle.subscriptionLive = false;
        lifecycle.subscriber = null;
        // Invalidate the deaf client's generation BEFORE closing it, so it
        // stops delivering even if close() fails and leaves its callback live.
        // The close itself is then only best-effort resource cleanup.
        lifecycle.generation += 1;
        closeSubscriberQuietly(attached);
        logger.warn("sse.redis_subscriber_reconnected", {
          channel: REDIS_CHANNEL,
        });
        launchAttachAttempt(lifecycle, 0);
      });
      logger.info("sse.redis_connected", { channel: REDIS_CHANNEL });
    },
    catch: (cause) => cause,
  });
  if (Result.isError(attempted)) {
    // Invalidate the failed candidate's generation BEFORE closing it, then
    // close best-effort: a failing close() must neither leave the candidate's
    // callback able to deliver nor skip the retry scheduling below (which would
    // stop the instance retrying and leave it deaf until restart).
    if (subscriber) {
      lifecycle.generation += 1;
      closeSubscriberQuietly(subscriber);
    }
    if (activeLifecycle !== lifecycle) {
      // The lifecycle was torn down (stop, or stop+restart) during the
      // attempt; abandon the retry chain quietly.
      return;
    }
    const { error } = attempted;
    const rampDelay = SUBSCRIBER_ATTACH_RETRY_DELAYS_MS[attempt];
    const delayMs = rampDelay ?? SUBSCRIBER_ATTACH_STEADY_DELAY_MS;
    if (rampDelay !== undefined) {
      // Still ramping up after a transient blip.
      logger.warn("sse.redis_subscribe_retry", connectionErrorFields(error));
    } else {
      const steadyAttempt = attempt - SUBSCRIBER_ATTACH_RETRY_DELAYS_MS.length;
      if (steadyAttempt === 0) {
        // Ramp exhausted: escalate once to surface a persistent outage. Retries
        // continue at the steady interval so the instance self-heals whenever
        // Redis recovers; inline local delivery covers this instance's own
        // events meanwhile, but other replicas' events need the subscriber.
        logger.error(
          "sse.redis_connection_failed",
          connectionErrorFields(error),
        );
      } else if (steadyAttempt % SUBSCRIBER_ATTACH_STEADY_LOG_EVERY === 0) {
        logger.warn("sse.redis_subscribe_retry", connectionErrorFields(error));
      }
    }
    scheduleAttachAttempt(lifecycle, attempt + 1, delayMs);
  }
};

/**
 * Kick off an attach attempt as detached work, capturing any unexpected
 * rejection (`runAttachAttempt` handles expected connection failures itself, so
 * this guards only against a throw the attempt did not model, keeping it from
 * becoming an unhandled rejection). Handling the promise with `.catch` here is
 * why no caller needs a bare `void` on the attempt.
 */
const launchAttachAttempt = (
  lifecycle: SseLifecycle,
  attempt: number,
): void => {
  detached(
    async () =>
      runAttachAttempt(lifecycle, attempt).catch((error: unknown) => {
        logger.error(
          "sse.redis_connection_failed",
          connectionErrorFields(error),
        );
      }),
    "sse.run-attach-attempt",
  );
};

/**
 * Schedule the next attach attempt after `delayMs`. The timer is unref'd (like
 * the keep-alive timer) so a pending retry never keeps the process alive on its
 * own, and tracked on the lifecycle so `stopSse` can clear it.
 */
const scheduleAttachAttempt = (
  lifecycle: SseLifecycle,
  attempt: number,
  delayMs: number,
): void => {
  const timer = setTimeout(() => {
    launchAttachAttempt(lifecycle, attempt);
  }, delayMs);
  timer.unref();
  lifecycle.attachTimer = timer;
};

/**
 * Start the SSE keep-alive heartbeat and the cross-instance Redis
 * subscriber. Idempotent: a second call while already started is a no-op.
 *
 * Redis connection failure is fail-soft (logged, not thrown) so a
 * single-instance deployment without Redis still serves local SSE events
 * via `broadcastLocal`/`broadcastLocalToOrganization`.
 *
 * Ordering hazard: `broadcast`/`broadcastToOrganization`/
 * `broadcastSessionEvent` can be called before `startSse` runs (they only
 * touch the independent lazy publisher in sse-broadcast.ts and the local
 * `connections` registry, neither of which this function owns). A publish
 * that happens in that window still reaches every already-subscribed
 * instance; the only thing this instance can miss is its own event, since
 * its subscriber has not attached yet. Callers must call `startSse` before
 * accepting traffic (server.ts does so before `api.listen()`) to keep that
 * window closed in practice, matching the timing the previous
 * import-time `void initRedis()` had.
 */
export const startSse = (
  authorizers: SseConnectionAuthorizers,
  dependencies: StartSseDependencies = {},
): void => {
  authorizeWorkspaceConnections = authorizers.workspace;
  authorizeUserConnection = authorizers.user;
  if (activeLifecycle) {
    return;
  }

  // Sweeps never overlap: a slow liveness read skips the next tick instead of
  // stacking reads behind it.
  let sweeping = false;
  const sweepCredentials = (): void => {
    if (sweeping) {
      return;
    }
    sweeping = true;
    detached(
      async () =>
        sweepBoundStreams(authorizers.sessions).finally(() => {
          sweeping = false;
        }),
      "sse.credential-sweep",
    );
  };

  const lifecycle: SseLifecycle = {
    createClient:
      dependencies.createClient ??
      (() => createRedisClient({ storeClass: "cache" })),
    credentialSweepTimer: setInterval(
      sweepCredentials,
      LIMITS.sseCredentialRecheckMs,
    ),
    keepAliveTimer: setInterval(sendKeepAlive, KEEP_ALIVE_INTERVAL_MS),
    publisher: dependencies.publisher ?? defaultSseBroadcastPublisher,
    retryWait: dependencies.retryWait ?? sleep,
    subscriber: null,
    subscriptionLive: false,
    attachTimer: null,
    generation: 0,
  };
  lifecycle.keepAliveTimer.unref();
  lifecycle.credentialSweepTimer.unref();
  activeLifecycle = lifecycle;

  // First attempt runs immediately; only retries are timer-scheduled.
  launchAttachAttempt(lifecycle, 0);

  logger.info("sse.initialized", {
    keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS,
  });
};

/**
 * Close local streams, stop the keep-alive heartbeat, and close the Redis
 * subscriber. Safe to call when `startSse` was never called, and safe to call
 * more than once.
 */
export const stopSse = (): void => {
  closeLocalConnections();

  if (!activeLifecycle) {
    return;
  }
  const lifecycle = activeLifecycle;
  activeLifecycle = null;

  clearInterval(lifecycle.keepAliveTimer);
  clearInterval(lifecycle.credentialSweepTimer);

  if (lifecycle.attachTimer) {
    clearTimeout(lifecycle.attachTimer);
    lifecycle.attachTimer = null;
  }

  if (lifecycle.subscriber) {
    // Invalidate the active subscriber's generation before shutdown cleanup so
    // it cannot deliver even if close() throws.
    lifecycle.generation += 1;
    closeSubscriberQuietly(lifecycle.subscriber);
  }
};

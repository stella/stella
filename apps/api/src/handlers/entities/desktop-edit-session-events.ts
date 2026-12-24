import { Result } from "better-result";
import * as v from "valibot";

import type {
  DesktopEditSessionClientEvent,
  DesktopEditSessionRealtimeEvent,
} from "@stll/api-contract";

import { status } from "@/api/http/status";
import { captureError, detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { isDesktopEditSessionCloseSignal } from "@/api/lib/desktop-edit-session-notifications";
import {
  authorizeDesktopEditSession,
  BROWSER_EDIT_LEASE_MS,
  DESKTOP_EDIT_SESSION_LIVENESS_REFRESH_INTERVAL_MS,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
  readDesktopEditSessionEventState,
  refreshDesktopEditSessionLiveness,
} from "@/api/lib/desktop-edit-sessions";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  addStreamWithinLimit,
  registerSessionDelivery,
  sseResponse,
} from "@/api/lib/sse";

const SESSION_TOKEN_LENGTH = 64;
const BEARER_PREFIX = "Bearer ";
const SESSION_TOKEN_PATTERN = /^[a-f0-9]{64}$/u;

export const desktopEditSessionEventsParamsSchema = v.object({
  sessionId: resourceIdSchema("desktopEditSession"),
});

export const desktopEditSessionEventsHeadersSchema = v.object({
  authorization: v.optional(v.pipe(v.string(), v.maxLength(4096))),
});

type SessionEventConnection = {
  cleanup: () => void;
  controller: ReadableStreamDefaultController;
  sessionId: SafeId<"desktopEditSession">;
};

/** Session ID → connected SSE streams. */
const connections = new Map<
  SafeId<"desktopEditSession">,
  Set<SessionEventConnection>
>();

const encoder = new TextEncoder();

const formatSSE = (event: DesktopEditSessionClientEvent): Uint8Array => {
  const payload = JSON.stringify(event);
  return encoder.encode(`data: ${payload}\n\n`);
};

/**
 * Deliver a session event to SSE connections held by THIS instance.
 * Invoked by the Redis pub/sub fan-out (and by the local fallback when
 * Redis is unavailable). The close signal tears the streams down
 * rather than enqueueing a chunk.
 */
const deliverSessionEventLocal = (
  sessionId: SafeId<"desktopEditSession">,
  event: DesktopEditSessionRealtimeEvent,
): void => {
  const conns = connections.get(sessionId);
  if (!conns) {
    return;
  }

  if (isDesktopEditSessionCloseSignal(event)) {
    for (const conn of conns) {
      conn.cleanup();
      // `close()` throws for a controller already closed; the stream is
      // being torn down either way.
      Result.try(() => {
        conn.controller.close();
      }).unwrapOr(undefined);
    }
    connections.delete(sessionId);
    return;
  }

  const encoded = formatSSE(event);
  for (const conn of conns) {
    const enqueued = Result.try(() => {
      conn.controller.enqueue(encoded);
    });
    if (Result.isError(enqueued)) {
      conn.cleanup();
      conns.delete(conn);
    }
  }

  if (conns.size === 0 && connections.get(sessionId) === conns) {
    connections.delete(sessionId);
  }
};

// Cross-instance fan-out: every API instance receives session messages
// on the shared Redis channel and delivers to its local streams.
registerSessionDelivery(deliverSessionEventLocal);

type DesktopEditSessionEventsHandlerProps = {
  headers: { authorization?: string | undefined };
  sessionId: SafeId<"desktopEditSession">;
};

export type DesktopEditSessionEventsDependencies = {
  authorizeDesktopEditSession: typeof authorizeDesktopEditSession;
  livenessRefreshIntervalMs: number;
  readDesktopEditSessionEventState: typeof readDesktopEditSessionEventState;
  refreshDesktopEditSessionLiveness: typeof refreshDesktopEditSessionLiveness;
};

const defaultDesktopEditSessionEventsDependencies = {
  authorizeDesktopEditSession,
  livenessRefreshIntervalMs: DESKTOP_EDIT_SESSION_LIVENESS_REFRESH_INTERVAL_MS,
  readDesktopEditSessionEventState,
  refreshDesktopEditSessionLiveness,
} satisfies DesktopEditSessionEventsDependencies;

export const desktopEditSessionEventsHandler = async (
  {
    headers: { authorization },
    sessionId,
  }: DesktopEditSessionEventsHandlerProps,
  dependencies: DesktopEditSessionEventsDependencies = defaultDesktopEditSessionEventsDependencies,
) => {
  const sessionToken = getSessionToken(authorization);

  if (!sessionToken) {
    return status(401, {
      code: "desktop_edit_session_token_missing",
      message: "Desktop edit session token missing or malformed.",
    });
  }

  const authorized = await dependencies.authorizeDesktopEditSession({
    sessionId,
    sessionToken,
  });

  if (authorized.status === "missing") {
    return status(404, {
      message: "Desktop edit session not found.",
    });
  }
  if (authorized.status === "token-mismatch") {
    return status(409, {
      code: DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
      message: DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
    });
  }
  if (authorized.status === "token-expired") {
    return status(401, {
      code: "desktop_edit_session_token_expired",
      message:
        "Desktop edit session token has expired. Reopen the document from stella.",
    });
  }
  if (authorized.status === "permission-revoked") {
    return status(403, {
      code: "desktop_edit_session_permission_revoked",
      message:
        "Desktop edit permission was revoked. Reopen the document from stella.",
    });
  }

  // Each read and renewal opens its own short transaction in the session's
  // scope; the stream never holds one open.
  const { scopedDb } = authorized.value;
  const eventState = await scopedDb(
    async (tx) =>
      await dependencies.readDesktopEditSessionEventState(tx, sessionId),
  );

  if (!eventState) {
    return status(404, {
      message: "Desktop edit session not found or closed.",
    });
  }

  const userId = authorized.value.userId;

  // Declare conn in outer scope so cancel() can reference the exact instance.
  let conn: SessionEventConnection | null = null;
  let livenessRefreshTimer: ReturnType<typeof setInterval> | null = null;

  const cleanupLivenessRefresh = () => {
    if (livenessRefreshTimer === null) {
      return;
    }
    clearInterval(livenessRefreshTimer);
    livenessRefreshTimer = null;
  };

  const closeConnection = () => {
    cleanupLivenessRefresh();
    if (conn === null) {
      return;
    }
    const connection = conn;
    conn = null;
    const sessionConns = connections.get(sessionId);
    sessionConns?.delete(connection);
    if (
      sessionConns?.size === 0 &&
      connections.get(sessionId) === sessionConns
    ) {
      connections.delete(sessionId);
    }
    Result.try(() => {
      connection.controller.close();
    }).unwrapOr(undefined);
  };

  const refreshLiveness = async (): Promise<boolean> =>
    await scopedDb(
      async (tx) =>
        await dependencies.refreshDesktopEditSessionLiveness(tx, {
          sessionId,
          sessionToken,
          userId,
        }),
    );

  const refreshed = await refreshLiveness();
  if (!refreshed) {
    return status(404, {
      message: "Desktop edit session not found or closed.",
    });
  }

  const refreshLivenessInBackground = async () => {
    const current = await Result.tryPromise({
      try: refreshLiveness,
      catch: (error) => error,
    });
    if (Result.isError(current)) {
      captureError(
        current.error,
        handlerErrorContext("entities.refreshLivenessInBackground", {
          sessionId,
        }),
      );
      closeConnection();
      return;
    }
    if (!current.value) {
      closeConnection();
    }
  };

  const scheduleLivenessRefresh = (): void => {
    // loss-ok: the stream this keeps alive ends with the process; the client
    // opens a new one, which refreshes the session first
    detached(
      refreshLivenessInBackground,
      "desktop-edit-session.liveness-refresh",
    );
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      livenessRefreshTimer = setInterval(
        scheduleLivenessRefresh,
        authorized.value.onExpiry === "finalize"
          ? BROWSER_EDIT_LEASE_MS / 6
          : dependencies.livenessRefreshIntervalMs,
      );

      conn = { cleanup: cleanupLivenessRefresh, controller, sessionId };

      let sessionConns = connections.get(sessionId);
      if (!sessionConns) {
        sessionConns = new Set();
        connections.set(sessionId, sessionConns);
      }
      addStreamWithinLimit({
        close: (stale) => {
          stale.cleanup();
          Result.try(() => {
            stale.controller.close();
          }).unwrapOr(undefined);
        },
        connection: conn,
        limit: LIMITS.desktopEditSessionStreams,
        sameHolder: () => true,
        set: sessionConns,
      });

      // Send an SSE comment to flush response headers immediately.
      // Without this, Bun may buffer the response until the first
      // real data chunk, causing clients to hang on connect.
      controller.enqueue(encoder.encode(": connected\n\n"));

      // Send any pending takeover request immediately
      const pending = eventState.pendingRequest;
      if (pending?.requestedAt) {
        controller.enqueue(
          formatSSE({
            type: "takeover-requested",
            data: {
              requestedBy: pending.requestedByName ?? "Another user",
              requestedAt: pending.requestedAt.toISOString(),
            },
          }),
        );
      }
    },
    cancel() {
      closeConnection();
    },
  });

  // The stream holds while its edit session does: taken over, expired,
  // closed or no longer permitted all end it.
  return sseResponse(stream, {
    kind: "credential",
    revalidate: async () =>
      (
        await dependencies.authorizeDesktopEditSession({
          sessionId,
          sessionToken,
        })
      ).status === "authorized",
  });
};

/**
 * The desktop edit-session token travels in the Authorization header only:
 * a query string lands in access logs, proxy caches, and referrers.
 */
const getSessionToken = (authorization: string | undefined): string | null => {
  if (!authorization) {
    return null;
  }
  if (
    !authorization.startsWith(BEARER_PREFIX) ||
    authorization.length !== BEARER_PREFIX.length + SESSION_TOKEN_LENGTH
  ) {
    return null;
  }
  const bearerToken = authorization.slice(BEARER_PREFIX.length);
  return SESSION_TOKEN_PATTERN.test(bearerToken) ? bearerToken : null;
};

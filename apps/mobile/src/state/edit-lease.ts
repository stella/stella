import { Result } from "better-result";

import {
  parseDesktopEditSessionRealtimeEvent,
  REALTIME_EVENT_TYPE,
} from "@stll/api-contract";
import {
  SSE_HEARTBEAT_FRAME,
  SSE_SILENCE_BOUND_MS,
} from "@stll/api-contract/sse-heartbeat";
import { sleep } from "@stll/concurrency/sleep";

import type { AccessTokenSource } from "@/connection/session";
import { createSseParser, type StreamFetch } from "@/state/chat-stream";
import { type EditSession, sessionPath } from "@/state/edit-session";

const CONNECT_MS = 10_000;
const RETRIES_MS = [1000, 2000, 4000, 8000];

type WatchOptions = {
  fetch: StreamFetch;
  source: AccessTokenSource;
  session: EditSession;
  signal: AbortSignal;
  onOpen: () => void;
  onInterrupted: () => void;
  onRequest: (requestedAt: string) => void;
  wait?: typeof sleep;
};

// The server renews only the token on this connection. The app access token
// must never be used here, including when a checkpoint rotates the edit token.
export const watchEditLease = async ({
  fetch,
  source,
  session,
  signal,
  onOpen,
  onInterrupted,
  onRequest,
  wait = sleep,
}: WatchOptions): Promise<
  "stopped" | "leaseLost" | "takenOver" | "checkpointUnanswered"
> => {
  const identity = source.session();
  if (!identity) {
    return "stopped";
  }
  const url = identity.serverUrl + sessionPath(session.sessionId, "events");
  const current = () =>
    !signal.aborted && source.session()?.signInId === identity.signInId;
  const reconnect = { retries: 0 };
  while (current()) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort);
    let timer = setTimeout(abort, CONNECT_MS);
    const connected = () => current() && !controller.signal.aborted;
    const attempt = await Result.tryPromise(async () => {
      const init = {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        signal: controller.signal,
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${session.sessionToken}`,
        },
      } as const;
      const response = await fetch(url, init);
      if (response.status === 409) {
        // A lost checkpoint reply can also explain a rotated token; sending
        // the checkpoint again tells the two apart.
        return session.draft === "uncertain"
          ? ("checkpointUnanswered" as const)
          : ("takenOver" as const);
      }
      if ([401, 403, 404].includes(response.status)) {
        return "leaseLost" as const;
      }
      if (
        !response.ok ||
        !response.body ||
        !current() ||
        controller.signal.aborted
      ) {
        return "retry" as const;
      }
      const heard = () => {
        clearTimeout(timer);
        timer = setTimeout(abort, SSE_SILENCE_BOUND_MS);
      };
      heard();
      onOpen();
      const reader = response.body.getReader();
      const parse = createSseParser();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let tail = "";
      while (connected()) {
        const chunk = await reader.read();
        if (chunk.done || !connected()) {
          break;
        }
        heard();
        const text = decoder.decode(chunk.value, { stream: true });
        // A proxy that flushes only the initial comment must exhaust retries.
        if ((tail + text).includes(SSE_HEARTBEAT_FRAME)) {
          reconnect.retries = 0;
        }
        tail = (tail + text).slice(1 - SSE_HEARTBEAT_FRAME.length);
        for (const { data } of parse(text)) {
          const event = parseDesktopEditSessionRealtimeEvent(JSON.parse(data));
          if (event?.type === REALTIME_EVENT_TYPE.TAKEOVER_REQUESTED) {
            onRequest(event.data.requestedAt);
          } else if (event?.type === REALTIME_EVENT_TYPE.SESSION_TAKEN_OVER) {
            return "takenOver" as const;
          }
        }
      }
      return "retry" as const;
    });
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    abort();
    if (!current()) {
      return "stopped";
    }
    if (attempt.isOk() && attempt.value !== "retry") {
      return attempt.value;
    }
    onInterrupted();
    const delay = RETRIES_MS.at(reconnect.retries);
    reconnect.retries++;
    if (delay === undefined) {
      return "leaseLost";
    }
    const waited = await Result.tryPromise(
      async () => await wait(delay, { signal }),
    );
    if (Result.isError(waited)) {
      return "stopped";
    }
  }
  return "stopped";
};

export type EditLeaseLoss = Exclude<
  Awaited<ReturnType<typeof watchEditLease>>,
  "stopped" | "checkpointUnanswered"
>;

// AppState can already be in the background when a slow open finishes.
// Treat its first state like any later transition, before allowing a resume.
export const foregroundEditLease = ({
  fetch,
  source,
  session,
  currentSession,
  onAccepted,
  onRequest,
  onLost,
  onUnanswered,
}: Pick<WatchOptions, "fetch" | "source" | "session"> & {
  currentSession: () => EditSession | null;
  onAccepted: (owner: EditSession | null) => void;
  onRequest: (owner: EditSession, at: string) => void;
  onLost: (reason: EditLeaseLoss) => void;
  /** Only sending the unanswered checkpoint again can recover the token. */
  onUnanswered: () => void;
}) => {
  // Checkpointing marks the draft uncertain before upload, without changing
  // the credential that owns the live connection.
  const ownsSession = () => {
    const owner = currentSession();
    return (
      owner?.sessionId === session.sessionId &&
      owner.sessionToken === session.sessionToken
    );
  };
  let connection: AbortController | null = null;
  const connect = () => {
    if (connection || !ownsSession()) {
      return;
    }
    const controller = new AbortController();
    connection = controller;
    const current = () => !controller.signal.aborted && ownsSession();
    const lost = (reason: EditLeaseLoss) => {
      if (!current()) {
        return;
      }
      // A refused token may have rotated on the server before the response
      // reaches us. Pause until the checkpoint settles and verifies its lease.
      if (currentSession() !== session) {
        onAccepted(null);
        return;
      }
      onLost(reason);
    };
    const follow = async () => {
      const result = await watchEditLease({
        fetch,
        source,
        session,
        signal: controller.signal,
        onOpen: () => {
          if (current()) {
            onAccepted(session);
          }
        },
        onInterrupted: () => {
          if (current()) {
            onAccepted(null);
          }
        },
        onRequest: (at) => {
          if (current()) {
            onRequest(session, at);
          }
        },
      });
      if (result === "checkpointUnanswered") {
        if (current()) {
          onAccepted(null);
          onUnanswered();
        }
      } else if (result !== "stopped") {
        lost(result);
      }
    };
    follow().catch(() => {
      lost("leaseLost");
    });
  };
  const sync = (state: string) => {
    if (state === "background") {
      // A pending checkpoint changes the owner before it rotates the token.
      // Even a superseded watcher must stop renewing in the background.
      connection?.abort();
      connection = null;
      onAccepted(null);
    } else if (state === "active") {
      connect();
    }
  };

  return {
    sync,
    close: () => {
      connection?.abort();
    },
  };
};

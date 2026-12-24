/**
 * The one way a client to a connector's server is opened. The server's session
 * ends however the client goes away: at the end of a turn, on a discovery
 * timeout, or when connecting fails halfway.
 */
import type { createMCPClient, MCPClient } from "@tanstack/ai-mcp";
import { Result, TaggedError } from "better-result";

import { createFetchWithTimeout } from "@stll/fetch";

import { detached } from "@/api/lib/analytics/capture";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const SESSION_ID_HEADER = "mcp-session-id";
const PROTOCOL_VERSION_HEADER = "mcp-protocol-version";

/** Nobody waits for the end of a session, so a slow server is left alone. */
const SESSION_END_TIMEOUT_MS = 3000;

/** The server lets no client end a session, or has already dropped this one. */
const NOTHING_TO_END_STATUSES: ReadonlySet<number> = new Set([404, 405]);

const SESSION_END_FAILED = failureSink({
  event: "mcp_upstream.session_end_failed",
  expected: [],
});

class McpSessionEndError extends TaggedError("McpSessionEndError")<{
  message: string;
  cause?: unknown;
}> {}

export type ConnectorEndpoint = {
  url: string;
  fetch: typeof fetch;
  headers?: Record<string, string>;
};

type ConnectorSession = {
  id: string;
  /** Null until a request of the session has named the settled version. */
  protocolVersion: string | null;
};

const endSession = async (
  endpoint: ConnectorEndpoint,
  { id, protocolVersion }: ConnectorSession,
): Promise<void> => {
  const answer = await Result.tryPromise({
    try: async () => {
      const request = createFetchWithTimeout(endpoint.fetch);
      const response = await request(endpoint.url, {
        headers: {
          ...endpoint.headers,
          [SESSION_ID_HEADER]: id,
          ...(protocolVersion === null
            ? {}
            : { [PROTOCOL_VERSION_HEADER]: protocolVersion }),
        },
        method: "DELETE",
        timeout: { type: "headers", ms: SESSION_END_TIMEOUT_MS },
      });
      // Only the status matters; an unread body would keep the connection.
      await response.body?.cancel();
      return { ok: response.ok, status: response.status };
    },
    catch: (cause) =>
      new McpSessionEndError({
        message: "The connector's session could not be ended",
        cause,
      }),
  });
  if (answer.isErr()) {
    observeFailure(answer.error, { sink: SESSION_END_FAILED });
    return;
  }
  const { ok, status } = answer.value;
  if (ok || NOTHING_TO_END_STATUSES.has(status)) {
    return;
  }
  observeFailure(
    new McpSessionEndError({
      message: `The connector answered the end of its session with ${status}`,
    }),
    { sink: SESSION_END_FAILED },
  );
};

/** Notes the session the server opens on the requests that pass through. */
const trackSession = (
  endpoint: ConnectorEndpoint,
  onRequest: (() => void) | undefined,
) => {
  let session: ConnectorSession | null = null;

  const trackedFetch: typeof fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const sent = new Headers(
        input instanceof Request ? input.headers : init?.headers,
      );
      const isInSession = sent.has(SESSION_ID_HEADER);
      if (session !== null && isInSession) {
        session.protocolVersion = sent.get(PROTOCOL_VERSION_HEADER);
      }
      onRequest?.();
      const response = await endpoint.fetch(input, init);
      // As the library's transport does: a session opens with an accepted
      // handshake, the request that carries no session id itself.
      const id = response.headers.get(SESSION_ID_HEADER);
      if (!isInSession && response.ok && id !== null && id !== "") {
        session = { id, protocolVersion: null };
      }
      return response;
    },
    { preconnect: endpoint.fetch.preconnect },
  );

  /** Detached: whoever closes a client has an answer to deliver. */
  const end = (): void => {
    if (session === null) {
      return;
    }
    const ended = session;
    session = null;
    detached(
      async () => await endSession(endpoint, ended),
      "mcp-upstream.end-session",
    );
  };

  return { end, fetch: trackedFetch };
};

type OpenConnectorClientOptions = {
  createClient: typeof createMCPClient;
  endpoint: ConnectorEndpoint;
  /** Called for each request of the client, not for the end of its session. */
  onRequest?: (() => void) | undefined;
};

export const openConnectorClient = async ({
  createClient,
  endpoint,
  onRequest,
}: OpenConnectorClientOptions): Promise<MCPClient> => {
  const session = trackSession(endpoint, onRequest);
  let connected = false;
  try {
    const client = await createClient({
      transport: { type: "http", ...endpoint, fetch: session.fetch },
    });
    connected = true;
    const closeClient = client.close.bind(client);
    client.close = async () => {
      try {
        await closeClient();
      } finally {
        session.end();
      }
    };
    return client;
  } finally {
    // A client that never connected reaches no caller who could close it.
    if (!connected) {
      session.end();
    }
  }
};

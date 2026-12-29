import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { SafeDb } from "@/api/db/safe-db-types";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createBearerMcpClient,
  createMcpClientForConnection,
} from "@/api/lib/mcp-upstream/connections";
import type { LoadedMcpConnection } from "@/api/lib/mcp-upstream/connections";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";
import {
  connectorAnswer,
  createConnectorServer,
  OLDER_PROTOCOL_VERSION,
} from "@/api/tests/helpers/connector-server";
import type {
  ConnectorOutboundFetch,
  ConnectorServerOptions,
  SafeFetchAnswer,
} from "@/api/tests/helpers/connector-server";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";

const SERVER_URL = "https://connector.example.test/rpc";
const SESSION_ID = "session-1";
const SESSION_END_FAILED = "mcp_upstream.session_end_failed";

const permit = grantThirdPartyOutboundPermit();
const row: LoadedMcpConnection = {
  responseDisposition: "normal",
  writePolicy: "ask_before_writing",
  allowedTools: null,
  connectorId: toSafeId<"mcpConnector">("connector-test"),
  description: "",
  displayName: "Connector",
  slug: "connector",
  type: "none",
  url: SERVER_URL,
  account: "1",
  accountRevision: 1,
  userConnectionId: toSafeId<"mcpUserConnection">("connection-test"),
};
const unusedSafeDb: SafeDb = () => {
  throw new TypeError("Connecting without credentials reads no database");
};

/** Both ways our code opens a client to a connector. */
const ENTRANCES = {
  "a stored connection": async (outboundFetch: ConnectorOutboundFetch) => {
    const outcome = await createMcpClientForConnection({
      organizationId: toSafeId<"organization">("org-test"),
      outboundFetch,
      permit,
      row,
      safeDb: unusedSafeDb,
      userId: toSafeId<"user">("user-test"),
    });
    if (outcome.status !== "connected") {
      throw new TypeError("The connector did not connect");
    }
    return outcome.client;
  },
  "a resolved credential": async (outboundFetch: ConnectorOutboundFetch) =>
    await createBearerMcpClient({
      credential: "credential-1",
      permit,
      safeFetch: outboundFetch.safeOutboundFetchStream,
      url: SERVER_URL,
    }),
} as const;

let logs: RecordingLogger;

beforeEach(() => {
  logs = installRecordingLogger();
});

afterEach(() => {
  logs.restore();
});

/**
 * Ending a session is detached work without timers of its own. The tests that
 * expect a request or a report wait the same way, so nothing here can pass by
 * looking too early.
 */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 50; turn += 1) {
    await Promise.resolve();
  }
};

const failedEnds = () =>
  logs.records.filter(({ message }) => message === SESSION_END_FAILED);

for (const [entrance, connect] of Object.entries(ENTRANCES)) {
  describe(`closing a client opened by ${entrance}`, () => {
    test("ends the session once and does not wait for the server", async () => {
      const serverAnswer = Promise.withResolvers<SafeFetchAnswer>();
      const server = createConnectorServer({
        endSession: async () => await serverAnswer.promise,
        protocol: "older",
        sessionId: SESSION_ID,
      });
      const client = await connect(server.outboundFetch);
      await client.tools();

      // The server has not answered yet, so waiting for it would hang here.
      await client.close();
      await client.close();
      await settle();

      expect(
        server.sessionEnds.map(({ headers, url }) => {
          const sent = new Headers(headers);
          return {
            protocolVersion: sent.get("mcp-protocol-version"),
            sessionId: sent.get("mcp-session-id"),
            url: String(url),
          };
        }),
      ).toEqual([
        {
          protocolVersion: OLDER_PROTOCOL_VERSION,
          sessionId: SESSION_ID,
          url: SERVER_URL,
        },
      ]);
      serverAnswer.resolve(connectorAnswer(200));
      await settle();
      expect(failedEnds()).toEqual([]);
    });

    test.each([
      { protocol: "older" },
      { protocol: "older", sessionId: "" },
      { protocol: "newer" },
      { protocol: "newer", sessionId: SESSION_ID },
    ] as const)(
      "sends nothing to a server without a session: %o",
      async (options) => {
        const server = createConnectorServer(options);
        const client = await connect(server.outboundFetch);
        await client.tools();
        await client.close();
        await settle();
        expect(server.sessionEnds).toEqual([]);
      },
    );

    test.each([
      {
        failure: { failingMethod: "notifications/initialized" },
        reason: { status: 500 },
      },
      {
        failure: { protocolVersion: "1999-01-01" },
        reason: {
          message: "Server's protocol version is not supported: 1999-01-01",
        },
      },
    ])("ends the session when connecting fails: %o", async (attempt) => {
      const server = createConnectorServer({
        protocol: "older",
        sessionId: SESSION_ID,
        ...attempt.failure,
      });
      expect(await rejectionOf(connect(server.outboundFetch))).toMatchObject({
        message: "Failed to connect to MCP server",
        cause: attempt.reason,
      });
      await settle();
      expect(server.sessionEnds).toHaveLength(1);
    });

    test("a refused handshake opens no session, whatever id it carries", async () => {
      const server = createConnectorServer({
        failingMethod: "initialize",
        failingSessionId: SESSION_ID,
        protocol: "older",
      });
      expect(await rejectionOf(connect(server.outboundFetch))).toMatchObject({
        message: "Failed to connect to MCP server",
        cause: { status: 500 },
      });
      await settle();
      expect(server.sessionEnds).toEqual([]);
    });

    test("a later refusal does not replace the open session", async () => {
      const server = createConnectorServer({
        failingMethod: "tools/list",
        failingSessionId: "session-2",
        protocol: "older",
        sessionId: SESSION_ID,
      });
      const client = await connect(server.outboundFetch);
      expect(await rejectionOf(client.tools())).toMatchObject({ status: 500 });
      await client.close();
      await settle();
      expect(
        server.sessionEnds.map(({ headers }) =>
          new Headers(headers).get("mcp-session-id"),
        ),
      ).toEqual([SESSION_ID]);
    });
  });
}

const connectAndClose = async (options: Partial<ConnectorServerOptions>) => {
  const server = createConnectorServer({
    protocol: "older",
    sessionId: SESSION_ID,
    ...options,
  });
  const client = await ENTRANCES["a resolved credential"](server.outboundFetch);
  await client.close();
  await settle();
  return server;
};

test("the session ends under the credential that opened it", async () => {
  const server = await connectAndClose({});
  expect(
    server.sessionEnds.map(({ headers }) =>
      new Headers(headers).get("authorization"),
    ),
  ).toEqual(["Bearer credential-1"]);
});

test.each([
  { status: 200, reported: 0 },
  { status: 204, reported: 0 },
  // The server lets no client end a session.
  { status: 405, reported: 0 },
  // The server had already dropped it.
  { status: 404, reported: 0 },
  { status: 400, reported: 1 },
  { status: 500, reported: 1 },
])(
  "a server that answers $status is reported $reported time(s)",
  async ({ reported, status }) => {
    await connectAndClose({
      endSession: async () => await Promise.resolve(connectorAnswer(status)),
    });
    expect(failedEnds()).toHaveLength(reported);
    expect(JSON.stringify(failedEnds())).not.toContain("connector.example");
  },
);

test("closing does not wait for the end of the session, which has its own time limit", async () => {
  const { promise, resolve } = Promise.withResolvers<SafeFetchAnswer>();
  const server = await connectAndClose({
    endSession: async () => await promise,
  });
  expect(server.sessionEnds).toMatchObject([{ timeoutMs: 3000 }]);
  expect(failedEnds()).toEqual([]);

  resolve(
    Result.err(new SafeOutboundFetchError({ message: "Request timed out" })),
  );
  await settle();
  expect(failedEnds()).toHaveLength(1);
});

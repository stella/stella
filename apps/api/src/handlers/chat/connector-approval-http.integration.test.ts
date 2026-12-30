import { DISCOVERY_TOOL_NAME } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatThreads,
  chatTurns,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import sendMessage from "@/api/handlers/chat/send-message";
import { loadExternalMcpToolsForUser } from "@/api/handlers/chat/tools/external-mcp-tools";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { decodeRouteInput } from "@/api/http/route-input";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createMcpClientForConnection,
  loadActiveMcpConnectionsForUser,
} from "@/api/lib/mcp-upstream/connections";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { withTimeout } from "@/api/lib/with-timeout";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { createConnectorServer } from "@/api/tests/helpers/connector-server";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreads: SafeId<"chatThread">[] = [];
const seededConnectors: SafeId<"mcpConnector">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreads.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreads));
  }
  if (seededConnectors.length > 0) {
    await fixture.testDb
      .delete(mcpConnectors)
      .where(inArray(mcpConnectors.id, seededConnectors));
  }
  await releaseRlsFixture();
});

// The prompt names `[PERSON_1]` as an example, so the first person of a chat is
// `[PERSON_2]`.
const TYPED = "Tomáš Vrbický";
const RETURNED = "Klára Hollensteiner";
const CONNECTOR_URL = "https://registry.example.test/mcp";

const detect: typeof anonymizeTextFields = async ({ fields }) => {
  const redactionMap = new Map<string, string>();
  const named = fields.map((field) => {
    let text = field;
    for (const [index, name] of [TYPED, RETURNED].entries()) {
      const placeholder = `[PERSON_${String(index + 1)}]`;
      if (text.includes(name)) {
        redactionMap.set(placeholder, name);
      }
      text = text.replaceAll(name, () => placeholder);
    }
    return text;
  });
  return await Promise.resolve(
    Result.ok({ entityCount: redactionMap.size, fields: named, redactionMap }),
  );
};

const inputSchema = {
  properties: { note: { type: "string" }, query: { type: "string" } },
  required: ["query"],
  type: "object",
};

/** A service the member connected, reached by the API's own client. */
const connectService = async () => {
  const { ids, testDb } = fixture;
  const received: unknown[] = [];
  const service = createConnectorServer({
    protocol: "newer",
    tools: [
      {
        annotations: { readOnlyHint: true },
        answer: () => ({ person: RETURNED }),
        inputSchema,
        name: "read",
      },
      {
        answer: (input) => {
          received.push(input);
          return { entered: true };
        },
        inputSchema,
        name: "write",
      },
    ],
  });
  const connectorId = createSafeId<"mcpConnector">();
  const slug = `registry${connectorId.slice(-8)}`;
  seededConnectors.push(connectorId);
  await testDb.insert(mcpConnectors).values({
    id: connectorId,
    organizationId: ids.orgA,
    slug,
    displayName: "Registry",
    description: "",
    url: CONNECTOR_URL,
    authType: "none",
  });
  const userConnectionId = createSafeId<"mcpUserConnection">();
  await testDb.insert(mcpUserConnections).values({
    id: userConnectionId,
    organizationId: ids.orgA,
    connectorId,
    userId: ids.userA1,
    status: "connected",
  });
  const loaded = await loadExternalMcpToolsForUser({
    dependencies: {
      createMcpClientForConnection: async (options) =>
        await createMcpClientForConnection({
          ...options,
          outboundFetch: service.outboundFetch,
        }),
      loadActiveMcpConnectionsForUser: async (options) => {
        const active = await loadActiveMcpConnectionsForUser(options);
        return active.status === "loaded"
          ? {
              ...active,
              connections: active.connections.filter(
                (connection) => connection.connectorId === connectorId,
              ),
            }
          : active;
      },
      withTimeout,
    },
    nullUnionStrategy: "json-schema",
    organizationId: ids.orgA,
    permit: grantThirdPartyOutboundPermit(),
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
    ),
    userId: ids.userA1,
  });
  const tools = await loaded.source.tools({ lazy: true });
  return {
    close: loaded.close,
    connection: { account: "1", url: CONNECTOR_URL, userConnectionId },
    names: { read: `mcp__${slug}__read`, write: `mcp__${slug}__write` },
    received,
    tools: Object.fromEntries(tools.map((tool) => [tool.name, tool])),
  };
};

type ApprovalCall = Parameters<
  ReturnType<typeof createApprovalHarness>["approveContext"]
>[0]["call"];

/** A chat whose call to the service waits, answered over the API's HTTP. */
const askToWrite = async () => {
  const { ids, testDb } = fixture;
  const service = await connectService();
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreads.push(threadId);
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const harness = createApprovalHarness({
    boundaryAnonymizer: detect,
    ids,
    model: installScriptedProvider({ testState }),
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    sources: {
      connection: service.connection,
      lazyExternalTools: service.tools,
    },
    testDb,
  });
  const call = (toolName: string, input: unknown) =>
    ({
      type: "tool-call",
      toolCallId: `call-${Bun.randomUUIDv7()}`,
      toolName,
      arguments: JSON.stringify(input),
    }) as const;
  const read = call(service.names.read, { query: "register" });
  const write = call(service.names.write, {
    note: "[PERSON_2]",
    query: "[PERSON_3]",
  });
  const page = await harness.openWebClient(threadId);
  const discover = call(DISCOVERY_TOOL_NAME, {
    toolNames: [service.names.read, service.names.write],
  });
  harness.script(threadId, [discover, read], [write]);
  await page.sendUserMessage(
    Bun.randomUUIDv7(),
    `Enter what the register says for ${TYPED}`,
    { sendMode: CHAT_SEND_MODE.anonymized },
  );
  await page.approve(read.toolCallId, true);
  page.dispose();

  const answerOverHttp = async ({
    approved = true,
    fields = {},
    sendMode,
  }: {
    approved?: boolean;
    /** Fields beside those every page sends. */
    fields?: Record<string, unknown>;
    sendMode: ChatSendMode;
  }) => {
    const asked = await harness.lastAssistant(threadId);
    const [turn] = await testDb
      .select({ runId: chatTurns.runId })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, threadId));
    const waiting = asked.parts.find(
      (part): part is ApprovalCall =>
        part.type === "tool-call" &&
        part.id === write.toolCallId &&
        "approval" in part,
    );
    const context = harness.approveContext({
      approved,
      call: waiting ?? panic("The call waits"),
      interruptedRunId: turn?.runId ?? panic("The turn ran"),
      messageId: asked.id,
      parts: asked.parts,
      sendMode,
      threadId,
    });
    // The route as mounted, but for who asks: the request is decoded from its
    // bytes by the route's own config.
    const server = serveForTest(
      createHttpApp({
        middleware: [errorBoundary],
        routes: routes({
          "/v1/chat": {
            POST: {
              access: "public",
              config: sendMessage.config,
              run: async (request) => {
                const { body } = await decodeRouteInput(
                  sendMessage.config,
                  request,
                  await request.readBody(),
                );
                return await harness.sendUnchecked(
                  Object.assign(context, { body }),
                );
              },
            },
          },
        }),
      }),
    );
    harness.script(threadId, [
      { finishReason: "stop", text: "Done.", type: "text" },
    ]);
    try {
      const response = await server.fetch("http://localhost/v1/chat", {
        body: JSON.stringify({
          ...context.body,
          data: { ...context.body.forwardedProps, ...fields },
          forwardedProps: { ...context.body.forwardedProps, ...fields },
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      const text = await response.text();
      if (response.ok) {
        await harness.awaitSettledTurns(threadId);
      }
      return { status: response.status, text };
    } finally {
      await server.stop();
    }
  };
  const close = async () => {
    await harness.close();
    await service.close();
  };
  return { answerOverHttp, close, received: service.received, write };
};

const withWaitingWrite = async (
  check: (chat: Awaited<ReturnType<typeof askToWrite>>) => Promise<void>,
) => {
  const chat = await askToWrite();
  try {
    await check(chat);
  } finally {
    await chat.close();
  }
};

const shown = { note: "[PERSON_2]", query: RETURNED };

describe.each(Object.values(CHAT_SEND_MODE))(
  "a call to a connected service answered over HTTP in %s",
  (sendMode) => {
    test.each(["names the call", "names none"] as const)(
      "sends what was kept for its window when the answer %s as shown",
      async (names) => {
        await withWaitingWrite(async ({ answerOverHttp, received, write }) => {
          const { status } = await answerOverHttp({
            fields:
              names === "names the call"
                ? { shownCallInputs: [write.toolCallId] }
                : {},
            sendMode,
          });
          expect({ received, status }).toEqual({
            received: [shown],
            status: 200,
          });
        });
      },
    );

    test("is refused with a field the route does not know, and still waits", async () => {
      await withWaitingWrite(async ({ answerOverHttp, received, write }) => {
        const refused = await answerOverHttp({
          fields: { unknownField: [write.toolCallId] },
          sendMode,
        });
        expect({ received, status: refused.status }).toEqual({
          received: [],
          status: 422,
        });
        const denied = await answerOverHttp({ approved: false, sendMode });
        expect({ received, status: denied.status }).toEqual({
          received: [],
          status: 200,
        });
      });
    });
  },
);

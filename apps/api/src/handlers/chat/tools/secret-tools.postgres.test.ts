import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { USE_CONNECTOR_SECRET_TOOL_NAME } from "@stll/api-contract/chat-secret";

import { member, organization, user } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  auditLogs,
  chatSecrets,
  chatThreads,
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { storeChatSecret } from "@/api/handlers/chat/chat-secrets";
import { createSecretTools } from "@/api/handlers/chat/tools/secret-tools";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { createSafeId } from "@/api/lib/branded-types";
import {
  callWithChatSecret,
  type ChatSecretOutboundFetch,
} from "@/api/lib/mcp-upstream/chat-secret";
import { encryptMcpSecret } from "@/api/lib/mcp-upstream/crypto";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const secretOperationRecorder = ({
  organizationId,
  userId,
  threadId,
}: {
  organizationId: ReturnType<typeof mintAuthProviderId<"organization">>;
  userId: ReturnType<typeof mintAuthProviderId<"user">>;
  threadId: ReturnType<typeof createSafeId<"chatThread">>;
}) =>
  createBackgroundAuditRecorder({
    organizationId,
    workspaceId: null,
    userId,
    execution: {
      approval: { status: "approved", userId },
      performer: {
        type: "agent",
        id: "stella-assistant",
        name: "Stella AI",
      },
      trigger: {
        type: "user_dispatch",
        userId,
        source: "chat",
        sourceId: threadId,
      },
      runId: threadId,
    },
  });

const withFixture = async (
  db: GatedTestDb,
  run: (scope: {
    organizationId: ReturnType<typeof mintAuthProviderId<"organization">>;
    userId: ReturnType<typeof mintAuthProviderId<"user">>;
    connectorId: ReturnType<typeof createSafeId<"mcpConnector">>;
    connectionId: ReturnType<typeof createSafeId<"mcpUserConnection">>;
  }) => Promise<void>,
  { pendingReview = true }: { pendingReview?: boolean } = {},
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const connectorId = createSafeId<"mcpConnector">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Test organization",
    slug: organizationId,
    createdAt: new Date(),
  });
  await db.insert(user).values({
    id: userId,
    name: "Test user",
    email: `${userId}@example.test`,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId,
    role: "owner",
    createdAt: new Date(),
  });
  try {
    await db.insert(mcpConnectors).values({
      id: connectorId,
      organizationId,
      slug: connectorId,
      displayName: "Test connector",
      description: "",
      url: "https://example.test/mcp",
      authType: "bearer",
    });
    const connectionId = createSafeId<"mcpUserConnection">();
    await db.insert(mcpUserConnections).values({
      id: connectionId,
      organizationId,
      connectorId,
      userId,
      status: "connected",
      enabled: true,
    });
    if (pendingReview) {
      await createScopedDb(
        markRlsDatabase(db),
        [],
        organizationId,
        userId,
      )(
        async (tx) =>
          await tx.insert(mcpConnectorAuthorizationReviews).values({
            organizationId,
            connectorId,
            status: "needs_reapproval",
          }),
      );
    }
    await run({ organizationId, userId, connectorId, connectionId });
  } finally {
    await deleteOrganizationsForTest(db, [organizationId]);
    await db.delete(user).where(eq(user.id, userId));
  }
};

type UpstreamRequest = {
  authorization: string | null;
  message: { id?: number; method: string; params?: unknown };
};

const upstreamBody = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      if (text !== "") {
        controller.enqueue(new TextEncoder().encode(text));
      }
      controller.close();
    },
  });

const upstreamReply = (
  status: number,
  text = "",
  headers: Record<string, string> = {},
) =>
  Result.ok({
    body: upstreamBody(text),
    headers: new Headers(headers),
    ok: status < 300,
    status,
  });

const bodyText = (body: unknown): string => {
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    return new TextDecoder().decode(body);
  }
  return "";
};

/** An in-process MCP server over streamable HTTP; nothing leaves the test. */
const fakeUpstream = (reply = "completed") => {
  const requests: UpstreamRequest[] = [];
  const outboundFetch = asTestRaw<ChatSecretOutboundFetch>({
    validateOutboundFetchTarget: async (url: string) =>
      await Promise.resolve(Result.ok({ url: new URL(url) })),
    safeOutboundFetchStream: async ({
      body,
      headers,
      method,
    }: Parameters<ChatSecretOutboundFetch["safeOutboundFetchStream"]>[0]) => {
      if (method !== "POST") {
        return await Promise.resolve(upstreamReply(405));
      }
      const message: UpstreamRequest["message"] = JSON.parse(bodyText(body));
      requests.push({
        authorization: new Headers(headers).get("authorization"),
        message,
      });
      if (message.id === undefined) {
        return upstreamReply(202);
      }
      if (message.method === "tools/call" && reply === "lost-reply") {
        return upstreamReply(502);
      }
      const results: Record<string, unknown> = {
        initialize: {
          protocolVersion:
            typeof message.params === "object" && message.params !== null
              ? Reflect.get(message.params, "protocolVersion")
              : undefined,
          capabilities: { tools: {} },
          serverInfo: { name: "test-upstream", version: "1.0.0" },
        },
        "tools/list": {
          tools: [
            {
              name: "list_items",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
              },
            },
          ],
        },
        "tools/call": {
          isError: reply === "reported-error",
          structuredContent: { isError: reply !== "reported-error" },
          content: [{ type: "text", text: "Listed 2 items." }],
        },
      };
      return upstreamReply(
        200,
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: results[message.method] ?? {},
        }),
        { "content-type": "application/json" },
      );
    },
  });
  return { outboundFetch, requests };
};

test.each([
  { reply: "completed", outcome: "completed" },
  { reply: "reported-error", outcome: "reported-error" },
  { reply: "lost-reply", outcome: "unconfirmed" },
  { reply: "disallowed", outcome: "unavailable" },
])(
  "connector dispatch classification for $reply",
  async ({ reply, outcome }) => {
    const identity = {
      organizationId: mintAuthProviderId<"organization">(),
      userId: mintAuthProviderId<"user">(),
      connectorId: createSafeId<"mcpConnector">(),
    };
    const encrypted = await encryptMcpSecret({
      ...identity,
      purpose: "mcp_static_token",
      secret: Bun.randomUUIDv7(),
    });
    const upstream = fakeUpstream(reply);
    const result = await callWithChatSecret({
      ...identity,
      encrypted,
      url: "https://example.test/mcp",
      allowedTools: reply === "disallowed" ? [] : ["list_items"],
      permit: grantThirdPartyOutboundPermit(),
      operation: {
        toolName: "list_items",
        arguments: { query: "open matters" },
      },
      outboundFetch: upstream.outboundFetch,
    });
    expect(result.isErr() ? result.error : "completed").toBe(outcome);
    expect(
      upstream.requests.filter(
        ({ message }) => message.method === "tools/call",
      ),
    ).toHaveLength(reply === "disallowed" ? 0 : 1);
  },
);

if (!databaseUrl || !runPostgres) {
  describe.skip("private connector tool authorization review", () => {
    test("requires a configured Postgres test database", () => {});
  });
} else {
  describe("private connector tool authorization review", () => {
    const phases = ["lookup", "consume", "outcome"] as const;
    test.each([
      "completed",
      "unknown",
      "expired",
      "reported-error",
      "lost-reply",
      ...phases,
    ] as const)(
      "private connector receipt and dispatch with %s",
      async (scenario) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          await withFixture(
            db,
            async ({ organizationId, userId, connectorId, connectionId }) => {
              const threadId = createSafeId<"chatThread">();
              await db.insert(chatThreads).values({
                id: threadId,
                organizationId,
                userId,
                title: "Test chat",
                workspaceId: null,
              });
              const credential = Bun.randomUUIDv7();
              const encrypted = await encryptMcpSecret({
                organizationId,
                userId,
                connectorId,
                purpose: "mcp_static_token",
                secret: credential,
              });
              const receipt = await db.transaction(
                async (tx) =>
                  await storeChatSecret({
                    tx,
                    organizationId,
                    userId,
                    threadId,
                    toolCallId: "request-call",
                    connectorId,
                    targetUrl: "https://example.test/mcp",
                    targetSlug: connectorId,
                    targetConnectionId: connectionId,
                    decision: { status: "provided", ...encrypted },
                  }),
              );
              if (receipt.status !== "provided") {
                throw new Error("Expected a provided receipt");
              }
              if (scenario === "expired") {
                await db
                  .update(chatSecrets)
                  .set({ expiresAt: new Date(0) })
                  .where(eq(chatSecrets.id, receipt.secretRef));
              }
              const upstream = fakeUpstream(scenario);
              const scoped = createScopedDb(
                markRlsDatabase(db),
                [],
                organizationId,
                userId,
              );
              let transaction = 0;
              const tools = createSecretTools({
                safeDb: safeDbFromScoped(
                  async (run) =>
                    await scoped(async (tx) => {
                      const phase = phases.at(transaction);
                      transaction += 1;
                      const value = await run(tx);
                      // Roll back real reads and writes at each transaction boundary.
                      if (phase === scenario) {
                        tx.rollback();
                      }
                      return value;
                    }),
                ),
                organizationId,
                userId,
                threadId,
                outboundFetch: upstream.outboundFetch,
                purpose: "run",
                recordAuditEvent: secretOperationRecorder({
                  organizationId,
                  userId,
                  threadId,
                }),
              });
              const execute = tools[USE_CONNECTOR_SECRET_TOOL_NAME].execute;
              if (!execute) {
                throw new Error("Expected connector secret tool executor");
              }

              const result = await execute(
                {
                  secretRef:
                    scenario === "unknown"
                      ? Bun.randomUUIDv7()
                      : receipt.secretRef,
                  target: { type: "mcp-connector", connectorSlug: connectorId },
                  toolName: "list_items",
                  arguments: { query: "open matters" },
                },
                asTestRaw<Parameters<NonNullable<typeof execute>>[1]>({}),
              );

              const stored = await db
                .select({ remainingUses: chatSecrets.remainingUses })
                .from(chatSecrets)
                .where(eq(chatSecrets.id, receipt.secretRef));
              await db.delete(chatThreads).where(eq(chatThreads.id, threadId));
              if (
                scenario === "lookup" ||
                scenario === "consume" ||
                scenario === "unknown" ||
                scenario === "expired"
              ) {
                expect(upstream.requests).toEqual([]);
                expect(stored).toEqual([{ remainingUses: 8 }]);
                if (scenario === "unknown" || scenario === "expired") {
                  expect(result).toMatchObject({
                    status: "unavailable",
                    code: "reference-unavailable",
                    hint: "Call request_secret for this connector again.",
                  });
                } else {
                  expect(result).toEqual({
                    status: "unavailable",
                    code: "request-failed",
                    message: "Could not prepare the connector request.",
                    hint: "No request was sent. Try again later with the same private reference.",
                  });
                }
                return;
              }
              expect(transaction).toBe(phases.length);
              if (
                scenario === "outcome" ||
                scenario === "reported-error" ||
                scenario === "lost-reply"
              ) {
                expect(result).toEqual({
                  status: "unavailable",
                  code: "request-failed",
                  message:
                    scenario === "reported-error"
                      ? "The connector reported an error."
                      : "Could not confirm the connector request outcome.",
                  hint: "Check the connector for the result before trying again. Do not retry automatically.",
                });
              } else {
                expect(result).toEqual({ status: "completed" });
              }
              expect(upstream.requests.length).toBeGreaterThan(0);
              expect(
                upstream.requests.map(({ authorization }) => authorization),
              ).toEqual(upstream.requests.map(() => `Bearer ${credential}`));
              const calls = upstream.requests.filter(
                ({ message }) => message.method === "tools/call",
              );
              expect(calls).toHaveLength(1);
              expect(calls.at(0)?.message.params).toMatchObject({
                name: "list_items",
                arguments: { query: "open matters" },
              });
              expect(stored).toEqual([{ remainingUses: 7 }]);
              const audit = await db
                .select({ metadata: auditLogs.metadata })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.organizationId, organizationId),
                    eq(auditLogs.resourceId, connectionId),
                  ),
                );
              const auditByPhase = Object.fromEntries(
                audit.map(
                  ({ metadata }) =>
                    [String(metadata?.["phase"]), metadata] as const,
                ),
              );
              expect(auditByPhase["intent"]).toEqual(
                expect.objectContaining({
                  connectorSlug: connectorId,
                  outcome: "pending",
                  phase: "intent",
                  toolName: "list_items",
                }),
              );
              if (scenario === "outcome") {
                expect(audit).toHaveLength(1);
                return;
              }
              expect(auditByPhase["outcome"]).toEqual(
                expect.objectContaining({
                  connectorSlug: connectorId,
                  outcome: {
                    "lost-reply": "unconfirmed",
                    "reported-error": "error",
                    completed: "success",
                  }[scenario],
                  phase: "outcome",
                  toolName: "list_items",
                }),
              );
              expect(auditByPhase["intent"]?.["operationId"]).toBe(
                auditByPhase["outcome"]?.["operationId"],
              );
            },
            { pendingReview: false },
          );
        });
      },
    );

    test("does not resolve a connector with a pending authorization review", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await withFixture(
          db,
          async ({ organizationId, userId, connectorId }) => {
            const safeDb = safeDbFromScoped(
              createScopedDb(markRlsDatabase(db), [], organizationId, userId),
            );
            const threadId = createSafeId<"chatThread">();
            const tools = createSecretTools({
              safeDb,
              organizationId,
              userId,
              threadId,
              purpose: "run",
              recordAuditEvent: secretOperationRecorder({
                organizationId,
                userId,
                threadId,
              }),
            });
            const tool = tools[USE_CONNECTOR_SECRET_TOOL_NAME];
            const execute = tool.execute;
            if (!execute) {
              throw new Error("Expected connector secret tool executor");
            }
            const result = await execute(
              {
                secretRef: "00000000-0000-4000-8000-000000000001",
                target: { type: "mcp-connector", connectorSlug: connectorId },
                toolName: "list_items",
                arguments: {},
              },
              asTestRaw<Parameters<NonNullable<typeof execute>>[1]>({}),
            );
            expect(result).toMatchObject({
              status: "unavailable",
              code: "connector-unavailable",
            });
          },
        );
      });
    });
  });
}

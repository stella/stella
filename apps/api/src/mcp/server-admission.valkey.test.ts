import type { CallToolResult } from "@modelcontextprotocol/server";
import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { coordinationKey } from "@stll/redis-config/keys";
import { createTestState } from "@stll/test-state";
import { Temporal } from "@stll/time";

import { env } from "@/api/env";
import { resetAnalyticsForTesting } from "@/api/lib/analytics/client";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import { toSafeId } from "@/api/lib/branded-types";
import { getPublicReadSignal } from "@/api/lib/legal-search/public-read-timeout-context";
import { remainingRequestBudgetMs } from "@/api/lib/load/request-latency-budget";
import {
  type LogRecord,
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import {
  closeActionAdmissionRedis,
  withActionAdmission,
} from "@/api/lib/rate-limit/action-admission";
import {
  PER_KIND_PERIOD_SCOPE,
  resolveActionPeriodBudget,
} from "@/api/lib/rate-limit/action-period-budget";
import type { ActionSizePolicy } from "@/api/lib/rate-limit/action-size-limits";
import {
  PUBLIC_READ_RETRY_CAP_MS,
  WAITING_READS_PER_SLOT,
  withMcpPublicReadAdmission,
} from "@/api/lib/rate-limit/mcp-public-read-admission";
import { createRedisClient } from "@/api/lib/redis-client";
import { createMcpHttpRequestHandler } from "@/api/mcp/server-core";
import { listStaticMcpToolDefinitions } from "@/api/mcp/static-tool-definitions";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw, readTestJson } from "@/api/tests/helpers/test-tool-set";

const state = createTestState({ file: import.meta.path, config: env });
const runValkeyTests = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";
const actionSizePolicy = {
  requestBytes: 2048,
  responseBytes: 2048,
  pageSize: 7,
} as const satisfies ActionSizePolicy;
if (!runValkeyTests || !process.env["REDIS_URL"]) {
  describe.skip("MCP action admission (valkey)", () => {
    test("requires Valkey", () => {});
  });
} else {
  describe("MCP action admission (valkey)", () => {
    test("returns a completed nested tool result after late admission loss", async () => {
      const organizationId = toSafeId<"organization">(
        `mcp_completed_${Bun.randomUUIDv7()}`,
      );
      const userId = toSafeId<"user">("mcp_completed_user");
      const client = createRedisClient({ storeClass: "cache" });
      const errors: unknown[] = [];
      const tool =
        listStaticMcpToolDefinitions().find(
          ({ name }) => name === "list_matters",
        ) ?? panic("Missing list_matters tool definition");
      const accepted = {
        content: [{ type: "text", text: "accepted" }],
      } as const satisfies CallToolResult;
      const handleRequest = createMcpHttpRequestHandler({
        actionSizePolicy: () => Result.ok(actionSizePolicy),
        admitStreamMember: async () => await Promise.resolve(true),
        authenticateMcpRequest: async () =>
          Result.ok({ organizationId, userId, scopes: ["stella:read"] }),
        captureError: (error) => {
          errors.push(error);
        },
        getMcpToolDefinition: async () => tool,
        getMcpToolRequiredScopesHint: () => ["stella:read"],
        handleMcpToolCall: async () =>
          (
            await withActionAdmission({
              enabled: true,
              organizationId,
              userId,
              periodIdentity: {
                actionKind: "mcp.data/call",
                logicalPhaseId: "nested-completed",
              },
              run: async (signal) => {
                const lost = new Promise<void>((resolve) => {
                  signal.addEventListener("abort", () => resolve(), {
                    once: true,
                  });
                });
                await client.send("DEL", [
                  coordinationKey({
                    scope: "action-admission",
                    slot: organizationId,
                    suffix: "organization",
                  }),
                  coordinationKey({
                    scope: "action-admission",
                    slot: organizationId,
                    suffix: `user:${userId}`,
                  }),
                ]);
                await lost;
                expect(signal.aborted).toBe(true);
                return accepted;
              },
            })
          ).unwrap(),
        listMcpTools: async () => [],
        listMcpResources: async () => [],
        readMcpResource: () => ({ contents: [] }),
        recordMcpSessionInitialized: () => undefined,
        resolveMcpSessionContext: async () =>
          asTestRaw<AuthorizedMcpRequestContext>({ organizationId, userId }),
      });
      closeActionAdmissionRedis();
      state.patchConfig({
        FEATURE_ACTION_ADMISSION: true,
        ACTION_ADMISSION_ORG_CONCURRENCY: 1,
        ACTION_ADMISSION_USER_CONCURRENCY: 1,
        ACTION_ADMISSION_LEASE_MS: 1000,
        ACTION_ADMISSION_PERIOD_MS: 86_400_000,
        ACTION_ADMISSION_PERIOD_ACTIONS: 10,
      });
      try {
        await client.connect();
        const response = await handleRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              accept: "application/json, text/event-stream",
              authorization: "Bearer token",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              id: 8,
              jsonrpc: "2.0",
              method: "tools/call",
              params: { name: "list_matters", arguments: {} },
            }),
          }),
        );
        expect(response.status).toBe(200);
        const body = await readTestJson<{ result: CallToolResult }>(response);
        expect(body.result).toEqual(accepted);
        expect(errors).toHaveLength(0);
      } finally {
        client.close();
        closeActionAdmissionRedis();
      }
    });
    test.each(["ambiguous", "scoped"])(
      "HTTP reads with the same id preserve action accounting and measurements (%s cancellation)",
      async (mode) => {
        const organizationId = toSafeId<"organization">(
          `mcp_period_${Bun.randomUUIDv7()}`,
        );
        const userId = toSafeId<"user">("mcp_period_user");
        const client = createRedisClient({ storeClass: "cache" });
        const errors: unknown[] = [];
        const records: LogRecord[] = [];
        const metrics: string[] = [];
        const clock = spyOn(performance, "now").mockReturnValue(10_000);
        const recording = installRecordingAnalytics();
        setLogSinkForTesting((record) => {
          records.push(record);
        });
        setMetricLineSinkForTesting((line) => {
          metrics.push(line);
        });
        let budgetLeft: number | undefined;
        let dispatches = 0;
        const entered = Promise.withResolvers<undefined>();
        const queued = Promise.withResolvers<undefined>();
        const second = Promise.withResolvers<undefined>();
        const full = Promise.withResolvers<undefined>();
        const signals: AbortSignal[] = [];
        const admitPublicRead: typeof withMcpPublicReadAdmission = async (
          options,
        ) => {
          signals.push(options.signal ?? panic("Missing client signal"));
          // One holder, one cancelled call, then a full single-slot line.
          if (signals.length === WAITING_READS_PER_SLOT + 2) {
            full.resolve(undefined);
          }
          if (signals.length === 3) {
            second.resolve(undefined);
          }
          if (dispatches) {
            queued.resolve(undefined);
          }
          return await withMcpPublicReadAdmission(options);
        };
        const tool = listStaticMcpToolDefinitions().find(
          ({ name }) => name === "read_statute",
        );
        if (!tool) {
          panic("Missing read_statute tool definition");
        }
        const handleRequest = createMcpHttpRequestHandler({
          actionSizePolicy: () => Result.ok(actionSizePolicy),
          admitStreamMember: async () => await Promise.resolve(true),
          authenticateMcpRequest: async () =>
            Result.ok({ organizationId, userId, scopes: ["stella:read"] }),
          captureError: (error) => {
            errors.push(error);
          },
          getMcpToolDefinition: async () => tool,
          getMcpToolRequiredScopesHint: () => ["stella:read"],
          handleMcpToolCall: async () => {
            budgetLeft = remainingRequestBudgetMs();
            dispatches += 1;
            if (dispatches === 1) {
              const signal =
                getPublicReadSignal() ?? panic("Missing read scope");
              entered.resolve(undefined);
              await new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
            }
            return { content: [{ type: "text", text: "ok" }] };
          },
          listMcpTools: async () => [],
          listMcpResources: async () => [],
          readMcpResource: () => ({ contents: [] }),
          recordMcpSessionInitialized: () => undefined,
          resolveMcpSessionContext: async () =>
            asTestRaw<AuthorizedMcpRequestContext>({
              organizationId,
              userId,
              sessionCredentialType: "oauth_client",
              testDependencies: { admitPublicRead },
            }),
        });
        closeActionAdmissionRedis();
        state.patchConfig({
          FEATURE_ACTION_ADMISSION: true,
          MCP_PUBLIC_READ_CALLER_CONCURRENCY: 1,
          ACTION_ADMISSION_ORG_CONCURRENCY: 1,
          ACTION_ADMISSION_USER_CONCURRENCY: 1,
          ACTION_ADMISSION_LEASE_MS: 120_000,
          ACTION_ADMISSION_PERIOD_MS: 86_400_000,
          ACTION_ADMISSION_PERIOD_ACTIONS: 2,
        });
        try {
          await client.connect();
          const send = async (
            id: number,
            cancel = false,
            signal?: AbortSignal,
          ) => {
            const message = cancel
              ? { method: "notifications/cancelled", params: { requestId: id } }
              : {
                  id,
                  method: "tools/call",
                  params: { name: tool.name, arguments: {} },
                };
            return await handleRequest(
              new Request("http://localhost/mcp", {
                method: "POST",
                headers: {
                  accept: "application/json, text/event-stream",
                  authorization: "Bearer token",
                  "content-type": "application/json",
                  ...(mode === "scoped"
                    ? {
                        "mcp-session-id":
                          signal || (cancel && id === 7) ? "first" : "second",
                      }
                    : {}),
                },
                ...(signal ? { signal } : {}),
                body: JSON.stringify({ jsonrpc: "2.0", ...message }),
              }),
            );
          };
          const connection = new AbortController();
          const first = send(7, false, connection.signal);
          await entered.promise;
          const waiting = send(8);
          await queued.promise;
          await send(8, true);
          expect(
            (await readTestJson<{ result: CallToolResult }>(await waiting))
              .result.content,
          ).toEqual([]);
          const other = send(7);
          await second.promise;
          const followers = new AbortController();
          const rest = Array.from(
            { length: WAITING_READS_PER_SLOT - 1 },
            async (_, i) => await send(10 + i, false, followers.signal),
          );
          await full.promise;
          const overflow = await readTestJson<{ result: CallToolResult }>(
            await send(9),
          );
          const item = overflow.result.content.at(0);
          expect(
            item?.type === "text" ? JSON.parse(item.text) : undefined,
          ).toMatchObject({
            error: {
              code: "action_concurrency_busy",
              retryable: true,
              retryAfterMs: PUBLIC_READ_RETRY_CAP_MS,
              message: "Too many searches are waiting right now.",
              hint: `Try again after ${PUBLIC_READ_RETRY_CAP_MS} ms.`,
            },
          });
          clock.mockReturnValue(12_100);
          followers.abort();
          await Promise.all(rest);
          await send(7, true);
          expect(signals.at(0)?.aborted).toBe(mode === "scoped");
          expect(signals.at(2)?.aborted).toBe(false);
          connection.abort();
          await first;
          const response = await other;
          expect(response.status).toBe(200);
          const body = await readTestJson<{
            id: number;
            result: CallToolResult;
          }>(response);
          expect(body.id).toBe(7);
          expect(body.result.isError).not.toBe(true);
          expect(dispatches).toBe(2);
          const record = records.findLast(
            ({ message }) => message === "mcp.tool_call.completed",
          )?.attributes;
          expect(record).toMatchObject({
            duration_ms: expect.any(Number),
            request_bytes: expect.any(Number),
            slot_wait_ms: expect.any(Number),
          });
          const wait = Number(record?.["slot_wait_ms"]);
          expect(wait).toBe(2100);
          expect(record?.["duration_ms"]).toBe(0);
          expect(budgetLeft).toBe(2000);
          expect(
            recording.events.findLast(
              ({ event }) => event === SERVER_ANALYTICS_EVENTS.mcpToolCalled,
            )?.properties,
          ).toMatchObject({ slot_wait_ms: wait });
          const phases = metrics
            .map((line) =>
              asTestRaw<{ event: string; slotWait: number }>(JSON.parse(line)),
            )
            .findLast(({ event }) => event === "mcp.request.phases");
          expect(phases).toMatchObject({
            total: 2100,
            slotWait: wait,
            overBudget: false,
          });
          expect(errors).toHaveLength(0);
          const budget = resolveActionPeriodBudget({
            organizationId,
            identity: { actionKind: "mcp.data/call", logicalPhaseId: "lookup" },
            policy: { periodMs: 86_400_000, limit: 2 },
            scope: PER_KIND_PERIOD_SCOPE,
            nowMs: Temporal.Now.instant().epochMilliseconds,
          });
          if (Result.isError(budget) || budget.value === null) {
            throw new Error("Missing MCP budget");
          }
          expect(await client.send("HGET", [budget.value.key, "count"])).toBe(
            "2",
          );
          expect(await client.send("HLEN", [budget.value.key])).toBe(3);
        } finally {
          clock.mockRestore();
          resetAnalyticsForTesting();
          resetLogSinkForTesting();
          resetMetricLineSinkForTesting();
          client.close();
          closeActionAdmissionRedis();
        }
      },
    );
  });
}

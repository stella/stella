import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { ScopedDb } from "@/api/db/safe-db";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { buildMcpContextFromChat } from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import { executeRegistryRead } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { runRegistryWriteTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-write-tool";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  getPublicReadSignal,
  getPublicReadStatementTimeoutMs,
} from "@/api/lib/legal-search/public-read-timeout-context";
import { remainingRequestBudgetMs } from "@/api/lib/load/request-latency-budget";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { concurrencyBusyError } from "@/api/lib/rate-limit/concurrency-lease";
import type { withMcpPublicReadAdmission } from "@/api/lib/rate-limit/mcp-public-read-admission";
import { runToolHandlerCall } from "@/api/mcp/tool-handler-call";
import { mcpToolLatencyBudgetMs } from "@/api/mcp/tool-latency-budgets";
import type { McpToolHandler } from "@/api/mcp/tool-types";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

/** A database the injected handler never reads. */
const unreadDb: ScopedDb = async (run) => await run(transactionDouble({}));

/** What a handler saw of the call it ran in. */
type SeenCall = {
  leftMs: number | undefined;
  statementBudgetMs: number | undefined;
  slotSignal: AbortSignal | undefined;
};

const chatContext = (admitPublicRead: typeof withMcpPublicReadAdmission) =>
  buildMcpContextFromChat({
    memberRole: sessionMemberRole("owner"),
    organizationId: toSafeId<"organization">("org_1"),
    safeDb: toSafeDbMock(unreadDb),
    scopedDb: unreadDb,
    toolWorkspaceIds: resolveToolWorkspaceIds({
      accessibleWorkspaceIds: [],
      pinnedIds: [],
    }),
    workspaceStatusById: new Map(),
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
    testDependencies: { admitPublicRead },
  });

describe("every entry point runs a public-corpus tool in its call envelope", () => {
  test.each([
    { toolName: "search_case_law", args: { query: "výpověď" } },
    { toolName: "search_legislation", args: { query: "výpověď" } },
  ] as const)(
    "Chat and a Chat MCP App ask for a slot for $toolName inside its budget",
    async ({ toolName, args }) => {
      const asked: (number | undefined)[] = [];
      const admitPublicRead: typeof withMcpPublicReadAdmission = async () => {
        asked.push(remainingRequestBudgetMs());
        return await Promise.resolve(Result.err(concurrencyBusyError(700)));
      };
      const handler: McpToolHandler = () =>
        panic("A refused read must not run");
      const outcome = await executeRegistryRead({
        toolName,
        args,
        context: chatContext(admitPublicRead),
        handler,
      });
      expect(outcome).toMatchObject({
        type: "answered",
        result: {
          status: "error",
          error: { code: "action_concurrency_busy", retryable: true },
        },
      });
      const budgetMs = mcpToolLatencyBudgetMs(toolName);
      expect(asked).toHaveLength(1);
      expect(asked.at(0)).toBeLessThanOrEqual(budgetMs);
      expect(asked.at(0)).toBeGreaterThan(budgetMs - 1000);
    },
  );
});

test("a Chat write to the public corpus asks for a slot inside its budget", async () => {
  const toolName = "create_reader_annotation";
  const asked: (number | undefined)[] = [];
  const admitPublicRead: typeof withMcpPublicReadAdmission = async () => {
    asked.push(remainingRequestBudgetMs());
    return await Promise.resolve(Result.err(concurrencyBusyError(700)));
  };
  const outcome = await runRegistryWriteTool(
    {
      toolName,
      args: {
        target_type: "decision",
        target_id: "7a0c1e2f-3b4d-4c5e-8f6a-7b8c9d0e1f01",
        mark: { kind: "highlight" },
        passages: [{ quote: "výpověď" }],
      },
      context: chatContext(admitPublicRead),
      refRegistry: createChatRefRegistry(),
    },
    { isMcpToolFeatureEnabled: () => true },
  );
  expect(Result.isError(outcome)).toBe(true);
  const budgetMs = mcpToolLatencyBudgetMs(toolName);
  expect(asked).toHaveLength(1);
  expect(asked.at(0)).toBeLessThanOrEqual(budgetMs);
  expect(asked.at(0)).toBeGreaterThan(budgetMs - 1000);
});

describe("the call envelope", () => {
  const caller = {
    organizationId: toSafeId<"organization">("org_1"),
    userId: toSafeId<"user">("user_1"),
  };

  test("runs a public-corpus tool inside its budget, under a slot, in a scope that ends with it", async () => {
    const slot = new AbortController();
    let admissions = 0;
    const seen: SeenCall[] = [];
    const answered = await runToolHandlerCall({
      toolName: "search_legislation",
      caller,
      signal: undefined,
      admit: async ({ run, onWaited }) => {
        admissions += 1;
        onWaited?.(3000);
        return Result.ok({ status: "leased", value: await run(slot.signal) });
      },
      run: async () => {
        seen.push({
          leftMs: remainingRequestBudgetMs(),
          statementBudgetMs: getPublicReadStatementTimeoutMs(),
          slotSignal: getPublicReadSignal(),
        });
        return await Promise.resolve("page");
      },
      failed: () => panic("An admitted call does not fail"),
    });
    expect(answered).toBe("page");
    expect(admissions).toBe(1);
    const budgetMs = mcpToolLatencyBudgetMs("search_legislation");
    expect(seen.at(0)?.leftMs).toBeGreaterThan(budgetMs + 2000);
    expect(seen.at(0)?.statementBudgetMs).toBeDefined();
    expect(seen.at(0)?.slotSignal?.aborted).toBe(false);
    slot.abort(new Error("Slot lost"));
    expect(seen.at(0)?.slotSignal?.aborted).toBe(true);
  });

  test("takes one slot for a call already inside the envelope", async () => {
    let admissions = 0;
    const call = async (run: () => Promise<string>) =>
      await runToolHandlerCall({
        toolName: "search_legislation",
        caller,
        signal: undefined,
        admit: async ({ run: admitted }) => {
          admissions += 1;
          return Result.ok({
            status: "leased",
            value: await admitted(new AbortController().signal),
          });
        },
        run,
        failed: () => panic("An admitted call does not fail"),
      });
    const page = async () => await Promise.resolve("page");
    expect(await call(async () => await call(page))).toBe("page");
    expect(admissions).toBe(1);
    expect(await call(page)).toBe("page");
    expect(admissions).toBe(2);
  });

  test("runs any other tool as it is", async () => {
    const seen: SeenCall[] = [];
    const answered = await runToolHandlerCall({
      toolName: "list_matters",
      caller,
      signal: undefined,
      admit: async () => panic("Only a public-corpus tool takes a slot"),
      run: async () => {
        seen.push({
          leftMs: remainingRequestBudgetMs(),
          statementBudgetMs: getPublicReadStatementTimeoutMs(),
          slotSignal: getPublicReadSignal(),
        });
        return await Promise.resolve("matters");
      },
      failed: () => panic("A call outside the envelope does not fail"),
    });
    expect(answered).toBe("matters");
    expect(seen).toEqual([
      {
        leftMs: undefined,
        statementBudgetMs: undefined,
        slotSignal: undefined,
      },
    ]);
  });
});

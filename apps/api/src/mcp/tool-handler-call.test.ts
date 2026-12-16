import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import type { ScopedDb } from "@/api/db/safe-db";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { buildMcpContextFromChat } from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import { executeRegistryRead } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { toSafeId } from "@/api/lib/branded-types";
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
      admit: async ({ run }) => {
        admissions += 1;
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
    });
    expect(answered).toEqual(Result.ok("page"));
    expect(admissions).toBe(1);
    const budgetMs = mcpToolLatencyBudgetMs("search_legislation");
    expect(seen.at(0)?.leftMs).toBeGreaterThan(budgetMs - 1000);
    expect(seen.at(0)?.statementBudgetMs).toBeDefined();
    expect(seen.at(0)?.slotSignal?.aborted).toBe(false);
    slot.abort(new Error("Slot lost"));
    expect(seen.at(0)?.slotSignal?.aborted).toBe(true);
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
    });
    expect(answered).toEqual(Result.ok("matters"));
    expect(seen).toEqual([
      {
        leftMs: undefined,
        statementBudgetMs: undefined,
        slotSignal: undefined,
      },
    ]);
  });
});

const API_SRC = path.resolve(import.meta.dirname, "..");

/**
 * The calls that run a registry tool's handler, by file. Each of these files
 * runs it through `runToolHandlerCall`; a new one must too before it is
 * listed here.
 */
const HANDLER_CALL_SITES = {
  "mcp/tools.ts": "getStaticMcpToolHandler(",
  "handlers/chat/tools/registry-adapter/run-registry-tool.ts":
    "REGISTRY_READ_TOOL_HANDLERS[toolName](",
} as const;

test("every file that runs a registry tool handler runs it in the call envelope", () => {
  const listed = Object.entries(HANDLER_CALL_SITES);
  const sources = new Bun.Glob("**/*.ts").scanSync({ cwd: API_SRC });
  const callers = [...sources]
    .filter(
      (file) =>
        !file.endsWith(".test.ts") &&
        !file.includes("type-test") &&
        !file.startsWith("tests/") &&
        file !== "mcp/static-tool-definitions.ts",
    )
    .filter((file) => {
      const source = readFileSync(path.join(API_SRC, file), "utf-8");
      return (
        source.includes("getStaticMcpToolHandler(") ||
        /REGISTRY_READ_TOOL_HANDLERS\[[^\]]+\]\(/u.test(source)
      );
    })
    .toSorted();
  expect(callers).toEqual(listed.map(([file]) => file).toSorted());
  for (const [file, call] of listed) {
    const source = readFileSync(path.join(API_SRC, file), "utf-8");
    expect(source).toContain(call);
    expect(source).toContain("runToolHandlerCall(");
  }
});

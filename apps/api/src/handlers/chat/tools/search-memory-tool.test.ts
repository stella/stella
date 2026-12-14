import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { SafeDb } from "@/api/db/safe-db";
import {
  createSearchMemoryTool,
  SEARCH_MEMORY_TOOL_NAME,
} from "@/api/handlers/chat/tools/search-memory-tool";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { brandPersistedWorkspaceId } from "@/api/lib/safe-id-boundaries";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const ORGANIZATION_ID = toSafeId<"organization">(
  "00000000-0000-4000-8000-000000000001",
);
const USER_ID = toSafeId<"user">("00000000-0000-4000-8000-000000000002");
const MATTER_ID = brandPersistedWorkspaceId(
  "01a0df7d-c93a-7105-99f9-c66cf1b14d01",
);

const enabledDecision = {
  status: "enabled",
  featureId: AI_MEMORY_FEATURE_ID,
  definition: FEATURE_REGISTRY[AI_MEMORY_FEATURE_ID],
  reason: "granted",
} as const;

const disabledDecision = {
  status: "disabled",
  featureId: AI_MEMORY_FEATURE_ID,
  definition: FEATURE_REGISTRY[AI_MEMORY_FEATURE_ID],
  reason: "not_invited",
} as const;

const runSearchMemory = async (
  tool: ReturnType<typeof createSearchMemoryTool>,
  input: {
    query: string;
    scope?: "organization" | "user" | "workspace";
    includeArchived?: boolean;
    limit?: number;
  },
) => {
  if (!tool.execute) {
    throw new Error("Expected execute handler on search-memory tool");
  }
  return await tool.execute(input);
};

describe(SEARCH_MEMORY_TOOL_NAME, () => {
  test("rejects blank queries as invalid input without touching the database", async () => {
    let calls = 0;
    const safeDb = asTestRaw<SafeDb>(async () => {
      calls += 1;
      return Result.ok(enabledDecision);
    });
    const tool = createSearchMemoryTool({
      contextMatterIds: [],
      contextMode: "private",
      organizationId: ORGANIZATION_ID,
      refRegistry: createChatRefRegistry(),
      safeDb,
      userId: USER_ID,
      workspaceId: null,
    });

    expect(
      await rejectionOf(runSearchMemory(tool, { query: "   " })),
    ).toMatchObject({
      _tag: ChatToolError.prototype._tag,
      kind: "invalid-input",
    });
    expect(calls).toBe(0);
  });

  test("refuses search when memory feature access is disabled", async () => {
    const safeDb = asTestRaw<SafeDb>(async () => Result.ok(disabledDecision));
    const tool = createSearchMemoryTool({
      contextMatterIds: [],
      contextMode: "private",
      organizationId: ORGANIZATION_ID,
      refRegistry: createChatRefRegistry(),
      safeDb,
      userId: USER_ID,
      workspaceId: null,
    });

    expect(
      await rejectionOf(runSearchMemory(tool, { query: "OSCOLA" })),
    ).toMatchObject({
      _tag: ChatToolError.prototype._tag,
      kind: "unavailable",
    });
  });

  test("sanitizes hits, mints matterRef, and never returns suggested rows", async () => {
    const refRegistry = createChatRefRegistry();
    const expectedMatterRef = refRegistry.toMatterRef(MATTER_ID);
    const updatedAt = new Date("2026-12-14T12:00:00.000Z");

    let callIndex = 0;
    const safeDb = asTestRaw<SafeDb>(async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return Result.ok(enabledDecision);
      }
      return Result.ok([
        {
          id: toSafeId<"aiMemory">("mem_1"),
          scope: "workspace" as const,
          kind: "fact" as const,
          status: "active" as const,
          pinned: true,
          workspaceId: MATTER_ID,
          content: "Client prefers\nOSCOLA\u0000 citations.",
          updatedAt,
        },
        {
          id: toSafeId<"aiMemory">("mem_suggested"),
          scope: "user" as const,
          kind: "preference" as const,
          status: "suggested" as const,
          pinned: false,
          workspaceId: null,
          content: "Unapproved draft should never surface.",
          updatedAt,
        },
      ]);
    });

    const tool = createSearchMemoryTool({
      contextMatterIds: [],
      contextMode: "private",
      organizationId: ORGANIZATION_ID,
      refRegistry,
      safeDb,
      userId: USER_ID,
      workspaceId: MATTER_ID,
    });

    const result = await runSearchMemory(tool, { query: " OSCOLA " });
    expect(result).toEqual({
      query: "OSCOLA",
      results: [
        {
          memoryId: "mem_1",
          scope: "workspace",
          kind: "fact",
          status: "active",
          pinned: true,
          matterRef: expectedMatterRef,
          content: "Client prefers OSCOLA citations.",
          updatedAt: updatedAt.toISOString(),
        },
      ],
    });
  });
});

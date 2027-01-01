import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { buildChatDirectReadTools } from "@/api/handlers/chat/tools/registry-read-tools";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
  SEARCH_MEMORY_TOOL_NAME,
} from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedWorkspaceId } from "@/api/lib/safe-id-boundaries";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const ORGANIZATION_ID = toSafeId<"organization">(
  "00000000-0000-4000-8000-000000000001",
);
const USER_ID = toSafeId<"user">("00000000-0000-4000-8000-000000000002");
const MATTER_ID = brandPersistedWorkspaceId(
  "01a0df7d-c93a-7105-99f9-c66cf1b14d01",
);
const UNSHOWN_MATTER_ID = brandPersistedWorkspaceId(
  "01a0df7d-c93a-7105-99f9-c66cf1b14d02",
);

const snapshot = createFeatureAccessSnapshot({
  organizationId: ORGANIZATION_ID,
  userId: USER_ID,
  decisions: new Map([
    [
      AI_MEMORY_FEATURE_ID,
      decideFeatureAccess({
        registry: FEATURE_REGISTRY,
        featureId: AI_MEMORY_FEATURE_ID,
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        membership: true,
        deploymentEnabled: true,
        user: { email: "member@example.test", emailVerified: true },
        grants: {},
      }),
    ],
  ]),
});

const unusedScopedDb: ScopedDb = async () =>
  panic("Memory search reads through its safe handle");

type SearchOptions = {
  refRegistry?: ReturnType<typeof createChatRefRegistry>;
  safeDb: SafeDb;
};

/** Runs the search the way a cloud chat does, over the given database. */
const searchMemory = async (
  input: { query: string },
  { refRegistry = createChatRefRegistry(), safeDb }: SearchOptions,
) => {
  const matters = [{ id: MATTER_ID, status: "active" as const }];
  const tools = buildChatDirectReadTools({
    chatTurn: {
      type: "chat",
      contextMode: "private",
      matterIds: [MATTER_ID],
      memoryOrigin: null,
      readMatters: refRegistry.readMatters,
    },
    featureAccessSnapshot: snapshot,
    memberRole: sessionMemberRole("member"),
    organizationId: ORGANIZATION_ID,
    refRegistry,
    resolveCurrentExecutionContext: async () =>
      await Promise.resolve(
        Result.ok({
          accessibleWorkspaces: matters,
          billingAccess: false,
          featureAccessSnapshot: snapshot,
          pinServerValidatedWorkspaceId: () => true,
          role: "member",
          safeDb,
          scopedDb: unusedScopedDb,
          userEmail: "member@example.test",
        }),
      ),
    safeDb,
    scopedDb: unusedScopedDb,
    toolDefectMemo: createChatToolDefectMemo(),
    toolNames: [SEARCH_MEMORY_TOOL_NAME],
    toolWorkspaceIds: resolveToolWorkspaceIds({
      accessibleWorkspaceIds: [MATTER_ID],
      pinnedIds: [],
    }),
    userEmail: "member@example.test",
    userId: USER_ID,
    workspaceStatusById: new Map(matters.map(({ id, status }) => [id, status])),
  });
  const execute =
    tools[SEARCH_MEMORY_TOOL_NAME]?.execute ??
    expect.unreachable("The chat offers no memory search");
  const output: unknown = await execute(input);
  return output;
};

describe(SEARCH_MEMORY_TOOL_NAME, () => {
  test("rejects blank queries as invalid input without touching the database", async () => {
    let calls = 0;
    const safeDb = asTestRaw<SafeDb>(async () => {
      calls += 1;
      return Result.ok({ enabled: true, inAnswers: true });
    });

    expect(
      await rejectionOf(searchMemory({ query: "   " }, { safeDb })),
    ).toMatchObject({
      _tag: "ChatToolError",
      kind: "invalid-input",
    });
    expect(calls).toBe(0);
  });

  test("refuses search when memory feature access is disabled", async () => {
    const safeDb = asTestRaw<SafeDb>(async () =>
      Result.ok({ enabled: false, inAnswers: true }),
    );

    expect(
      await rejectionOf(searchMemory({ query: "OSCOLA" }, { safeDb })),
    ).toMatchObject({
      _tag: "ChatToolError",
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
        return Result.ok({ enabled: true, inAnswers: true });
      }
      return Result.ok([
        {
          id: toSafeId<"aiMemory">("mem_1"),
          scope: "workspace" as const,
          kind: "fact" as const,
          status: "active" as const,
          pinned: true,
          workspaceId: MATTER_ID,
          sourceDataWorkspaceIds: [],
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
          sourceDataWorkspaceIds: [],
          content: "Unapproved draft should never surface.",
          updatedAt,
        },
      ]);
    });

    const result = await searchMemory(
      { query: " OSCOLA " },
      { refRegistry, safeDb },
    );
    expect(result).toEqual({
      query: "OSCOLA",
      results: [
        {
          memoryId: "mem_1",
          scope: "matter",
          kind: "fact",
          status: "active",
          pinned: true,
          matterRef: expectedMatterRef,
          content: "Client prefers OSCOLA citations.",
          updatedAt: updatedAt.toISOString(),
        },
      ],
      nextCursor: null,
    });
  });

  test("counts the matters its hits were drawn from as read", async () => {
    const refRegistry = createChatRefRegistry();
    let callIndex = 0;
    const safeDb = asTestRaw<SafeDb>(async () => {
      callIndex += 1;
      return callIndex === 1
        ? Result.ok({ enabled: true, inAnswers: true })
        : Result.ok([
            {
              id: toSafeId<"aiMemory">("mem_1"),
              scope: "user" as const,
              kind: "preference" as const,
              status: "active" as const,
              pinned: false,
              workspaceId: null,
              sourceDataWorkspaceIds: [MATTER_ID],
              content: "Use OSCOLA for the lease.",
              updatedAt: new Date("2026-12-14T12:00:00.000Z"),
            },
            {
              id: toSafeId<"aiMemory">("mem_empty"),
              scope: "user" as const,
              kind: "preference" as const,
              status: "active" as const,
              pinned: false,
              workspaceId: null,
              sourceDataWorkspaceIds: [UNSHOWN_MATTER_ID],
              content: "\u0000 \n",
              updatedAt: new Date("2026-12-14T12:00:00.000Z"),
            },
          ]);
    });

    await searchMemory({ query: "OSCOLA" }, { refRegistry, safeDb });
    expect(refRegistry.getReadWorkspaceIds()).toEqual([MATTER_ID]);
  });

  test("shortens long text without leaving half a link", async () => {
    let callIndex = 0;
    const safeDb = asTestRaw<SafeDb>(async () => {
      callIndex += 1;
      return callIndex === 1
        ? Result.ok({ enabled: true, inAnswers: true })
        : Result.ok([
            {
              id: toSafeId<"aiMemory">("mem_1"),
              scope: "user" as const,
              kind: "preference" as const,
              status: "active" as const,
              pinned: false,
              workspaceId: null,
              sourceDataWorkspaceIds: [],
              content: `${"a".repeat(980)} [matter](/workspaces/${MATTER_ID}) tail`,
              updatedAt: new Date("2026-12-14T12:00:00.000Z"),
            },
          ]);
    });
    expect(await searchMemory({ query: "matter" }, { safeDb })).toMatchObject({
      results: [{ content: `${"a".repeat(980)} …` }],
    });
  });
});

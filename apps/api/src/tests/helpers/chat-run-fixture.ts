import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { DESKTOP_RUNNER_PROTOCOL } from "@stll/api-contract/desktop-runner";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";

import {
  chatMessages,
  chatThreads,
  chatTurns,
  desktopRunnerCommands,
  desktopRunnerRuns,
  desktopRunners,
} from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { DesktopRunnerDb, RunOwner } from "@/api/lib/desktop-runner/store";
import {
  approveToolGrant,
  recordAskedCall,
} from "@/api/lib/desktop-runner/tool-grants";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const SEEN = new Date("2026-01-01T00:00:00.000Z");
const FAR = new Date("2099-01-01T00:00:00.000Z");
const DEVICE_JKT = "jkt";

/** A connected computer of the member, for `seedChatRun`. */
export const seedComputer = async (
  db: TestDatabase,
  { desktopId, owner }: { desktopId: string; owner: RunOwner },
) => {
  await db.insert(desktopRunners).values({
    userId: owner.userId,
    organizationId: owner.organizationId,
    desktopId,
    deviceJkt: DEVICE_JKT,
    keyId: "key",
    sessionId: Bun.randomUUIDv7(),
    instanceId: "api-elsewhere",
    connection: "connected",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [],
    connectedAt: SEEN,
    lastSeenAt: SEEN,
  });
};

type SeedChatRunOptions = {
  approvals?: DesktopRunnerApprovalMode;
  contextMatterIds?: SafeId<"workspace">[];
  desktopId: string;
  /** The chat's own matter. */
  matterId?: SafeId<"workspace"> | null;
  owner: RunOwner;
  state?: "running" | "lost";
  /** The matters the run's token reaches. */
  tokenMatterIds: SafeId<"workspace">[];
};

/** A chat of the member whose turn runs on the computer `desktopId`. */
export const seedChatRun = async (
  db: TestDatabase,
  {
    approvals = "ask",
    contextMatterIds = [],
    desktopId,
    matterId = null,
    owner: { organizationId, userId },
    state = "running",
    tokenMatterIds,
  }: SeedChatRunOptions,
) => {
  const threadId = createSafeId<"chatThread">();
  const turnId = createSafeId<"chatTurn">();
  const userMessageId = createSafeId<"chatMessage">();
  const runId = Bun.randomUUIDv7();
  await db.insert(chatThreads).values({
    id: threadId,
    contextMatterIds,
    organizationId,
    title: "Memo",
    userId,
    workspaceId: matterId,
  });
  await db.insert(chatMessages).values({
    id: userMessageId,
    threadId,
    userId,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: "Hello" }],
    }),
  });
  await db.insert(chatTurns).values({
    id: turnId,
    organizationId,
    userId,
    threadId,
    userMessageId,
    status: "running",
    executionId: Bun.randomUUIDv7(),
    leaseExpiresAt: FAR,
  });
  await db.insert(desktopRunnerRuns).values({
    runId,
    chatTurnId: turnId,
    userId,
    organizationId,
    desktopId,
    deviceJkt: DEVICE_JKT,
    harness: "codex",
    harnessVersion: "1.0.0",
    workspaceIds: tokenMatterIds,
    state,
    leaseExpiresAt: FAR,
    chatThreadId: threadId,
  });
  await db.insert(desktopRunnerCommands).values({
    runId,
    kind: "run.start",
    commandKey: runId,
    payload: { policy: { approvals } },
  });
  return { runId, threadId, userMessageId };
};

/** The member approves a card that showed this call; the request it was. */
export const approveRunCall = async (
  testDb: TestDatabase,
  {
    runId,
    shownArguments,
    toolName,
  }: { runId: string; shownArguments: unknown; toolName: string },
) => {
  // SAFETY: the test database exposes the same Drizzle query and transaction
  // APIs as the owner connection the runner runs on.
  const db = asTestRaw<DesktopRunnerDb>(testDb);
  const requestId = Bun.randomUUIDv7();
  const run =
    (
      await db
        .select({ organizationId: desktopRunnerRuns.organizationId })
        .from(desktopRunnerRuns)
        .where(eq(desktopRunnerRuns.runId, runId))
    ).at(0) ?? panic("The run to approve a call of is not stored");
  await recordAskedCall(db, {
    organizationId: run.organizationId,
    runId,
    requestId,
    call: { toolName, shownArguments },
    askedHash: null,
  });
  await approveToolGrant(db, { runId, requestId });
  return requestId;
};

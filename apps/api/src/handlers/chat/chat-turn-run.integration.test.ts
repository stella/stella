import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatThreads, chatTurns } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { processChatTurnOwnership } from "@/api/handlers/chat/chat-turn-run";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// A turn's run owns the turn once the send hands its response back. The
// harness tears every request down at that moment: its signal aborts and any
// later read of it is a `chat.run.outlives-request` finding. Here nobody reads
// the response until the turn has settled, so the run can only have finished
// on its own.

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

describe("a turn's run", () => {
  test("runs an approved call to completion after its request is torn down, with nobody reading", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    try {
      const runId = `run-${Bun.randomUUIDv7()}`;
      harness.script(threadId, [
        {
          arguments: approvalToolArguments("NDA"),
          toolCallId: "call-NDA",
          toolName: APPROVAL_TOOL_NAME,
          type: "tool-call",
        },
      ]);
      expect(
        await harness.send(
          harness.sendContext({
            message: {
              id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
              parts: [{ content: "Delete the NDA", type: "text" }],
              role: "user",
            },
            runId,
            threadId,
          }),
          { readAfterSettling: true },
        ),
      ).toEqual({ status: "streamed" });
      const pending = await harness.lastAssistant(threadId);

      harness.script(threadId, [
        { finishReason: "stop", text: "Deleted.", type: "text" },
      ]);
      expect(
        await harness.send(
          harness.approveContext({
            call: pendingApprovalCallOf(pending.parts),
            interruptedRunId: runId,
            messageId: pending.id,
            parts: pending.parts,
            threadId,
          }),
          { readAfterSettling: true },
        ),
      ).toEqual({ status: "streamed" });

      // The approved call ran once, inside the run, and the turn completed
      // with its answer stored.
      expect(harness.executions).toEqual(["NDA"]);
      expect(
        await testDb
          .select({ status: chatTurns.status })
          .from(chatTurns)
          .where(eq(chatTurns.threadId, threadId)),
      ).toEqual([{ status: "completed" }]);
      expect(
        (await harness.lastAssistant(threadId)).parts.find(
          (part) => part.type === "text" && part.content === "Deleted.",
        ),
      ).toBeDefined();
    } finally {
      await harness.close();
    }
  });

  test("is over once the harness that crashed its request closes, with nothing left reading its turn", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    let executionId: string | null = null;
    try {
      const client = await harness.openWebClient(threadId);
      harness.script(threadId, [{ type: "stall" }]);
      harness.crashDuringNextRequest(threadId);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
      await client.settle();
      client.dispose();
      // The durable page settles only once the dead owner's turn is reaped.
      expect(
        await testDb
          .select({ status: chatTurns.status })
          .from(chatTurns)
          .where(eq(chatTurns.threadId, threadId)),
      ).toEqual([{ status: "interrupted" }]);
      executionId =
        harness.crashedExecutionOf(threadId) ??
        panic("Expected the crashed request's turn");
      // The reaper settles the row, but the crashed process's run lives on in
      // this one, stalled on its model, until the harness closes.
      expect(processChatTurnOwnership.run(executionId)).toBeDefined();
    } finally {
      await harness.close();
    }
    expect(processChatTurnOwnership.run(executionId)).toBeUndefined();
    expect(
      await testDb
        .select({ status: chatTurns.status })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId)),
    ).toEqual([{ status: "interrupted" }]);
  });

  test("records no defect when given up after another owner took its turn over", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    const logger = installRecordingLogger();
    const analytics = installRecordingAnalytics();
    try {
      const client = await harness.openWebClient(threadId);
      harness.script(threadId, [{ type: "stall" }]);
      harness.crashDuringNextRequest(threadId);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
      await client.settle();
      client.dispose();
      // The reaper takes over the turn the crashed request's run still holds
      // in this process, and settles it.
      await harness.reapOwnerlessTurns();
      const reaped = await testDb
        .select({
          interruptionReason: chatTurns.interruptionReason,
          status: chatTurns.status,
        })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId));
      expect(reaped).toEqual([
        { interruptionReason: "owner-lost", status: "interrupted" },
      ]);
    } finally {
      // The stale run meets the ownership fence while it is given up.
      await harness.close();
      logger.restore();
      analytics.restore();
    }

    expect(
      await testDb
        .select({
          interruptionReason: chatTurns.interruptionReason,
          status: chatTurns.status,
        })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId)),
    ).toEqual([{ interruptionReason: "owner-lost", status: "interrupted" }]);
    expect(logger.at("ERROR")).toEqual([]);
    expect(analytics.exceptions()).toEqual([]);
  });
});

describe("a turn whose model fails to resolve", () => {
  // The turn's request opens before its model resolves, so a model that
  // fails to resolve still ends it: failed, once, outside any run.
  test("ends the turn's request failed once", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({
        testState,
        // The model seam fails while it resolves the turn's model.
        textAdapterFactory: () => panic("The chat model is unavailable"),
      }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    const analytics = installRecordingAnalytics();
    try {
      await harness.send(
        harness.sendContext({
          message: {
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            parts: [{ content: "Draft the NDA", type: "text" }],
            role: "user",
          },
          runId: `run-${Bun.randomUUIDv7()}`,
          threadId,
        }),
        { readAfterSettling: true },
      );
    } finally {
      await harness.close();
      analytics.restore();
    }

    expect(
      analytics.events.flatMap((event) =>
        event.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
          ? [event.properties.failure_origin]
          : [],
      ),
    ).toEqual(["outside_run"]);
  });
});

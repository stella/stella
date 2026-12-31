import { EventType, memoryStream } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { CHAT_RUN_TARGET_KIND } from "@stll/api-contract/chat-run-target";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import type { ScopedDb } from "@/api/db/safe-db";
import { chatMessages, chatThreads, chatTurns } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/rate-limit/action-admission";
import type { AdmittedActionIdentity } from "@/api/lib/rate-limit/action-kinds";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { replacedMessageContent } from "@/api/tests/helpers/replaced-message-content";
import { HELD_TEST_STREAM_BINDING } from "@/api/tests/helpers/sse-stream-binding";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

import {
  chatMessageContentFromMessage,
  toPersistableChatMessage,
} from "./chat-message-parts";
import { ResumedAnswers } from "./resumed-answers";
import { ChatSendLifecycle } from "./send-message";
import { createLazyExternalMcpToolsLoader } from "./tools/external-mcp-tools";

describe("send lifecycle checkpoint indexing", () => {
  test("replays retain their turn/run identity and a fresh turn can reuse an old run id", async () => {
    const identities: string[] = [];
    for (const turn of ["turn-a", "turn-b"]) {
      const db = createScopedDbMock({});
      const lifecycle = new ChatSendLifecycle({
        senderRole: "member",
        resumedAnswers: new ResumedAnswers({ headers: {} }),
        organizationId: toSafeId<"organization">("organization_lifecycle"),
        mode: "raw",
        flushSearchRepairs: async () => undefined,
        startAdmission: async (options) => {
          expect(options.mode).toBe("concurrency-only");
          return Result.ok({
            signal: new AbortController().signal,
            release: async () => undefined,
            modelAdmission: testModelAdmission(options.organizationId),
            reservePeriod: async (
              identity: AdmittedActionIdentity,
              organizationStateDb?: ScopedDb,
            ) => {
              expect(organizationStateDb).toBe(db.scopedDb);
              expect(identity.actionKind).toBe("chat.send");
              identities.push(identity.logicalPhaseId);
              return Result.ok(undefined);
            },
          });
        },
        externalMcpToolsLoader: createLazyExternalMcpToolsLoader(async () => {
          throw new ActionAdmissionError({
            message: "Connector discovery was not expected",
            reason: "lease_lost",
          });
        }),
        recordAuditEvent: async () => undefined,
        rollbackSideEffects: async () => Result.ok(undefined),
        safeDb: db.safeDb,
        scopedDb: db.scopedDb,
        threadId: toSafeId<"chatThread">("same-thread"),
        userId: toSafeId<"user">("phase_user"),
        workspaceId: null,
      });
      expect(
        Result.isOk(
          await lifecycle.admitExecution({
            organizationId: toSafeId<"organization">("phase_org"),
            checkpoint: undefined,
          }),
        ),
      ).toBe(true);
      const viewer = new AbortController();
      viewer.abort();
      expect(lifecycle.isClientConnectionAborted(viewer.signal)).toBe(true);
      lifecycle.claimTurn(
        { id: toSafeId<"chatTurn">(turn), executionId: turn },
        undefined,
        undefined,
      );
      expect(lifecycle.isClientConnectionAborted(viewer.signal)).toBe(false);
      for (const runId of [
        "initial",
        "initial",
        "regeneration",
        "approved-child",
      ]) {
        const outcome = await lifecycle.reserveExecutionPeriod(runId);
        expect(Result.isOk(outcome)).toBe(true);
      }
      const run = lifecycle.startRun(undefined, CHAT_RUN_TARGET_KIND.cloud);
      expect(lifecycle.isClientConnectionAborted(viewer.signal)).toBe(false);
      const response = run.produce(
        (async function* () {
          yield {
            type: EventType.RUN_STARTED,
            runId: "matrix-run",
            threadId: "same-thread",
            timestamp: 0,
          } as const;
          await run.settle(async () => ({ type: "not-owned" }));
        })(),
        memoryStream({ runId: Bun.randomUUIDv7() }),
        HELD_TEST_STREAM_BINDING,
      );
      await response.text();
      await lifecycle.cleanup();
    }
    expect(identities.at(0)).toBe(identities.at(1));
    expect(identities.at(4)).toBe(identities.at(5));
    expect(new Set(identities).size).toBe(6);
  });

  test("uses the injected indexer when admission loss restores before and after run handoff", async () => {
    for (const phase of ["preflight", "with-run"] as const) {
      const checkpoint = toPersistableChatMessage({
        id: toSafeId<"chatMessage">("11111111-1111-4111-8111-111111111111"),
        metadata: {
          turnOutcome: {
            type: "awaiting-user",
            interaction: { type: "approval", toolCallId: "approval-1" },
          },
        },
        parts: [
          {
            type: "tool-call",
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
            id: "approval-1",
            name: "web_search",
            arguments: "{}",
            approval: {
              id: engineApprovalId("approval-1"),
              needsApproval: true,
            },
            state: "approval-requested",
          },
        ],
        role: "assistant",
      });
      const writtenMessages: Record<string, unknown>[] = [];
      const writtenTurns: Record<string, unknown>[] = [];
      const db = createScopedDbMock({
        // The settlement locks the thread it writes under.
        select: () => ({
          from: (table: unknown) =>
            createSelectQueryMock(
              table === chatThreads ? [{ id: "thread_lifecycle" }] : [],
            ).from(),
        }),
        query: {
          chatThreadCompactions: {
            findFirst: async () => await Promise.resolve(null),
          },
        },
        insert: () => ({ values: async () => undefined }),
        update: (table: unknown) => ({
          set: (values: Record<string, unknown>) => ({
            where: () => {
              if (table === chatMessages) {
                writtenMessages.push(values);
              }
              if (table === chatTurns) {
                writtenTurns.push(values);
              }
              return {
                returning: async () => [
                  {
                    id: "turn_lifecycle",
                    organizationId: "organization_lifecycle",
                    runId: null,
                    userId: "user_lifecycle",
                  },
                ],
              };
            },
          }),
        }),
      });
      const admission = new AbortController();
      const indexedThreads: string[] = [];
      const threadId = toSafeId<"chatThread">("thread_lifecycle");
      const lifecycle = new ChatSendLifecycle({
        senderRole: "member",
        resumedAnswers: new ResumedAnswers({ headers: {} }),
        organizationId: toSafeId<"organization">("organization_lifecycle"),
        mode: "raw",
        flushSearchRepairs: async (threadIds) => {
          indexedThreads.push(...threadIds);
        },
        startAdmission: async (options) => {
          expect(options).toMatchObject({
            mode: "concurrency-only",
            actionKind: "chat.send",
          });
          return Result.ok({
            signal: admission.signal,
            modelAdmission: testModelAdmission(options.organizationId),
            reservePeriod: async (
              identity: AdmittedActionIdentity,
              organizationStateDb?: ScopedDb,
            ) => {
              expect(organizationStateDb).toBe(db.scopedDb);
              expect(identity).toEqual({
                actionKind: "chat.send",
                logicalPhaseId: JSON.stringify([
                  "turn_lifecycle",
                  "run_lifecycle",
                ]),
              });
              return Result.ok(undefined);
            },
            release: async () => undefined,
          });
        },
        externalMcpToolsLoader: createLazyExternalMcpToolsLoader(async () => {
          throw new ActionAdmissionError({
            message: "Connector discovery was not expected",
            reason: "lease_lost",
          });
        }),
        recordAuditEvent: async () => undefined,
        rollbackSideEffects: async () => Result.ok(undefined),
        safeDb: db.safeDb,
        scopedDb: db.scopedDb,
        threadId,
        userId: toSafeId<"user">("user_lifecycle"),
        workspaceId: null,
      });
      lifecycle.claimTurn(
        {
          id: toSafeId<"chatTurn">("turn_lifecycle"),
          executionId: "execution_lifecycle",
        },
        checkpoint,
        undefined,
      );
      const acquired = await lifecycle.admitExecution({
        organizationId: toSafeId<"organization">("organization_lifecycle"),
        checkpoint,
      });
      expect(Result.isOk(acquired)).toBe(true);
      expect(
        Result.isOk(await lifecycle.reserveExecutionPeriod("run_lifecycle")),
      ).toBe(true);
      const run =
        phase === "with-run"
          ? lifecycle.startRun(undefined, CHAT_RUN_TARGET_KIND.cloud)
          : undefined;
      admission.abort(
        new ActionAdmissionError({
          message: "Admission lease lost",
          reason: "lease_lost",
        }),
      );
      if (run !== undefined) {
        await run.fail("provider-error", true);
        expect(await run.settled).toBe("stored");
      }
      await lifecycle.cleanup();
      expect(indexedThreads).toEqual([threadId]);
      expect(writtenMessages).toHaveLength(1);
      expect(replacedMessageContent(writtenMessages.at(0))).toEqual(
        chatMessageContentFromMessage(checkpoint),
      );
      expect(writtenTurns).toHaveLength(1);
      expect(writtenTurns.at(0)).toMatchObject({
        status: "awaiting-user",
        failureCode: null,
        failureRetryable: null,
      });
    }
  });
});

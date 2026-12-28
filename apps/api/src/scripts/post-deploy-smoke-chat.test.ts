import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { MODEL_OVERRIDE_GROUPS } from "@stll/ai-catalog";
import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { CHAT_TOOL_DECLINED_ERROR } from "@stll/api-contract/chat-declined-call";
import { ABSENT_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import type { ApiRouteKey } from "@/api/http/api-route-types";
import { createSafeId } from "@/api/lib/branded-types";
import {
  buildDeclineBody,
  buildSmokeAIConfigBody,
  describeChatSendFailure,
  evaluateDeclinedTurn,
  evaluateFollowUpTurn,
  evaluatePendingApproval,
  evaluateTurnStream,
  parseThreadMessages,
  readTurnStream,
  runAIChatJourney,
  SMOKE_AI_MODEL_ID,
  SMOKE_APPROVAL_TOOL_NAME,
  type SmokeRequest,
  type StoredMessage,
} from "@/api/scripts/post-deploy-smoke-chat";

const sse = (...frames: object[]): string =>
  frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");

const FINISHED_STREAM = sse(
  { type: "RUN_STARTED" },
  { type: "TEXT_MESSAGE_CONTENT", delta: "ok" },
  { type: "RUN_FINISHED" },
);

const pendingCall = {
  type: "tool-call",
  id: "call-1",
  name: SMOKE_APPROVAL_TOOL_NAME,
  arguments: '{"name":"Deployment Check"}',
  state: "approval-requested",
  approval: { id: engineApprovalId("call-1"), needsApproval: true },
};

/** A declined call as the thread serves it (`declineToolCall`). */
const declinedCall = {
  ...pendingCall,
  state: "error",
  approval: {
    id: engineApprovalId("call-1"),
    needsApproval: true,
    approved: false,
  },
  output: { error: CHAT_TOOL_DECLINED_ERROR },
};

const delegationCall = {
  type: "tool-call",
  id: "call-2",
  name: "spawn_subagents",
  arguments:
    '{"subagents":[{"title":"Check reply","task":"Reply with the word OK."}]}',
  state: "complete",
  output: { results: [{ index: 0, status: "completed", result: "OK" }] },
};

const awaitingApproval = {
  turnOutcome: {
    type: "awaiting-user",
    interaction: { type: "approval", toolCallId: "call-1" },
  },
};
const completed = { turnOutcome: { type: "completed" } };

const userMessage = (id: string, text: string) => ({
  id,
  role: "user",
  parts: [{ type: "text", content: text }],
});

const storedThread = (messages: unknown[]): StoredMessage[] =>
  parseThreadMessages({ messages }) ?? panic("fixture thread must parse");

const pendingThread = () =>
  storedThread([
    userMessage("u1", "go"),
    {
      id: "a1",
      role: "assistant",
      parts: [pendingCall],
      metadata: awaitingApproval,
    },
  ]);

const pendingOf = (messages: readonly StoredMessage[]) => {
  const { pending } = evaluatePendingApproval(messages);
  return pending ?? panic("fixture thread must await approval");
};

describe("evaluateTurnStream", () => {
  test("passes a stream that finished without a run error", () => {
    expect(evaluateTurnStream("turn", FINISHED_STREAM).ok).toBe(true);
  });

  test("fails a run error even when the run later finishes", () => {
    const check = evaluateTurnStream(
      "turn",
      sse(
        { type: "RUN_ERROR", message: "provider rejected the tool schema" },
        { type: "RUN_FINISHED" },
      ),
    );
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("provider rejected the tool schema");
  });

  test("fails a malformed complete frame even when the run finishes", () => {
    const check = evaluateTurnStream(
      "turn",
      `data: {"type":"TEXT_MESSAGE_CONTENT",\n\n${sse({ type: "RUN_FINISHED" })}`,
    );
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("1 not JSON");
  });

  test("fails a frame without a type even when the run finishes", () => {
    const check = evaluateTurnStream(
      "turn",
      sse({ delta: "ok" }, { type: "RUN_FINISHED" }),
    );
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("1 without a type");
  });

  test("fails a whole stream that ends mid-frame", () => {
    const check = evaluateTurnStream(
      "turn",
      `${sse({ type: "RUN_FINISHED" })}data: {"type":"RUN_`,
    );
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("ended mid-frame");
  });

  test("fails a stream that ends before the run finishes", () => {
    expect(
      evaluateTurnStream(
        "turn",
        sse({ type: "RUN_STARTED" }, { type: "TEXT_MESSAGE_CONTENT" }),
      ).ok,
    ).toBe(false);
  });
});

describe("readTurnStream", () => {
  const streamOf = (chunks: string[]) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          for (const chunk of chunks) {
            controller.enqueue(new TextEncoder().encode(chunk));
          }
          controller.close();
        },
      }),
    );

  test("reads the whole stream", async () => {
    expect(
      await readTurnStream(streamOf(["data: 1\n\n", "data: 2\n\n"])),
    ).toEqual({
      text: "data: 1\n\ndata: 2\n\n",
    });
  });

  test("stops a stream past the byte cap", async () => {
    const result = await readTurnStream(streamOf(["x".repeat(64)]), {
      maxBytes: 16,
    });
    expect(result).toEqual({ error: "stream exceeded 16 bytes" });
  });

  test("stops a stream that does not finish in time", async () => {
    const never = new Promise<void>((_resolve) => {});
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull: async () => {
          await never;
        },
      }),
    );
    expect(
      await readTurnStream(response, {
        timeoutMs: 5, // timeout under test
      }),
    ).toEqual({
      error: "Chat stream did not finish before timeout",
    });
  });
});

describe("describeChatSendFailure", () => {
  test("reports the no-AI response as a configuration regression", () => {
    const detail = describeChatSendFailure(
      403,
      '{"message":"AI is not available for the \\"chat\\" role on this deployment."}',
    );
    expect(detail).toContain("AI smoke organization");
    expect(detail).toContain("no longer reaches chat");
  });

  test("reports any other failure with its status and body", () => {
    expect(describeChatSendFailure(500, "boom")).toBe("500 boom");
  });
});

describe("buildSmokeAIConfigBody", () => {
  test("puts the one smoke model on every role of the keyed provider", () => {
    const body = buildSmokeAIConfigBody({
      apiKey: "key",
      revision: "stored-revision",
    });
    expect(body.providers).toEqual([{ provider: "openai", apiKey: "key" }]);
    expect(Object.keys(body.overrideModels).toSorted()).toEqual(
      MODEL_OVERRIDE_GROUPS.toSorted(),
    );
    for (const selection of Object.values(body.overrideModels)) {
      expect(selection).toEqual({
        provider: "openai",
        modelId: SMOKE_AI_MODEL_ID,
      });
    }
  });
});

describe("evaluatePendingApproval", () => {
  test("finds the smoke tool waiting on its approval", () => {
    const { check, pending } = evaluatePendingApproval(pendingThread());
    expect(check.ok).toBe(true);
    expect(pending).toMatchObject({
      approvalId: "approval_call-1",
      callId: "call-1",
    });
  });

  test("fails when the model answered without calling the tool", () => {
    const { check, pending } = evaluatePendingApproval(
      storedThread([
        {
          id: "a1",
          role: "assistant",
          parts: [{ type: "text", content: "OK" }],
          metadata: completed,
        },
      ]),
    );
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("tool calls: none");
    expect(pending).toBeNull();
  });

  test("fails when the turn did not stop for the approval", () => {
    const { check } = evaluatePendingApproval(
      storedThread([
        {
          id: "a1",
          role: "assistant",
          parts: [pendingCall],
          metadata: completed,
        },
      ]),
    );
    expect(check.ok).toBe(false);
  });
});

describe("buildDeclineBody", () => {
  test("declines the stored call and resumes the interrupted run", () => {
    const pending = pendingOf(pendingThread());
    const body = buildDeclineBody({
      ...pending,
      interruptedRunId: "run-1",
      runId: "run-2",
      threadId: createSafeId<"chatThread">(),
    });
    const { message } = body.forwardedProps;
    expect({ ...message, id: String(message.id) }).toEqual({
      id: "a1",
      role: "assistant",
      parts: [
        {
          ...pendingCall,
          approval: {
            id: engineApprovalId("call-1"),
            needsApproval: true,
            approved: false,
          },
          state: "approval-responded",
        },
      ],
    });
    expect(body.forwardedProps).toMatchObject({
      parentRunId: "run-1",
      resume: [
        {
          interruptId: "approval_call-1",
          payload: { approved: false },
          status: "resolved",
        },
      ],
      runId: "run-2",
    });
    expect(body.data).toEqual(body.forwardedProps);
  });
});

describe("evaluateDeclinedTurn", () => {
  const settle = (assistant: object) =>
    evaluateDeclinedTurn({
      messages: storedThread([userMessage("u1", "go"), assistant]),
      pending: pendingOf(pendingThread()),
    });

  test("passes a call stored declined and a text answer", () => {
    expect(
      settle({
        id: "a1",
        role: "assistant",
        parts: [declinedCall, { type: "text", content: "OK" }],
        metadata: completed,
      }).ok,
    ).toBe(true);
  });

  test("fails a call that ran instead of staying declined", () => {
    expect(
      settle({
        id: "a1",
        role: "assistant",
        parts: [
          {
            ...pendingCall,
            state: "complete",
            approval: { ...pendingCall.approval, approved: true },
            output: {},
          },
          { type: "text", content: "OK" },
        ],
        metadata: completed,
      }).detail,
    ).toBe("declined call is complete (approved: true)");
  });

  test("fails a call stored approved rather than declined", () => {
    expect(
      settle({
        id: "a1",
        role: "assistant",
        parts: [
          {
            ...pendingCall,
            approval: { ...pendingCall.approval, approved: true },
            state: "approval-responded",
          },
          { type: "text", content: "OK" },
        ],
        metadata: completed,
      }).detail,
    ).toBe("declined call is approval-responded (approved: true)");
  });

  test("fails a declined call stored in a second shape, without its settled error", () => {
    expect(
      settle({
        id: "a1",
        role: "assistant",
        parts: [
          {
            ...pendingCall,
            approval: { ...pendingCall.approval, approved: false },
            state: "approval-responded",
          },
          { type: "text", content: "OK" },
        ],
        metadata: completed,
      }).detail,
    ).toBe("declined call is approval-responded (approved: false)");
  });

  test("fails a call still waiting on its answer", () => {
    expect(
      settle({
        id: "a1",
        role: "assistant",
        parts: [pendingCall, { type: "text", content: "OK" }],
        metadata: completed,
      }).ok,
    ).toBe(false);
  });

  test("fails when the model did not answer in text", () => {
    expect(
      settle({
        id: "a1",
        role: "assistant",
        parts: [declinedCall],
        metadata: completed,
      }).detail,
    ).toBe("the model did not answer in text after the tool");
  });

  test("fails when a new message replaced the continued one", () => {
    expect(
      settle({
        id: "a9",
        role: "assistant",
        parts: [declinedCall, { type: "text", content: "OK" }],
        metadata: completed,
      }).detail,
    ).toBe("continued message a1 is no longer stored");
  });

  test("fails when the continuation answered in a new message", () => {
    expect(
      evaluateDeclinedTurn({
        messages: storedThread([
          userMessage("u1", "go"),
          {
            id: "a1",
            role: "assistant",
            parts: [declinedCall],
            metadata: completed,
          },
          {
            id: "a2",
            role: "assistant",
            parts: [{ type: "text", content: "OK" }],
            metadata: completed,
          },
        ]),
        pending: pendingOf(pendingThread()),
      }).detail,
    ).toBe("continuation answered in a new message a2 instead of a1");
  });

  test("fails when the continuation lost the declined call", () => {
    expect(
      settle({
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", content: "OK" }],
        metadata: completed,
      }).detail,
    ).toBe("declined call call-1 is no longer stored");
  });
});

describe("evaluateFollowUpTurn", () => {
  const settled = [
    userMessage("u1", "go"),
    {
      id: "a1",
      role: "assistant",
      parts: [declinedCall, { type: "text", content: "OK" }],
      metadata: completed,
    },
  ];
  const followUp = (assistant: object) =>
    evaluateFollowUpTurn({
      messages: storedThread([
        ...settled,
        userMessage("u2", "again"),
        assistant,
      ]),
      previousAssistantId: "a1",
    });

  test("passes a delegation that ran without approval and a text answer", () => {
    expect(
      followUp({
        id: "a2",
        role: "assistant",
        parts: [delegationCall, { type: "text", content: "ok" }],
        metadata: completed,
      }).ok,
    ).toBe(true);
  });

  test("fails when the delegation stopped for an approval", () => {
    expect(
      followUp({
        id: "a2",
        role: "assistant",
        parts: [
          {
            ...delegationCall,
            state: "approval-requested",
            approval: { id: engineApprovalId("call-2"), needsApproval: true },
            output: undefined,
          },
        ],
        metadata: {
          turnOutcome: {
            type: "awaiting-user",
            interaction: { type: "approval", toolCallId: "call-2" },
          },
        },
      }).detail,
    ).toBe(
      "spawn_subagents is approval-requested, expected complete without approval",
    );
  });

  test("fails when the model answered without delegating", () => {
    expect(
      followUp({
        id: "a2",
        role: "assistant",
        parts: [{ type: "text", content: "ok" }],
        metadata: completed,
      }).detail,
    ).toBe("no spawn_subagents call (tool calls: none)");
  });

  test("fails when the subagent did not complete", () => {
    expect(
      followUp({
        id: "a2",
        role: "assistant",
        parts: [
          {
            ...delegationCall,
            output: { results: [{ index: 0, status: "failed", error: "x" }] },
          },
          { type: "text", content: "ok" },
        ],
        metadata: completed,
      }).detail,
    ).toBe("spawn_subagents output is not exactly one completed subagent");
  });

  test("fails when the call ran more than one subagent", () => {
    const done = { status: "completed", result: "OK" };
    expect(
      followUp({
        id: "a2",
        role: "assistant",
        parts: [
          {
            ...delegationCall,
            output: {
              results: [
                { index: 0, ...done },
                { index: 1, ...done },
              ],
            },
          },
          { type: "text", content: "ok" },
        ],
        metadata: completed,
      }).detail,
    ).toBe("spawn_subagents output is not exactly one completed subagent");
  });

  test("fails when no new assistant message was stored", () => {
    expect(
      evaluateFollowUpTurn({
        messages: storedThread([...settled, userMessage("u2", "again")]),
        previousAssistantId: "a1",
      }).ok,
    ).toBe(false);
  });
});

const sendBodySchema = v.object({
  forwardedProps: v.object({
    message: v.object({ role: v.string() }),
    resume: v.optional(v.array(v.unknown())),
  }),
});

const revisionBodySchema = v.object({ revision: v.string() });

/** The stored AI configuration: a write without its revision is refused. */
const createFakeAIConfig = (initial: string = ABSENT_AI_CONFIG_REVISION) => {
  let revision = initial;
  return {
    revision: () => revision,
    respond: (method: string | undefined, body: unknown): Response => {
      if (method !== "POST" && method !== "DELETE") {
        return Response.json({ revision });
      }
      const named = v.safeParse(revisionBodySchema, body);
      if (!named.success) {
        return Response.json({ code: "validation_error" }, { status: 422 });
      }
      if (named.output.revision !== revision) {
        return Response.json(
          { code: API_VERSION_CONFLICT_ERROR_CODE },
          { status: 409 },
        );
      }
      revision =
        method === "POST" ? "journey-revision" : ABSENT_AI_CONFIG_REVISION;
      return Response.json({ revision });
    },
  };
};

/**
 * A deployment that answers the journey the way a healthy API does: the first
 * send stops on the tool's approval, the decline settles the call and answers
 * in text, and the follow-up delegates without approval and answers in text.
 */
const createFakeDeployment = ({
  chatStatus = 200,
  throwOnReload = false,
}: { chatStatus?: number; throwOnReload?: boolean } = {}) => {
  const calls: string[] = [];
  const messages: object[] = [];
  const aiConfig = createFakeAIConfig("earlier-run-revision");
  const request: SmokeRequest = async (path, { body, method }) => {
    calls.push(`${method ?? "GET"} ${path}`);
    if (path === "/v1/organization-settings/ai-config") {
      return await Promise.resolve(aiConfig.respond(method, body));
    }
    if (method === "DELETE") {
      return await Promise.resolve(Response.json({}));
    }
    if (path.endsWith("/messages")) {
      if (throwOnReload) {
        throw new Error("request timed out");
      }
      return await Promise.resolve(Response.json({ messages }));
    }
    if (chatStatus !== 200) {
      return await Promise.resolve(
        Response.json(
          { message: 'AI is not available for the "chat" role.' },
          { status: chatStatus },
        ),
      );
    }
    const send = v.parse(sendBodySchema, body);
    if (send.forwardedProps.resume) {
      messages.splice(1, 1, {
        id: "a1",
        role: "assistant",
        parts: [declinedCall, { type: "text", content: "OK" }],
        metadata: completed,
      });
    } else if (messages.length === 0) {
      messages.push(userMessage("u1", "go"), {
        id: "a1",
        role: "assistant",
        parts: [pendingCall],
        metadata: awaitingApproval,
      });
    } else {
      messages.push(userMessage("u2", "again"), {
        id: "a2",
        role: "assistant",
        parts: [delegationCall, { type: "text", content: "ok" }],
        metadata: completed,
      });
    }
    return await Promise.resolve(
      new Response(FINISHED_STREAM, {
        headers: { "content-type": "text/event-stream" },
      }),
    );
  };
  const refreshSession = async (): Promise<void> => {
    calls.push("REFRESH session");
    await Promise.resolve();
  };
  return { aiConfig, calls, refreshSession, request };
};

describe("runAIChatJourney", () => {
  test("passes send, decline, text, reload, and a delegating follow-up turn", async () => {
    const deployment = createFakeDeployment();
    const checks = await runAIChatJourney({
      apiKey: "key",
      refreshSession: deployment.refreshSession,
      request: deployment.request,
    });
    expect(checks.filter(({ ok }) => !ok)).toEqual([]);
    expect(deployment.aiConfig.revision()).toBe(ABSENT_AI_CONFIG_REVISION);
    expect(checks.map(({ name }) => name)).toEqual([
      "POST /v1/organization-settings/ai-config" satisfies ApiRouteKey,
      `${"POST /v1/chat" satisfies ApiRouteKey}/ (turn 1)`,
      "turn 1 awaits tool approval",
      `${"POST /v1/chat" satisfies ApiRouteKey}/ (decline)`,
      "turn 1 settles after the decline",
      `${"POST /v1/chat" satisfies ApiRouteKey}/ (turn 2)`,
      "turn 2 delegates without approval and completes",
      `cleanup: ${"DELETE /v1/chat/threads/:threadId" satisfies ApiRouteKey}`,
      `cleanup: ${"DELETE /v1/organization-settings/ai-config" satisfies ApiRouteKey}`,
    ]);
    expect(
      deployment.calls.filter(
        (call) => call === `${"POST /v1/chat" satisfies ApiRouteKey}/`,
      ),
    ).toHaveLength(3);
    const threadDeletes = deployment.calls.filter((call) =>
      call.startsWith("DELETE /v1/chat/threads/"),
    );
    expect(threadDeletes).toHaveLength(1);
    expect(
      deployment.calls.some((call) =>
        call.startsWith(threadDeletes[0]?.replace("DELETE", "GET") ?? "-"),
      ),
    ).toBe(true);
  });

  test("fails on the no-AI response and sends nothing further", async () => {
    const deployment = createFakeDeployment({ chatStatus: 403 });
    const checks = await runAIChatJourney({
      apiKey: "key",
      refreshSession: deployment.refreshSession,
      request: deployment.request,
    });
    const turn = checks.find(
      ({ name }) =>
        name === `${"POST /v1/chat" satisfies ApiRouteKey}/ (turn 1)`,
    );
    expect(turn).toMatchObject({ ok: false });
    expect(turn?.detail).toContain("AI smoke organization");
    expect(deployment.calls).toEqual([
      "GET /v1/organization-settings/ai-config" satisfies ApiRouteKey,
      "POST /v1/organization-settings/ai-config" satisfies ApiRouteKey,
      `${"POST /v1/chat" satisfies ApiRouteKey}/`,
      "REFRESH session",
      expect.stringMatching(/^DELETE \/v1\/chat\/threads\/.+/u),
      "GET /v1/organization-settings/ai-config" satisfies ApiRouteKey,
      "DELETE /v1/organization-settings/ai-config" satisfies ApiRouteKey,
    ]);
  });

  test("still cleans up when a request throws mid-journey", async () => {
    const deployment = createFakeDeployment({ throwOnReload: true });
    const checks = await runAIChatJourney({
      apiKey: "key",
      refreshSession: deployment.refreshSession,
      request: deployment.request,
    });
    expect(checks.find(({ name }) => name === "AI chat journey")).toMatchObject(
      {
        ok: false,
        detail: "aborted: request timed out",
      },
    );
    expect(deployment.calls.slice(-4)).toEqual([
      "REFRESH session",
      expect.stringMatching(/^DELETE \/v1\/chat\/threads\/.+/u),
      "GET /v1/organization-settings/ai-config" satisfies ApiRouteKey,
      "DELETE /v1/organization-settings/ai-config" satisfies ApiRouteKey,
    ]);
  });

  test("reports a failed session refresh and still cleans up", async () => {
    const deployment = createFakeDeployment();
    const checks = await runAIChatJourney({
      apiKey: "key",
      refreshSession: async () => {
        await Promise.resolve();
        throw new Error("Could not mint a smoke session: 503");
      },
      request: deployment.request,
    });
    expect(checks.slice(-3)).toEqual([
      {
        name: "cleanup: refresh smoke session",
        ok: false,
        detail: "Could not mint a smoke session: 503",
      },
      expect.objectContaining({
        name: `cleanup: ${"DELETE /v1/chat/threads/:threadId" satisfies ApiRouteKey}`,
        ok: true,
      }),
      expect.objectContaining({
        name: `cleanup: ${"DELETE /v1/organization-settings/ai-config" satisfies ApiRouteKey}`,
        ok: true,
      }),
    ]);
  });

  test("never creates a thread when the AI config is refused", async () => {
    const calls: string[] = [];
    const aiConfig = createFakeAIConfig("earlier-run-revision");
    const checks = await runAIChatJourney({
      apiKey: "key",
      refreshSession: async () => {
        calls.push("REFRESH session");
        await Promise.resolve();
      },
      request: async (path, { body, method }) => {
        calls.push(`${method ?? "GET"} ${path}`);
        return await Promise.resolve(
          method === "POST"
            ? Response.json({ message: "invalid key" }, { status: 400 })
            : aiConfig.respond(method, body),
        );
      },
    });
    expect(checks.map(({ ok }) => ok)).toEqual([false, true]);
    expect(calls).toEqual([
      "GET /v1/organization-settings/ai-config" satisfies ApiRouteKey,
      "POST /v1/organization-settings/ai-config" satisfies ApiRouteKey,
      "REFRESH session",
      "GET /v1/organization-settings/ai-config" satisfies ApiRouteKey,
      "DELETE /v1/organization-settings/ai-config" satisfies ApiRouteKey,
    ]);
  });

  test("removes nothing when no AI configuration is stored", async () => {
    const calls: string[] = [];
    const checks = await runAIChatJourney({
      apiKey: "key",
      refreshSession: async () => await Promise.resolve(),
      request: async (path, { method }) => {
        calls.push(`${method ?? "GET"} ${path}`);
        return await Promise.resolve(
          method === "POST"
            ? Response.json({ message: "invalid key" }, { status: 400 })
            : createFakeAIConfig().respond(method, undefined),
        );
      },
    });
    expect(checks.map(({ ok }) => ok)).toEqual([false, true]);
    expect(calls.filter((call) => call.startsWith("DELETE"))).toEqual([]);
  });
});

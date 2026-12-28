import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { OPEN_CHAT_SEND_GATE } from "@/__fixtures__/chat-send-gate";
import type { ChatSendOutcome } from "@/components/chat-editor-provider";
import { ClientOperationError } from "@/lib/errors/client";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { CHAT_SEND_KEPT, CHAT_SEND_SENT } =
  await import("@/components/chat-editor-provider");
const { useQueuedChatSend } =
  await import("@/features/chat/hooks/use-queued-chat-send");
const { queueChatSend, queuedChatSendStatus } =
  await import("@/features/chat/queued-chat-sends");
const { createChatThreadId } = await import("@/lib/chat-thread-ref");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ON_COMPUTER: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

type Submit = Parameters<typeof useQueuedChatSend>[0]["submit"];

/** Two composers on one chat, or one: whichever is there sends the question. */
const mountComposers = (
  threadRef: Parameters<typeof queueChatSend>[0],
  submits: readonly Submit[],
) => {
  const failures: unknown[] = [];
  for (const submit of submits) {
    renderHook(() =>
      useQueuedChatSend({
        isPageReady: true,
        onSubmitError: (error) => {
          failures.push(error);
        },
        sendGate: OPEN_CHAT_SEND_GATE,
        submit,
        threadRef,
      }),
    );
  }
  return { failures };
};

test.each([
  { composers: 1, first: "sent" },
  { composers: 1, first: "refused" },
  { composers: 2, first: "sent" },
  { composers: 2, first: "refused" },
] as const)(
  "with $composers composer(s), a question asked while another is being sent goes once that one is $first",
  async ({ composers, first }) => {
    const threadRef = {
      scope: "global",
      threadId: createChatThreadId(),
    } as const;
    const answers = new Map<string, PromiseWithResolvers<ChatSendOutcome>>();
    const sent: string[] = [];
    const submit: Submit = async ({ prompt }) => {
      sent.push(prompt);
      const answer = Promise.withResolvers<ChatSendOutcome>();
      answers.set(prompt, answer);
      return await answer.promise;
    };
    mountComposers(
      threadRef,
      Array.from({ length: composers }, () => submit),
    );

    await act(async () => {
      queueChatSend(threadRef, "<p>First</p>");
    });
    await act(async () => {
      queueChatSend(threadRef, "<p>Second</p>");
    });
    expect(sent).toEqual(["<p>First</p>"]);

    await act(async () => {
      answers
        .get("<p>First</p>")
        ?.resolve(first === "sent" ? CHAT_SEND_SENT : CHAT_SEND_KEPT);
    });
    expect(sent).toEqual(["<p>First</p>", "<p>Second</p>"]);

    await act(async () => {
      answers.get("<p>Second</p>")?.resolve(CHAT_SEND_SENT);
    });
    expect(sent).toHaveLength(2);
    expect(queuedChatSendStatus(threadRef)).toBeUndefined();
  },
);

test("a question whose send broke off is reported, and can be asked again", async () => {
  const threadRef = {
    scope: "global",
    threadId: createChatThreadId(),
  } as const;
  const sent: string[] = [];
  const brokenOff = new ClientOperationError({
    action: "send-question",
    message: "The send broke off",
  });
  const { failures } = mountComposers(threadRef, [
    async ({ prompt }) => {
      sent.push(prompt);
      if (sent.length === 1) {
        throw brokenOff;
      }
      return await Promise.resolve(CHAT_SEND_SENT);
    },
  ]);
  const ask = async () => {
    await act(async () => {
      queueChatSend(threadRef, "<p>Question</p>");
    });
  };

  await ask();
  expect(sent).toHaveLength(1);
  expect(failures).toEqual([brokenOff]);
  expect(queuedChatSendStatus(threadRef)).toBe("refused");

  await ask();
  expect(sent).toHaveLength(2);
  expect(failures).toHaveLength(1);
  expect(queuedChatSendStatus(threadRef)).toBeUndefined();
});

test("a question goes when its chat's gate opens while the check still runs", async () => {
  const threadRef = {
    scope: "global",
    threadId: createChatThreadId(),
  } as const;
  // The check was asked for the cloud; meanwhile the member picks a computer.
  const cloudCheck = Promise.withResolvers<ChatRunTarget | null>();
  const sent: string[] = [];
  queueChatSend(threadRef, "<p>Question</p>");
  const { rerender } = renderHook(
    ({ runsOn }: { runsOn: "cloud" | "computer" }) =>
      useQueuedChatSend({
        isPageReady: true,
        onSubmitError: () => undefined,
        sendGate: {
          availability: runsOn === "cloud" ? "pending" : "available",
          ensureAvailable: async () =>
            runsOn === "cloud" ? await cloudCheck.promise : ON_COMPUTER,
        },
        submit: async ({ prompt }) => {
          sent.push(prompt);
          return await Promise.resolve(CHAT_SEND_SENT);
        },
        threadRef,
      }),
    { initialProps: { runsOn: "cloud" } },
  );
  expect(sent).toEqual([]);

  await act(async () => {
    rerender({ runsOn: "computer" });
  });
  await act(async () => {
    cloudCheck.resolve(null);
  });
  expect(sent).toEqual(["<p>Question</p>"]);
});

test("a question behind a closed gate is checked once, and goes when the gate opens", async () => {
  const threadRef = {
    scope: "global",
    threadId: createChatThreadId(),
  } as const;
  const sent: string[] = [];
  let checks = 0;
  const { rerender } = renderHook(
    ({ gate }: { gate: "open" | "closed" }) =>
      useQueuedChatSend({
        isPageReady: true,
        onSubmitError: () => undefined,
        sendGate: {
          availability: gate === "open" ? "available" : "unavailable",
          ensureAvailable: async () => {
            checks += 1;
            return await Promise.resolve(
              gate === "open" ? CHAT_CLOUD_RUN_TARGET : null,
            );
          },
        },
        submit: async ({ prompt }) => {
          sent.push(prompt);
          return await Promise.resolve(CHAT_SEND_SENT);
        },
        threadRef,
      }),
    { initialProps: { gate: "closed" } },
  );

  await act(async () => {
    queueChatSend(threadRef, "<p>Question</p>");
  });
  expect(checks).toBe(1);
  expect(sent).toEqual([]);
  expect(queuedChatSendStatus(threadRef)).toBe("queued");

  await act(async () => {
    rerender({ gate: "open" });
  });
  expect(checks).toBe(2);
  expect(sent).toEqual(["<p>Question</p>"]);
  expect(queuedChatSendStatus(threadRef)).toBeUndefined();
});

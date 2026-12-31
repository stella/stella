import type { ToolCallState, UIMessage } from "@tanstack/ai-client";
import { describe, expect, test } from "bun:test";

import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { nextMacrotask } from "@stll/concurrency/event-loop";
import { TimeoutError } from "@stll/concurrency/with-timeout";

import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { APPROVAL_TOOL_NAME } from "@/api/tests/helpers/chat-approval-harness";
import {
  cardsOf,
  createWebChatClient,
  idleFailure,
  loadWebChat,
} from "@/api/tests/helpers/chat-web-client";
import { installTestFetch } from "@/api/tests/helpers/test-fetch";

// `cardsOf` mirrors which parts the web app renders as cards the user can act
// on. These cases run it on the web app's own predicates, loaded from
// `apps/web`, so a change to what the web counts as an approval part or an
// unknown tool's stored call shows up here.

const STATES = [
  "approval-requested",
  "approval-responded",
  "awaiting-input",
  "complete",
  "error",
  "input-complete",
  "input-streaming",
] as const satisfies readonly ToolCallState[];

test("an idle page waits for server completion and releases its subscription on close", async () => {
  const listeners = new Set<() => void>();
  let requests = 1;
  // The page reads a thread that does not exist yet, and opens it empty.
  const fetchInstallation = installTestFetch(
    Object.assign(
      async () =>
        await Promise.resolve(
          Response.json({ message: "Not found" }, { status: 404 }),
        ),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  // The stub goes back whatever happens, opening the page included.
  try {
    const client = await createWebChatClient({
      explainBusy: async () => await Promise.resolve(null),
      inFlight: () => requests,
      subscribeInFlight: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      threadId: "idle-notification-thread",
    });
    let settled = false;
    const waiting = client.settle().then(() => {
      settled = true;
      return settled;
    });
    try {
      await nextMacrotask();
      expect(settled).toBe(false);
      requests = 0;
      for (const listener of listeners) {
        listener();
      }
      await waiting;
      expect(settled).toBe(true);
      expect(client.messages()).toEqual([]);
    } finally {
      client.dispose();
    }
  } finally {
    fetchInstallation.restore();
  }
  expect(listeners.size).toBe(0);
});

describe("what a wait for an idle page fails with", () => {
  const ranOut = new TimeoutError({
    label: "The web chat runtime settling",
    message: "The web chat runtime settling exceeded 20000ms",
  });

  test("names the reason the page stayed busy", async () => {
    const failure = await idleFailure({
      error: ranOut,
      explainBusy: async () => await Promise.resolve("Turn 7 is running"),
    });
    expect(failure).toEqual(
      expect.objectContaining({
        message: `${ranOut.message}. Turn 7 is running`,
        cause: ranOut,
      }),
    );
  });

  test("keeps the time-out when there is no reason or it cannot be read", async () => {
    for (const explainBusy of [
      async () => await Promise.resolve(null),
      async () => await Promise.reject(new TypeError("The read failed")),
    ]) {
      expect(await idleFailure({ error: ranOut, explainBusy })).toBe(ranOut);
    }
  });

  test("never explains another failure as a busy page", async () => {
    const other = new TypeError("The page broke");
    let asked = false;
    const failure = await idleFailure({
      error: other,
      explainBusy: async () => {
        asked = true;
        return await Promise.resolve("Turn 7 is running");
      },
    });
    expect(failure).toBe(other);
    expect(asked).toBe(false);
  });
});

const assistant = (part: UIMessage["parts"][number]): UIMessage[] => [
  { id: "message-1", parts: [part], role: "assistant" },
];

const toolCall = ({
  approval,
  input,
  name,
  state,
}: {
  approval: boolean;
  input: Record<string, unknown> | undefined;
  name: string;
  state: ToolCallState;
}): UIMessage["parts"][number] => ({
  arguments: JSON.stringify(input ?? {}),
  id: "call-1",
  name,
  state,
  type: "tool-call",
  ...(input === undefined ? {} : { input }),
  ...(approval
    ? { approval: { id: engineApprovalId("call-1"), needsApproval: true } }
    : {}),
});

describe("the live view's cards", () => {
  test("offer an approval card exactly while the web approval card asks", async () => {
    const web = await loadWebChat();
    const offered = STATES.filter(
      (state) =>
        cardsOf(
          web,
          assistant(
            toolCall({
              approval: true,
              input: { name: "NDA" },
              name: APPROVAL_TOOL_NAME,
              state,
            }),
          ),
        ).length > 0,
    );

    // The fixture must reach the fault: the web app counts this part as an
    // approval part.
    expect(
      web.isApprovalPart(
        toolCall({
          approval: true,
          input: { name: "NDA" },
          name: APPROVAL_TOOL_NAME,
          state: "approval-requested",
        }),
      ),
    ).toBe(true);
    expect(offered).toEqual(["approval-requested"]);
  });

  test("offer no approval card for a part the web app does not count as one", async () => {
    const web = await loadWebChat();
    const withoutApproval = toolCall({
      approval: false,
      input: { name: "NDA" },
      name: APPROVAL_TOOL_NAME,
      state: "approval-requested",
    });
    const unknownTool = toolCall({
      approval: true,
      input: {},
      name: "a_tool_the_web_app_does_not_know",
      state: "approval-requested",
    });

    expect(web.isApprovalPart(withoutApproval)).toBe(false);
    expect(web.isOpaquePersistedChatToolCallPart(unknownTool)).toBe(true);
    expect(cardsOf(web, assistant(withoutApproval))).toEqual([]);
    expect(cardsOf(web, assistant(unknownTool))).toEqual([]);
  });

  test("offer the ask-user form while the answer waits on it", async () => {
    const web = await loadWebChat();
    const offered = STATES.filter(
      (state) =>
        cardsOf(
          web,
          assistant(
            toolCall({
              approval: false,
              input: { questions: [] },
              name: ASK_USER_TOOL_NAME,
              state,
            }),
          ),
        ).length > 0,
    );
    const withoutInput = toolCall({
      approval: false,
      input: undefined,
      name: ASK_USER_TOOL_NAME,
      state: "input-complete",
    });

    // A lone part in any other state leaves the answer waiting on nothing,
    // so the web card shows no form (`isAwaitingUser`).
    expect(offered).toEqual(["approval-requested", "input-complete"]);
    expect(cardsOf(web, assistant(withoutInput))).toEqual([]);
  });

  test("offer no card on an answer a later message superseded", async () => {
    const web = await loadWebChat();
    const waiting = [
      ...assistant(
        toolCall({
          approval: true,
          input: { name: "NDA" },
          name: APPROVAL_TOOL_NAME,
          state: "approval-requested",
        }),
      ),
      {
        id: "message-2",
        parts: [
          {
            arguments: JSON.stringify({ questions: [] }),
            id: "call-2",
            input: { questions: [] },
            name: ASK_USER_TOOL_NAME,
            state: "input-complete",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
    ] satisfies UIMessage[];
    const superseded = [
      ...waiting,
      {
        id: "message-3",
        parts: [{ content: "Use the buyer's form", type: "text" }],
        role: "user",
      },
    ] satisfies UIMessage[];

    // The fixture must reach the fault: before the new message, the latest
    // answer's card is on screen and the earlier one's is not.
    expect(cardsOf(web, waiting).map(({ toolCallId }) => toolCallId)).toEqual([
      "call-2",
    ]);
    expect(web.getAwaitedAssistantMessageId(superseded)).toBeNull();
    expect(cardsOf(web, superseded)).toEqual([]);
  });
});

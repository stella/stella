import { describe, expect, test } from "bun:test";

import {
  type AssistRequest,
  assistRequestName,
  type AssistTurn,
  type AssistTurnState,
  createAssistTurns,
} from "@/hooks/assist-turns.logic";
import type { MailSnapshot } from "@/types";

const chat = { id: "a".repeat(64), workspaceId: null };
const CLOUD = { target: "cloud" } as const;

const SNAPSHOT: MailSnapshot = {
  attachments: { items: [], status: "available" },
  bcc: [],
  bodyHtml: "",
  bodyText: "Can you review the agreement?",
  cc: [],
  conversationId: null,
  draftKind: "reply",
  fieldsKey: "",
  fileSupport: { source: "rebuilt", status: "available" },
  from: null,
  internetMessageId: null,
  itemInstanceKey: "item-0",
  itemId: null,
  mode: "read",
  sentAt: null,
  subject: "Agreement",
  to: [],
  userEmail: null,
};

const SUMMARY: AssistRequest = {
  instruction: "",
  kind: "summary",
  prompt: "Summarize",
  skill: null,
  snapshot: SNAPSHOT,
  workspaceId: null,
};

/** A send whose answers the test releases one at a time. */
const harness = () => {
  const sent: AssistRequest[] = [];
  const pending: ((outcome: AssistTurnState | Error) => void)[] = [];
  let turns: AssistTurn[] = [];
  let changed: (() => void) | null = null;
  let ids = 0;
  const assist = createAssistTurns({
    errorFallback: "stella could not answer.",
    maxTurns: 6,
    newId: () => `turn-${String(++ids)}`,
    onChange: (next) => {
      turns = next;
      changed?.();
    },
    send: async (request) => {
      sent.push(request);
      return await new Promise((resolve, reject) => {
        pending.push((outcome) =>
          outcome instanceof Error ? reject(outcome) : resolve(outcome),
        );
      });
    },
  });
  /** Answers request `index` and waits for the turn to take the answer. */
  const settle = async (index: number, outcome: AssistTurnState | Error) => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    changed = () => resolve(undefined);
    pending[index]?.(outcome);
    await promise;
    changed = null;
  };
  return { assist, sent, settle, turns: () => turns };
};

test("the same words with another skill are another request", () => {
  const named = (slug: string | null) =>
    assistRequestName({
      ...SUMMARY,
      skill:
        slug === null
          ? null
          : {
              chat: { ...chat, id: slug.repeat(64) },
              name: "Same name",
              icon: "contract",
            },
    });

  expect(new Set([named(null), named("a"), named("b")]).size).toBe(3);
  expect(named("a")).toBe(named("a"));
});

describe("createAssistTurns", () => {
  test("runs different requests side by side", () => {
    const { assist, sent, turns } = harness();
    void assist.ask(SUMMARY);
    void assist.ask({
      ...SUMMARY,
      instruction: "Is there a deadline?",
      kind: "answer",
      prompt: "Is there a deadline?",
    });
    expect(sent).toHaveLength(2);
    expect(turns().map((turn) => turn.kind)).toEqual(["summary", "answer"]);
  });

  test("releases a request that failed, so it can be sent again", async () => {
    const { assist, sent, settle, turns } = harness();
    void assist.ask(SUMMARY);
    await settle(0, new Error("network"));
    expect(turns().at(0)?.state).toEqual({
      message: "stella could not answer.",
      next: "retry",
      type: "error",
    });

    void assist.ask(SUMMARY);
    expect(sent).toHaveLength(2);
  });

  test("retries a failed turn in place with the current email", async () => {
    const { assist, sent, settle, turns } = harness();
    const question: AssistRequest = {
      ...SUMMARY,
      instruction: "Who signs?",
      kind: "answer",
      prompt: "Who signs?",
      skill: { chat, name: "Lease review", icon: "lease" },
    };
    void assist.ask(question);
    await settle(0, {
      message: "Timed out.",
      next: "retry",
      type: "error",
    });
    const failed = turns().at(0);
    expect(failed?.state.type).toBe("error");

    void assist.retry(failed?.id ?? "", {
      snapshot: SNAPSHOT,
      workspaceId: "another",
    });
    expect(sent).toHaveLength(1);
    const current = { ...SNAPSHOT, bodyText: "Updated body." };
    void assist.retry(failed?.id ?? "", {
      snapshot: current,
      workspaceId: null,
    });
    void assist.retry(failed?.id ?? "", {
      snapshot: current,
      workspaceId: null,
    });
    expect(sent).toHaveLength(2);
    expect(sent.at(1)).toEqual({
      instruction: "Who signs?",
      kind: "answer",
      prompt: "Who signs?",
      skill: { chat, name: "Lease review", icon: "lease" },
      snapshot: current,
      workspaceId: null,
    });
    expect(turns()).toHaveLength(1);
    expect(turns().at(0)?.state.type).toBe("loading");

    await settle(1, {
      sources: [],
      text: "The director.",
      ranOn: CLOUD,
      type: "ready",
    });
    expect(turns().at(0)?.state).toEqual({
      sources: [],
      text: "The director.",
      ranOn: CLOUD,
      type: "ready",
    });
  });
});

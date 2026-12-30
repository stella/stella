import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";

import { chatTurns } from "@/api/db/schema";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { APPROVAL_TOOL_NAME } from "@/api/tests/helpers/chat-approval-harness";
import {
  done,
  registerConnectorCalls,
  TITLE,
  WRITE,
} from "@/api/tests/helpers/connector-calls-chat";

const QUESTION = {
  analysis: "The entry depends on the side the member represents.",
  questions: [{ question: "Which side?", reason: "It decides the entry." }],
};

const MODES = Object.values(CHAT_SEND_MODE);
const NEXT = ["question", "approval", "connector call", "end"] as const;

/** What stays kept of a call asked in `askedIn`, however it is answered and
 *  whatever follows, for the test file `file`. */
export const registerKeptConnectorCalls = (
  file: string,
  askedIn: ChatSendMode,
) => {
  const { createThread, database, seedConnection, waitingInputsOf } =
    registerConnectorCalls(file);
  /** Asks for a write in `sendMode`, and says which calls keep an input. */
  const askIn = async (sendMode: ChatSendMode) => {
    const connection = await seedConnection();
    const thread = createThread(connection, () => ({}));
    const { call, harness, threadId } = thread;
    const page = await harness.openWebClient(threadId);
    const write = call(WRITE, { query: "register" });
    harness.script(threadId, [write]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Enter it", { sendMode });
    page.dispose();
    const keptCalls = async () =>
      (await waitingInputsOf(threadId)).flatMap(({ state, toolCallId }) =>
        state === "waiting" ? [toolCallId] : [],
      );
    const asked =
      sendMode === CHAT_SEND_MODE.anonymized ? [write.toolCallId] : [];
    expect(await keptCalls()).toEqual(asked);
    return { ...thread, asked, connection, keptCalls, write };
  };
  describe(TITLE, () => {
    test.each(
      MODES.flatMap((answered) =>
        [true, false].flatMap((approved) =>
          NEXT.map((next) => ({ answered, approved, asked: askedIn, next })),
        ),
      ),
    )(
      "keeps only what waits: asked $asked, answered $answered, allowed $approved, next $next",
      async ({ answered, approved, asked, next }) => {
        const { answerIn, call, harness, keptCalls, threadId, write } =
          await askIn(asked);
        const again = call(WRITE, { query: "second" });
        const steps = {
          question: call(ASK_USER_TOOL_NAME, QUESTION),
          approval: call(APPROVAL_TOOL_NAME, { name: "Harbourline" }),
          "connector call": again,
          end: done,
        } as const satisfies Record<(typeof NEXT)[number], unknown>;
        expect(
          await answerIn(answered, write, { approved, next: steps[next] }),
        ).toEqual({ status: "streamed" });

        const [turn] = await database()
          .select({ settledAt: chatTurns.settledAt })
          .from(chatTurns)
          .where(eq(chatTurns.threadId, threadId));
        expect(turn?.settledAt === null).toBe(next !== "end");
        expect(await keptCalls()).toEqual(
          answered === CHAT_SEND_MODE.anonymized && next === "connector call"
            ? [again.toolCallId]
            : [],
        );
        const read = await harness.readWaitingCall(threadId, write.toolCallId);
        expect(await read.json()).toEqual({ type: "none" });
        await harness.close();
      },
    );

    test.each([true, false].map((approved) => ({ approved, asked: askedIn })))(
      "waits unanswered while its service is not offered, and goes with its turn: asked $asked, allowed $approved",
      async ({ approved, asked: sendMode }) => {
        const { asked, connection, harness, keptCalls, threadId, write } =
          await askIn(sendMode);
        const later = createThread(connection, () => ({}), threadId, {
          offered: false,
        });
        expect(
          await later.answerIn(sendMode, write, { approved }),
        ).toMatchObject({ status: "rejected", rejection: { code: 400 } });
        expect(await keptCalls()).toEqual(asked);

        const [turn] = await database()
          .select({ id: chatTurns.id })
          .from(chatTurns)
          .where(eq(chatTurns.threadId, threadId));
        const stopped = await later.harness.stopTurn({
          threadId,
          turnId: turn?.id ?? panic("The call waits in a turn"),
        });
        expect(stopped.status).toBe(200);
        expect(await keptCalls()).toEqual([]);
        await later.harness.close();
        await harness.close();
      },
    );
  });

  return { askIn };
};

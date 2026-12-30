import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { approvedCallEndingOf } from "@stll/api-contract/chat-approved-call";

import { chatWaitingCallInputs } from "@/api/db/schema";
import {
  anonymized,
  done,
  registerConnectorCalls,
  RETURNED,
  SHOWN,
  TITLE,
  TYPED,
  WRITE,
} from "@/api/tests/helpers/connector-calls-chat";

const { askToWrite, createThread, database, seedConnection, waitingInputsOf } =
  registerConnectorCalls(import.meta.path);

describe(TITLE, () => {
  test.each(Object.values(CHAT_SEND_MODE))(
    "is not made again in %s once it went out, and may have been done",
    async (sendMode) => {
      const { allowIn, endingOf, harness, page, received, threadId, write } =
        await askToWrite(await seedConnection());
      page.dispose();
      await database()
        .update(chatWaitingCallInputs)
        .set({ inputJson: null, state: "taken" })
        .where(eq(chatWaitingCallInputs.threadId, threadId));
      await allowIn(sendMode, write);

      expect(received).toHaveLength(1);
      const ending = { ended: "may-have-started", state: "error" } as const;
      expect(await endingOf(write)).toEqual([ending, ending]);
      await harness.close();
    },
  );

  describe("asked without anonymization", () => {
    const written = { note: TYPED, query: RETURNED };
    const askPlainly = async () => {
      const thread = createThread(await seedConnection(), () => ({}));
      const page = await thread.harness.openWebClient(thread.threadId);
      const write = thread.call(WRITE, written);
      thread.harness.script(thread.threadId, [write]);
      await page.sendUserMessage(Bun.randomUUIDv7(), `Enter ${TYPED}`);
      return { ...thread, page, write };
    };

    test("sends what the conversation shows", async () => {
      const { allow, harness, page, received, write } = await askPlainly();
      await allow(page, write, done);
      expect(received).toEqual([written]);
      page.dispose();
      await harness.close();
    });

    test("sends what the conversation shows only to a window that showed nothing else", async () => {
      const { answerIn, endingOf, harness, page, received, write } =
        await askPlainly();
      page.dispose();
      expect(
        await answerIn(CHAT_SEND_MODE.rawOverride, write, { shows: true }),
      ).toEqual({ status: "streamed" });
      expect(received).toEqual([]);
      expect(await endingOf(write)).toEqual([
        { ended: "not-started", state: "error" },
        { ended: "not-started", state: "error" },
      ]);
      await harness.close();
    });

    test("is not made once the chat is anonymized", async () => {
      const { allowIn, harness, page, received, threadId, write } =
        await askPlainly();
      page.dispose();
      await allowIn(CHAT_SEND_MODE.anonymized, write);

      expect(received).toEqual([]);
      const messages = await harness.readThreadMessages(threadId);
      expect(JSON.stringify(messages.at(-1)?.parts)).toContain(
        "This call was not made",
      );
      await harness.close();
    });
  });

  describe("with nothing kept for it", () => {
    const askWithNothingKept = async () => {
      const thread = await askToWrite(await seedConnection());
      await database()
        .delete(chatWaitingCallInputs)
        .where(eq(chatWaitingCallInputs.threadId, thread.threadId));
      return thread;
    };

    test("is not made once allowed, says so live and stored, and can be asked again", async () => {
      const {
        allow,
        call,
        endingOf,
        harness,
        page,
        received,
        threadId,
        write,
      } = await askWithNothingKept();
      const again = call(WRITE, { note: "[PERSON_2]", query: "[PERSON_3]" });
      await allow(page, write, again);

      expect(received).toHaveLength(1);
      const live = page
        .messages()
        .flatMap(({ parts }) => parts)
        .find(
          (part) => part.type === "tool-call" && part.id === write.toolCallId,
        );
      expect(
        live?.type === "tool-call" && approvedCallEndingOf(live.output),
      ).toBe("not-started");
      expect(await endingOf(write)).toEqual([
        { ended: "not-started", state: "error" },
        { ended: "not-started", state: "error" },
      ]);

      harness.script(threadId, [done]);
      await page.approve(again.toolCallId, true);
      expect(received.slice(1)).toEqual([SHOWN]);
      expect(page.takeErrors()).toEqual([]);
      page.dispose();
      await harness.close();
    });

    test("is refused with other arguments and can then be denied", async () => {
      const { answerIn, harness, page, received, threadId, write } =
        await askWithNothingKept();
      page.dispose();
      expect(
        await answerIn(CHAT_SEND_MODE.anonymized, write, {
          input: { query: "Harbourline" },
        }),
      ).toMatchObject({ status: "rejected", rejection: { code: 400 } });
      expect(
        await answerIn(CHAT_SEND_MODE.anonymized, write, { approved: false }),
      ).toEqual({ status: "streamed" });

      expect(received).toHaveLength(1);
      const reopened = await harness.openWebClient(threadId);
      harness.script(threadId, [done]);
      await reopened.sendUserMessage(Bun.randomUUIDv7(), "Go on", anonymized);
      expect(reopened.takeErrors()).toEqual([]);
      reopened.dispose();
      await harness.close();
    });

    test.each(Object.values(CHAT_SEND_MODE))(
      "is not made in %s when its window showed something kept",
      async (sendMode) => {
        const { answerIn, endingOf, harness, page, received, write } =
          await askWithNothingKept();
        page.dispose();
        expect(await answerIn(sendMode, write, { shows: true })).toEqual({
          status: "streamed",
        });

        expect(received).toHaveLength(1);
        expect(await endingOf(write)).toEqual([
          { ended: "not-started", state: "error" },
          { ended: "not-started", state: "error" },
        ]);
        await harness.close();
      },
    );
  });

  test("is not made when what it was shown to send belongs to another account", async () => {
    const { harness, page, received, threadId, write } = await askToWrite(
      await seedConnection(),
    );
    const [row] = await waitingInputsOf(threadId);
    await database()
      .update(chatWaitingCallInputs)
      .set({ sourceKey: "another account" })
      .where(
        eq(
          chatWaitingCallInputs.turnId,
          row?.turnId ?? panic("The call waits with its arguments"),
        ),
      );
    harness.script(threadId, [done]);
    await page.approve(write.toolCallId, true);

    expect(received).toHaveLength(1);
    const messages = await harness.readThreadMessages(threadId);
    expect(JSON.stringify(messages.at(-1)?.parts)).toContain(
      "This call was not made",
    );
    page.dispose();
    await harness.close();
  });
});

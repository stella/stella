import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";

import { chatTurns } from "@/api/db/schema";
import {
  HARNESS_CHAT_MODEL_ID,
  HARNESS_SECOND_MODEL_ID,
} from "@/api/tests/helpers/chat-approval-harness";
import {
  anonymized,
  done,
  READ,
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
  test("sends exactly what was kept for its window, once", async () => {
    const { harness, page, received, threadId, write } = await askToWrite(
      await seedConnection(),
    );
    expect(received).toHaveLength(1);
    const waiting = (await waitingInputsOf(threadId)).filter(
      ({ state }) => state === "waiting",
    );
    expect(
      waiting.map(({ inputJson, toolCallId }) => ({
        input: JSON.parse(inputJson ?? "null") as unknown,
        toolCallId,
      })),
    ).toEqual([{ input: SHOWN, toolCallId: write.toolCallId }]);

    harness.script(threadId, [done]);
    await page.approve(write.toolCallId, true);

    expect(received.slice(1)).toEqual([SHOWN]);
    expect(await waitingInputsOf(threadId)).toEqual([]);
    page.dispose();
    await harness.close();
  });

  test("sends what the live card showed, once, when the second model asks", async () => {
    const { allow, call, harness, received, threadId } = createThread(
      await seedConnection(),
      () => ({ person: RETURNED }),
    );
    const page = await harness.openWebClient(threadId);
    const read = call(READ, { query: "register" });
    harness.script(threadId, [read]);
    await page.sendUserMessage(
      Bun.randomUUIDv7(),
      `Who does the register name for ${TYPED}?`,
      anonymized,
    );
    await allow(page, read, done);
    harness.takeModels(threadId);

    const write = call(WRITE, { note: "[PERSON_2]", query: "[PERSON_3]" });
    harness.script(threadId, [
      { finishReason: "stop", text: "", type: "text" },
      write,
    ]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Enter it", anonymized);
    expect(harness.takeModels(threadId)).toEqual([
      HARNESS_CHAT_MODEL_ID,
      HARNESS_SECOND_MODEL_ID,
    ]);
    expect(page.cards()).toMatchObject([
      { kind: "approval", toolCallId: write.toolCallId },
    ]);
    expect(
      (await waitingInputsOf(threadId)).map(({ inputJson, toolCallId }) => ({
        input: JSON.parse(inputJson ?? "null") as unknown,
        toolCallId,
      })),
    ).toEqual([{ input: SHOWN, toolCallId: write.toolCallId }]);
    expect(received).toHaveLength(1);

    const exchanges = harness.recordThread(threadId);
    await allow(page, write, done);
    expect(page.takeErrors()).toEqual([]);
    expect(exchanges).toMatchObject([
      {
        request: { forwardedProps: { shownCallInputs: [write.toolCallId] } },
      },
    ]);
    expect(received.slice(1)).toEqual([SHOWN]);
    expect(await waitingInputsOf(threadId)).toEqual([]);
    page.dispose();
    await harness.close();
  });

  test.each(["denied", "stopped"] as const)(
    "keeps nothing once it is %s",
    async (end) => {
      const { harness, page, received, threadId, write } = await askToWrite(
        await seedConnection(),
      );
      harness.script(threadId, [done]);
      if (end === "denied") {
        await page.approve(write.toolCallId, false);
      } else {
        const [waiting] = await waitingInputsOf(threadId);
        const stopped = await harness.stopTurn({
          threadId,
          turnId: waiting?.turnId ?? panic("The call waits in a turn"),
        });
        expect(stopped.status).toBe(200);
      }

      expect(received).toHaveLength(1);
      expect(await waitingInputsOf(threadId)).toEqual([]);
      page.dispose();
      await harness.close();
    },
  );

  test("sends what was kept for its window when it is answered without anonymization", async () => {
    const { allowIn, harness, page, received, threadId, write } =
      await askToWrite(await seedConnection());
    page.dispose();
    await allowIn(CHAT_SEND_MODE.rawOverride, write);

    expect(received.slice(1)).toEqual([SHOWN]);
    expect(await waitingInputsOf(threadId)).toEqual([]);
    await harness.close();
  });

  test("keeps nothing and shows no error when its turn is stopped while it runs", async () => {
    let stop = async () => await Promise.resolve();
    const { call, harness, received, threadId } = createThread(
      await seedConnection(),
      async () => {
        await stop();
        return { person: RETURNED };
      },
    );
    stop = async () => {
      const [turn] = await database()
        .select({ id: chatTurns.id })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId));
      const stopped = await harness.stopTurn({
        threadId,
        turnId: turn?.id ?? panic("The turn runs"),
      });
      expect(stopped.status).toBe(200);
    };
    const page = await harness.openWebClient(threadId);
    const read = call(READ, { query: "register" });
    harness.script(threadId, [read]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Enter it", anonymized);
    harness.script(threadId, [call(WRITE, { query: "[PERSON_2]" })]);
    await page.approve(read.toolCallId, true);

    expect(received).toHaveLength(1);
    expect(await waitingInputsOf(threadId)).toEqual([]);
    expect(page.takeErrors()).toEqual([]);
    page.dispose();
    await harness.close();
  });
});

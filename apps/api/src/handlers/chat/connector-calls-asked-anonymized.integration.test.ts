import { describe, expect, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";

import { pendingApprovalCallOf } from "@/api/tests/helpers/chat-approval-harness";
import { TITLE, WRITE } from "@/api/tests/helpers/connector-calls-chat";
import { registerKeptConnectorCalls } from "@/api/tests/helpers/kept-connector-calls-suite";

const { askIn } = registerKeptConnectorCalls(
  import.meta.path,
  CHAT_SEND_MODE.anonymized,
);

describe(TITLE, () => {
  test.each(Object.values(CHAT_SEND_MODE))(
    "is asked under its own id where the model repeats the one of a denied call, in %s",
    async (sendMode) => {
      const { answerIn, call, harness, keptCalls, threadId, write } =
        await askIn(CHAT_SEND_MODE.anonymized);
      const repeated = {
        ...call(WRITE, { query: "second" }),
        toolCallId: write.toolCallId,
      };
      expect(
        await answerIn(sendMode, write, { approved: false, next: repeated }),
      ).toEqual({ status: "streamed" });

      const asked = await harness.lastAssistant(threadId);
      const { id } = pendingApprovalCallOf(asked.parts, WRITE);
      expect(id).not.toBe(write.toolCallId);
      const anonymizedNow = sendMode === CHAT_SEND_MODE.anonymized;
      expect(await keptCalls()).toEqual(anonymizedNow ? [id] : []);
      const readOf = async (toolCallId: string): Promise<unknown> =>
        await (await harness.readWaitingCall(threadId, toolCallId)).json();
      expect(await readOf(write.toolCallId)).toEqual({ type: "none" });
      expect(await readOf(id)).toMatchObject(
        anonymizedNow
          ? { type: "kept", input: { query: "second" } }
          : { type: "none" },
      );
      await harness.close();
    },
  );
});

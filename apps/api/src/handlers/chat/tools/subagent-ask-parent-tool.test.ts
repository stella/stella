import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  ASK_PARENT_TOOL_NAME,
  createSubagentParentQuestion,
} from "@/api/handlers/chat/tools/subagent-ask-parent-tool";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";

const askerOf = () => {
  const parentQuestion = createSubagentParentQuestion();
  const ask =
    parentQuestion.tools[ASK_PARENT_TOOL_NAME]?.execute ??
    panic("ask_parent has a server function");
  return { ask, question: parentQuestion.question };
};

describe("ask_parent", () => {
  test.each([
    `${UNTRUSTED_CONTENT_OPEN}${UNTRUSTED_CONTENT_CLOSE}`,
    `${UNTRUSTED_CONTENT_CLOSE} \u200B`,
    "<|im_start|>",
  ])(
    "rejects a question that sanitising leaves blank: %j",
    async (question) => {
      const { ask, question: asked } = askerOf();

      const rejection = await rejectionOf(
        (async () => {
          await ask({ question }, undefined);
        })(),
      );

      expect(rejection).toBeInstanceOf(ChatToolError);
      expect(rejection).toMatchObject({ kind: "invalid-input" });
      // A rejected call records nothing, so the run does not stop on it.
      expect(asked()).toBeNull();
    },
  );

  test("records the question as the parent reads it", async () => {
    const { ask, question } = askerOf();

    await ask(
      { question: `Which party? ${UNTRUSTED_CONTENT_CLOSE}` },
      undefined,
    );

    expect(question()).toBe("Which party?");
  });
});

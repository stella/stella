import { expect, test } from "bun:test";

import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import { createQuestionAnswers } from "@/features/chat/chat-question-answers";

test("an answer that was sent settles the lost one before it", async () => {
  const answers = createQuestionAnswers({
    isAsked: () => true,
    show: () => undefined,
  });
  const giveAgain = async (delivery: ChatAnswerDelivery) =>
    await answers.send({
      attempt: "again",
      content: delivery,
      deliver: async () => await Promise.resolve(delivery),
      given: { type: "approval" },
      questionId: "question",
    });

  expect(await giveAgain("unknown")).toBe("unknown");
  // The lost answer may be why this one was not taken.
  expect(await giveAgain("closed")).toBe("unknown");
  expect(await giveAgain("sent")).toBe("sent");
  expect(await giveAgain("closed")).toBe("closed");
});

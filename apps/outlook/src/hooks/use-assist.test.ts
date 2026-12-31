import { expect, test } from "bun:test";

import { EMAIL_SKILL_REFUSAL_CODE } from "@stll/api-contract/outlook-ai-codes";

import { assistFailure } from "@/hooks/use-assist";
import { OutlookAPIError } from "@/lib/outlook-api-error";

const WORDS = {
  fallback: "fallback",
  skillNeedsChat: "needs the chat",
  skillNotFound: "no longer there",
};

const refused = (code: string | undefined, status = 422) => {
  const { message, next } = assistFailure(
    new OutlookAPIError({
      message: "the server's English",
      status,
      ...(code === undefined ? {} : { code }),
    }),
    WORDS,
  );
  return [message, next];
};

test("a refused skill is said in the pane's words, and is not sent again", () => {
  expect(refused(EMAIL_SKILL_REFUSAL_CODE.needsChat)).toEqual([
    "needs the chat",
    "chat",
  ]);
  expect(refused(EMAIL_SKILL_REFUSAL_CODE.notFound, 404)).toEqual([
    "no longer there",
    "none",
  ]);
});

test("anything else can be sent again; a refusal keeps its reason", () => {
  expect(refused("something_else")).toEqual(["the server's English", "retry"]);
  expect(refused(undefined)).toEqual(["the server's English", "retry"]);
  expect(refused(undefined, 500)).toEqual(["fallback", "retry"]);
  expect(assistFailure(new Error("network"), WORDS)).toEqual({
    message: "fallback",
    next: "retry",
    type: "error",
  });
});

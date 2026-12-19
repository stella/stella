import { test } from "bun:test";
import { rejects } from "node:assert";

import { verifyWrite } from "./write-workflow";

const refusal = { code: 409, response: "conflict" };
const success = { id: 7 };
const exercise = (
  behavior:
    | "persist"
    | "drop"
    | "partial"
    | "wrong-target"
    | "same"
    | "wrong-status"
    | "retry-error",
) => {
  const saved = { id: 7, name: "before" };
  const subject = {
    handler: (input: string) => {
      if (input === "refuse") {
        if (behavior === "partial") {
          saved.name = "partial";
        }
        return behavior === "wrong-status" ? success : refusal;
      }
      if (behavior !== "drop") {
        saved.name = input;
      }
      if (behavior === "wrong-target") {
        saved.id++;
      }
      return behavior === "retry-error" ? refusal : success;
    },
  };
  return verifyWrite(subject, async (verify) => {
    await verify({
      refused: "refuse",
      refusal,
      retry: "after",
      success: behavior === "retry-error" ? refusal : success,
      read: async () => saved,
      after: { id: 7, name: behavior === "same" ? "before" : "after" },
    });
  });
};

test("a refusal preserves the original and a successful retry changes the intended record", async () => {
  await exercise("persist");
  await rejects(exercise("partial"), /refusal changed/u);
  await rejects(exercise("drop"), /retry did not persist/u);
  await rejects(exercise("wrong-target"), /retry did not persist/u);
  await rejects(exercise("same"), /retry must change/u);
  await rejects(exercise("wrong-status"), /unexpected refusal/u);
  await rejects(exercise("retry-error"), /retry must succeed/u);
});

test("a fixture cannot skip the check", async () => {
  await rejects(
    verifyWrite({ handler: () => success }, async () => undefined),
    /await exactly one/u,
  );
});

import { test } from "bun:test";
import { rejects } from "node:assert";

import { status } from "@/api/http/status";

import { verifyWrite } from "./write-workflow";

const refusal = { code: 409, response: "conflict" };
const success = { id: 7 };
const exercise = async (
  behavior:
    | "persist"
    | "drop"
    | "partial"
    | "alias"
    | "nested-error"
    | "wrong-target"
    | "same"
    | "body-only"
    | "wrong-status"
    | "retry-error",
) => {
  const saved = { id: 7, name: "before" };
  const after = { id: 7, name: behavior === "same" ? "before" : "after" };
  const nested = status(200, status(409, "conflict"));
  const retryResult = behavior === "retry-error" ? refusal : success;
  const subject = {
    handler: (input: string) => {
      if (input === "refuse") {
        if (behavior === "partial") {
          saved.name = "partial";
        }
        if (behavior === "body-only") {
          return refusal;
        }
        return status(behavior === "wrong-status" ? 404 : 409, "conflict");
      }
      if (behavior !== "drop") {
        saved.name = input;
      }
      if (behavior === "wrong-target") {
        saved.id++;
      }
      if (behavior === "alias") {
        saved.name = "unexpected";
        after.name = saved.name;
      }
      if (behavior === "nested-error") {
        return nested;
      }
      return retryResult;
    },
  };
  await verifyWrite(subject, async (verify) => {
    await verify({
      refused: "refuse",
      refusal,
      retry: "after",
      success: behavior === "nested-error" ? nested : retryResult,
      read: async () => saved,
      after,
    });
  });
};

test("a refusal preserves the original and a successful retry changes the intended record", async () => {
  await exercise("persist");
  await rejects(exercise("partial"), /refusal changed/u);
  await rejects(exercise("drop"), /retry did not persist/u);
  await rejects(exercise("wrong-target"), /retry did not persist/u);
  await rejects(exercise("alias"), /retry did not persist/u);
  await rejects(exercise("nested-error"), /retry must succeed/u);
  await rejects(exercise("same"), /retry must change/u);
  await rejects(exercise("body-only"), /unexpected refusal/u);
  await rejects(exercise("wrong-status"), /unexpected refusal/u);
  await rejects(exercise("retry-error"), /retry must succeed/u);
});

test("a fixture cannot skip the check", async () => {
  await rejects(
    verifyWrite({ handler: () => success }, async () => undefined),
    /await exactly one/u,
  );
});

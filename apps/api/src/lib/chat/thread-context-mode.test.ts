import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { CHAT_THREAD_CONTEXT_MODE } from "@stll/api-contract/chat-thread-shares";

import {
  PERSONAL_CONTEXT_INPUTS,
  personalContextAllowed,
  type PersonalContextInput,
} from "@/api/lib/chat/thread-context-mode";

const inputs = Object.keys(PERSONAL_CONTEXT_INPUTS).filter(
  (input): input is PersonalContextInput => input in PERSONAL_CONTEXT_INPUTS,
);

/** The modules that read a turn's personal inputs, each through the decision. */
const CONSUMERS = [
  "handlers/chat/chat-prompt.ts",
  "handlers/chat/memory-context.ts",
  "handlers/chat/send-message.ts",
  "handlers/chat/tools/chat-tools.ts",
  "lib/memory/memory-access.ts",
] as const;

const SOURCE_ROOT = path.resolve(import.meta.dir, "../..");

describe("a thread's context mode", () => {
  test("a private thread reads every personal input and a shared one only those kept", () => {
    for (const input of inputs) {
      expect(
        personalContextAllowed(CHAT_THREAD_CONTEXT_MODE.private, input),
      ).toBe(true);
      expect(
        personalContextAllowed(CHAT_THREAD_CONTEXT_MODE.shared, input),
      ).toBe(PERSONAL_CONTEXT_INPUTS[input] === "kept");
    }
  });

  test("a shared thread loads no connector", () => {
    // Its connectors would act with one person's connections for everyone.
    expect(
      personalContextAllowed(
        CHAT_THREAD_CONTEXT_MODE.shared,
        "externalConnectors",
      ),
    ).toBe(false);
  });

  test("every input off in a shared thread is asked about by a consumer", () => {
    // A decision nobody asks is a personal input that reaches the turn
    // unchecked: each `off` input must be named where a consumer asks.
    const sources = CONSUMERS.map((file) =>
      readFileSync(path.join(SOURCE_ROOT, file), "utf-8"),
    ).join("\n");
    const unasked = inputs.filter(
      (input) =>
        PERSONAL_CONTEXT_INPUTS[input] === "off" &&
        !sources.includes(`"${input}")`) &&
        !sources.includes(`"${input}",\n`),
    );
    expect(unasked).toEqual([]);
  });
});

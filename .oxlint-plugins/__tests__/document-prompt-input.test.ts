import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const sourcePath = "apps/api/src/lib/ai-change-summary.ts";

test("document generation checks both input shapes", async () => {
  const source = [
    "const first = { system, prompt: text };",
    "const second = { messages, system };",
    "const third = { system, prompt: text satisfies string };",
    "const packet = {systemSafe, messages: [{role: 'user', parts: [{type: 'text', content: text}]}]};",
    "const reader = {system, messages: [{role: 'user', content: text}, ...history]};",
  ].join("\n");
  expect(
    await lintSingleRule("document-prompt-input", source, {
      sourcePath,
      cwd: "scratch",
    }),
  ).toEqual([1, 2, 3, 4, 5]);
});

test("accepts imported document types and leaves ordinary data alone", async () => {
  const source = [
    'import type { DocumentPrompt as Prompt } from "@/api/lib/prompt-safety";',
    'import { type DocumentMessages } from "./prompt-safety";',
    "const first = { system, prompt: text satisfies Prompt };",
    "const second = { system, messages: parts satisfies DocumentMessages };",
    "const packet = {systemSafe, messages: parts satisfies DocumentMessages};",
    "const suggestion = { prompt: text };",
  ].join("\n");
  expect(
    await lintSingleRule("document-prompt-input", source, {
      sourcePath,
      cwd: "scratch",
    }),
  ).toEqual([]);
});

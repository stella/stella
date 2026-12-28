import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import {
  MOCK_SKILL_REVIEW_NOTE,
  mockSkillFileMove,
} from "@/api/dev/mock-ai-skill-files";
import { requestSkillChanges } from "@/api/lib/agent-skills/file-changes";

test("the asked file moves with its links", async () => {
  const changes = await requestSkillChanges({
    copyVersion: "1",
    files: [
      {
        content: "Read `references/checklist.md`.",
        originalMediaType: null,
        path: "SKILL.md",
      },
      {
        content: "# Checklist",
        originalMediaType: null,
        path: "references/checklist.md",
      },
    ],
    generate: async (prompt) =>
      await Promise.resolve(
        Result.ok({
          text: mockSkillFileMove(prompt) ?? panic("The request is answered"),
        }),
      ),
    instruction: MOCK_CHAT_PROMPT.moveSkillFile,
    path: "references/checklist.md",
  });

  expect(
    changes.unwrap().map(({ content, path, to }) => ({ content, path, to })),
  ).toEqual([
    {
      content: `# Checklist\n\n${MOCK_SKILL_REVIEW_NOTE}\n`,
      path: "references/checklist.md",
      to: "references/rules/checklist.md",
    },
    {
      content: "Read `references/rules/checklist.md`.",
      path: "SKILL.md",
      to: "SKILL.md",
    },
  ]);
  expect(mockSkillFileMove("Summarise this contract.")).toBeNull();
});

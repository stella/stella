import * as v from "valibot";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

// The mock model's answer to an instruction about a skill's file
// (apps/api/src/lib/agent-skills/file-changes.ts). It answers from the request:
// the caller refuses a change to a file the request does not carry.

const fileRequestSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    openFile: v.string(),
    readFiles: v.record(v.string(), v.string()),
  }),
);

export const MOCK_SKILL_REVIEW_NOTE = "Reviewed at the start of every year.";

/** Moves the open file into `references/rules` and adds one line to it. */
export const mockSkillFileMove = (request: string): string | null => {
  if (!request.includes(MOCK_CHAT_PROMPT.moveSkillFile)) {
    return null;
  }
  const parsed = v.safeParse(
    fileRequestSchema,
    request.slice(request.lastIndexOf("\n") + 1),
  );
  if (!parsed.success) {
    return null;
  }
  const { openFile, readFiles } = parsed.output;
  const content = readFiles[openFile];
  if (content === undefined) {
    return null;
  }
  return JSON.stringify({
    changes: [
      {
        type: "move",
        path: openFile,
        to: `references/rules/${openFile.slice(openFile.lastIndexOf("/") + 1)}`,
        content: `${content.trimEnd()}\n\n${MOCK_SKILL_REVIEW_NOTE}\n`,
      },
    ],
  });
};

import { toolDefinition } from "@tanstack/ai";
import { Result } from "better-result";
import * as v from "valibot";

import { SKILL_FILE_NAME } from "@stll/skills/format";

import {
  applyChatToolPolicy,
  CHAT_TOOL_POLICY_KIND,
} from "@/api/handlers/chat/tools/tool-policy";
import { windowSkillResource } from "@/api/lib/agent-skills/resource-window";
import { SKILL_CONTENT_TOOL_NAME } from "@/api/lib/agent-skills/skill-content-tools";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import type { SkillFileText } from "@/api/lib/skill-blind-tests/comparison";
import type {
  BlindStepEnd,
  FrozenSkill,
} from "@/api/lib/skill-blind-tests/contract";
import { toTanStackValibotSchema } from "@/api/lib/tanstack-ai-schema";

/** What the run with the skill has been given, and why it must end early. */
export type SkillReads = {
  opened: Set<string>;
  servedChars: number;
  end: BlindStepEnd | null;
};

/**
 * The two tools of a run with the skill. They serve the skill as it was read
 * when the step began and reach nothing else.
 */
export const frozenSkillTools = (
  skill: FrozenSkill,
  {
    mayContinue,
    reads,
  }: {
    mayContinue: () => Promise<Result<void, BlindStepEnd>>;
    reads: SkillReads;
  },
): ChatToolMap => {
  const serve = async <T>(path: string, chars: number, output: T) => {
    const allowed = await mayContinue();
    if (Result.isError(allowed)) {
      reads.end = allowed.error;
      throw new ChatToolError({
        kind: "not-found",
        message: "The test has ended.",
      });
    }
    reads.opened.add(path);
    reads.servedChars += chars;
    return output;
  };
  const fileOf = (path: string): SkillFileText => {
    const file = skill.files.find((candidate) => candidate.path === path);
    if (file === undefined) {
      throw new ChatToolError({
        kind: "not-found",
        message: "The skill has no such file. Use a path load-skill returned.",
      });
    }
    return file;
  };
  return {
    [SKILL_CONTENT_TOOL_NAME.load]: applyChatToolPolicy(
      toolDefinition({
        name: "load-skill",
        description:
          "Load the skill's instructions and the list of its other files.",
        inputSchema: toTanStackValibotSchema(v.strictObject({})),
      }).server(async () => {
        const { content } = fileOf(SKILL_FILE_NAME);
        return await serve(SKILL_FILE_NAME, content.length, {
          name: skill.name,
          instructions: content,
          resources: skill.files
            .map(({ path }) => path)
            .filter((path) => path !== SKILL_FILE_NAME),
        });
      }),
      CHAT_TOOL_POLICY_KIND.internal,
    ),
    [SKILL_CONTENT_TOOL_NAME.readResource]: applyChatToolPolicy(
      toolDefinition({
        name: "read-skill-resource",
        description:
          "Read one file of the skill. A long file comes in windows: pass nextCursor back as cursor for the next one.",
        inputSchema: toTanStackValibotSchema(
          v.strictObject({
            path: v.string(),
            cursor: v.optional(paginationCursorSchema()),
          }),
        ),
      }).server(async ({ cursor, path }) => {
        const { content } = fileOf(path);
        const window = windowSkillResource({
          content,
          cursor,
          path,
          skillId: skill.id,
          skillName: skill.name,
        });
        if (window.type === "invalid-cursor") {
          throw new ChatToolError({
            kind: "invalid-input",
            message:
              "This cursor is not for this file. Read it without cursor.",
          });
        }
        return await serve(path, window.content.length, {
          path,
          content: window.content,
          nextCursor: window.nextCursor,
        });
      }),
      CHAT_TOOL_POLICY_KIND.internal,
    ),
  };
};

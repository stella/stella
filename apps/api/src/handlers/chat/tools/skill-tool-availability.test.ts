import { describe, expect, test } from "bun:test";

import { CHAT_TOOL_SCOPE } from "@stll/api-contract";
import { SKILL_REQUIRED_TOOLS_METADATA_KEY } from "@stll/skills";

import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { COUNTERPARTY_CHECK_TOOL_NAME } from "@/api/handlers/chat/tools/counterparty-check-tools";
import { DIRECT_ONLY_CHAT_READ_TOOLS } from "@/api/handlers/chat/tools/execute/chat-read-script-policy";
import {
  type ChatSkillToolContext,
  chatToolNamesForSkills,
  chatToolNamesForTurn,
} from "@/api/handlers/chat/tools/skill-tool-availability";
import { noModelOfferedSkills } from "@/api/lib/agent-skills/invocation";
import { resolveSkillToolAvailability } from "@/api/lib/agent-skills/required-tools";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { chatSkillToolContext } from "@/api/tests/helpers/chat-skill-tool-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const availabilityIn = (
  required: string,
  overrides: Partial<ChatSkillToolContext> = {},
) =>
  resolveSkillToolAvailability({
    metadata: { [SKILL_REQUIRED_TOOLS_METADATA_KEY]: required },
    offeredToolNames: chatToolNamesForSkills(chatSkillToolContext(overrides)),
  });

describe("chat skill availability", () => {
  test("a playbook skill is available where chat can save playbooks", () => {
    expect(availabilityIn("save_playbook list_playbooks")).toEqual({
      status: "available",
    });
  });

  test("a role without template access cannot fill templates", () => {
    expect(availabilityIn("fill_template")).toEqual({ status: "available" });
    expect(
      availabilityIn("fill_template", {
        memberRole: sessionMemberRole("external"),
      }),
    ).toEqual({ status: "unavailable", missingTools: ["fill_template"] });
  });

  test("anonymized mode drops the tools it cannot redact", () => {
    expect(availabilityIn(COUNTERPARTY_CHECK_TOOL_NAME)).toEqual({
      status: "available",
    });
    expect(
      availabilityIn(COUNTERPARTY_CHECK_TOOL_NAME, {
        thirdPartyBoundary: asTestRaw<ChatThirdPartyBoundary>({
          type: "anonymized",
        }),
      }),
    ).toEqual({
      status: "unavailable",
      missingTools: [COUNTERPARTY_CHECK_TOOL_NAME],
    });
  });

  test("a named tool scope narrows what a skill can use", () => {
    expect(
      availabilityIn("save_playbook", {
        toolScope: CHAT_TOOL_SCOPE.suggestTemplateFields,
      }),
    ).toEqual({ status: "unavailable", missingTools: ["save_playbook"] });
  });

  test("registry reads count through the code-mode runner", () => {
    expect(availabilityIn("list_playbooks ask-user")).toEqual({
      status: "available",
    });
  });

  test("a direct-only read is offered exactly where its direct tool is", () => {
    const offered = chatToolNamesForSkills(chatSkillToolContext());
    const directTools = Object.values(DIRECT_ONLY_CHAT_READ_TOOLS);
    expect(directTools.some((tool) => offered.has(tool))).toBe(true);
    for (const [read, directTool] of Object.entries(
      DIRECT_ONLY_CHAT_READ_TOOLS,
    )) {
      expect(offered.has(read)).toBe(offered.has(directTool));
    }
  });

  test("turn tool names omit skill-gated tools unless a loaded skill declares them", () => {
    const context = chatSkillToolContext();
    const withoutSkills = chatToolNamesForTurn({
      ...context,
      skillMetadata: noModelOfferedSkills(),
    });
    expect(withoutSkills.has("save_skill_package")).toBe(false);
    expect(withoutSkills.has("validate_skill_package")).toBe(false);
    // Availability for skills still treats them as available to a declaring skill.
    expect(availabilityIn("save_skill_package validate_skill_package")).toEqual(
      { status: "available" },
    );
  });
});

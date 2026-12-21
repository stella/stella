import { describe, expect, test } from "bun:test";

import type { InspectorTab } from "@/components/inspector/inspector-store-types";
import {
  PLAYBOOK_BUILDER_SKILL_NAME,
  SKILL_BUILDER_SKILL_NAME,
} from "@/features/chat/thread-active-skill-store";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import {
  followedBuildThread,
  resolveBuildThread,
} from "@/routes/knowledge/-member/member-new-skill.logic";

const FRESH = toChatThreadId("fresh");

const chat = (
  id: string,
  skillName: string | undefined,
  started?: true,
): InspectorTab => ({
  type: "chat",
  id: toChatThreadId(id),
  label: id,
  contextMatterIds: [],
  started,
  activeSkill: skillName === undefined ? undefined : { skillName },
});

const resolve = (requestedThread: string | undefined, tabs: InspectorTab[]) =>
  resolveBuildThread({ freshThread: FRESH, requestedThread, tabs });

describe("the chat a visit builds in", () => {
  test("is the build chat the address names, begun or not", () => {
    const tabs = [
      chat("a", SKILL_BUILDER_SKILL_NAME, true),
      chat("b", SKILL_BUILDER_SKILL_NAME),
    ];
    expect(resolve("a", tabs)).toBe("a");
    expect(resolve("b", tabs)).toBe("b");
  });

  test("is never another conversation the address names", () => {
    for (const other of [PLAYBOOK_BUILDER_SKILL_NAME, undefined]) {
      expect(resolve("a", [chat("a", other, true)])).toBe(FRESH);
    }
    expect(resolve("closed", [])).toBe(FRESH);
  });

  test("continues a build chat only while nobody has sent a message in it", () => {
    expect(resolve(undefined, [chat("a", SKILL_BUILDER_SKILL_NAME)])).toBe("a");
    expect(
      resolve(undefined, [chat("a", SKILL_BUILDER_SKILL_NAME, true)]),
    ).toBe(FRESH);
  });
});

describe("the chat the page follows", () => {
  const follow = (activeId: string | null, tabs: InspectorTab[]) =>
    followedBuildThread({ activeId, tabs, threadId: "own" });

  test("is its own while open, whichever chat is in front", () => {
    const tabs = [
      chat("own", SKILL_BUILDER_SKILL_NAME),
      chat("other", SKILL_BUILDER_SKILL_NAME),
    ];
    expect(follow("other", tabs)).toBe("own");
  });

  test("is the build chat in front once its own started over", () => {
    expect(follow("next", [chat("next", SKILL_BUILDER_SKILL_NAME)])).toBe(
      "next",
    );
  });

  test("is none when only other chats are open", () => {
    expect(follow("a", [chat("a", PLAYBOOK_BUILDER_SKILL_NAME)])).toBe(
      undefined,
    );
  });
});

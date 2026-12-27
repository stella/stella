import { describe, expect, test } from "bun:test";

import { SKILL_BUILD_CHATS } from "@stll/api-contract/skill-build";

import {
  INSPECTOR_FOCUS_INTENT,
  type InspectorTab,
} from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  PLAYBOOK_BUILDER_SKILL_NAME,
  SKILL_BUILDER_SKILL_NAME,
} from "@/features/chat/thread-active-skill-store";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import {
  createChatThreadId,
  getChatThreadKey,
  toChatThreadId,
} from "@/lib/chat-thread-ref";
import {
  previousBuildChat,
  rememberBuildChat,
} from "@/routes/knowledge/-member/build-chat-drafts";
import {
  followedBuildThread,
  linkedThreadState,
  resolveBuildThread,
  threadToAddress,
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
  test("only the author returns to a draft, including edits made just before leaving", () => {
    const threadId = createChatThreadId();
    const key = getChatThreadKey({ scope: "global", threadId });
    const owner = { organizationId: "one", userId: "author" };
    const visit = { ...owner, threadId, started: false };
    rememberBuildChat(visit);
    const resume = (requestedThread?: string) =>
      resolveBuildThread({
        freshThread: FRESH,
        tabs: [],
        requestedThread,
        previous: previousBuildChat(owner, requestedThread),
      });
    expect(resume().threadId).toBe(FRESH);
    useChatDraftStore.getState().appendParagraph(key, "Check the lease dates");
    expect(resume()).toEqual({ type: "unnamed", threadId });
    expect(
      resolveBuildThread({
        freshThread: FRESH,
        tabs: [chat("empty", SKILL_BUILDER_SKILL_NAME)],
        requestedThread: undefined,
        previous: previousBuildChat(owner, undefined),
      }),
    ).toEqual({ type: "unnamed", threadId });
    expect(resume(threadId)).toEqual({ type: "open", threadId });
    expect(resume("other")).toEqual({ type: "linked", threadId: "other" });
    expect(
      previousBuildChat({ ...owner, userId: "other" }, threadId),
    ).toBeUndefined();
    expect(
      previousBuildChat({ ...owner, organizationId: "two" }, undefined),
    ).toBeUndefined();
    rememberBuildChat({ ...visit, started: true });
    rememberBuildChat(visit);
    expect(resume(threadId).type).toBe("linked");
    expect(resume()).toEqual({
      type: "unnamed",
      threadId,
      verifyOnReturn: true,
    });
    useChatDraftStore.getState().clearDraft(key);
    expect(resume().threadId).toBe(FRESH);
  });

  test("is the open build chat the address names, begun or not", () => {
    const tabs = [
      chat("a", SKILL_BUILDER_SKILL_NAME, true),
      chat("b", SKILL_BUILDER_SKILL_NAME),
    ];
    for (const threadId of ["a", "b"]) {
      expect(resolve(threadId, tabs)).toEqual({ type: "open", threadId });
    }
  });

  test("is the named chat when it is not open, not another one that is", () => {
    const tabs = [chat("b", SKILL_BUILDER_SKILL_NAME)];
    const linked = { type: "linked", threadId: "a" } as const;
    expect(resolve("a", tabs)).toEqual(linked);
    expect(resolve("a", [])).toEqual(linked);
  });

  test("another conversation the address names is left to the server", () => {
    for (const other of [PLAYBOOK_BUILDER_SKILL_NAME, undefined]) {
      expect(resolve("a", [chat("a", other, true)]).type).toBe("linked");
    }
  });

  test("continues a build chat only while nobody has sent a message in it", () => {
    expect(resolve(undefined, [chat("a", SKILL_BUILDER_SKILL_NAME)])).toEqual({
      type: "unnamed",
      threadId: "a",
    });
    expect(
      resolve(undefined, [chat("a", SKILL_BUILDER_SKILL_NAME, true)]),
    ).toEqual({ type: "unnamed", threadId: FRESH });
  });
});

describe("a chat the address names that is not open", () => {
  const answered = {
    hasFailed: false,
    isFetchedThisVisit: true,
    isFetching: false,
  };

  test.each(SKILL_BUILD_CHATS.filter((answer) => answer !== "build"))(
    "is replaced on %s only when this visit read it",
    (answer) => {
      const stateAfter = (read: Partial<typeof answered>) =>
        linkedThreadState({ chat: answer, ...answered, ...read });
      expect(stateAfter({})).toBe("unavailable");
      expect(stateAfter({ hasFailed: true })).toBe("failed");
      expect(stateAfter({ isFetching: true })).toBe("pending");
      expect(stateAfter({ isFetchedThisVisit: false })).toBe("pending");
    },
  );

  test("opens on an earlier answer too", () => {
    expect(
      linkedThreadState({
        chat: "build",
        hasFailed: true,
        isFetchedThisVisit: false,
        isFetching: false,
      }),
    ).toBe("open");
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

describe("the chat the address names", () => {
  const OWN = toChatThreadId("own");
  const NEXT = toChatThreadId("next");
  const store = () => useInspectorTabsStore.getState();
  const openBuild = () => {
    store().closeAll();
    store().openChat({
      id: OWN,
      activeSkill: { skillName: SKILL_BUILDER_SKILL_NAME },
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
  };
  const toAddress = (threadId: string) => {
    const { activeId, tabs } = store();
    return threadToAddress({ activeId, tabs, threadId });
  };

  test("stays the open one it names", () => {
    openBuild();
    expect(toAddress(OWN)).toBeUndefined();
  });

  test("moves with a new chat started in the build chat, and a reload opens it", () => {
    openBuild();
    store().resetChatTabId(OWN, NEXT);
    expect(toAddress(OWN)).toBe(NEXT);
    expect(toAddress(NEXT)).toBeUndefined();
    expect(resolve(NEXT, store().tabs)).toEqual({
      type: "open",
      threadId: NEXT,
    });
  });

  test("stays while no build chat is open", () => {
    openBuild();
    store().closeAll();
    expect(toAddress(OWN)).toBeUndefined();
  });
});

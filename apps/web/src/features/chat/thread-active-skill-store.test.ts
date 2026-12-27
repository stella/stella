import { panic } from "better-result";
import { beforeEach, describe, expect, test } from "bun:test";

import type { ChatThreadOptionsContext } from "@/features/chat/chat-query-contract";
import { chatThreadOptions } from "@/features/chat/queries";
import {
  readThreadActiveSkill,
  resolveThreadActiveSkill,
  setThreadActiveSkill,
  useThreadActiveSkillStore,
} from "@/features/chat/thread-active-skill-store";
import { getChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

const globalThread = (threadId: string): ChatThreadRef => ({
  scope: "global",
  threadId: toChatThreadId(threadId),
});

const SKILL = { skillName: "playbook-builder" };

const mergeStored = (persisted: unknown) => {
  const { merge } = useThreadActiveSkillStore.persist.getOptions();
  if (merge === undefined) {
    return panic("The store has no merge");
  }
  return merge(persisted, useThreadActiveSkillStore.getInitialState());
};

beforeEach(() => {
  useThreadActiveSkillStore.setState({ skills: {} });
});

describe("thread active skill store", () => {
  test("a linked draft cannot restore its skill in another organization", () => {
    const thread = globalThread("linked");
    setThreadActiveSkill(thread, SKILL, "first");
    const { skills } = mergeStored(useThreadActiveSkillStore.getState());
    const key = getChatThreadKey(thread);
    expect(readThreadActiveSkill(skills, key, "first")).toEqual(SKILL);
    expect(readThreadActiveSkill(skills, key, "other")).toBeUndefined();
  });

  test("keeps a valid stored skill and drops corrupt entries", () => {
    const { skills } = mergeStored({
      skills: {
        "global:kept": {
          skillName: "playbook-builder",
          skillDisplayName: "Build a playbook",
        },
        "global:no-name": { skillDisplayName: "Build a playbook" },
        "global:bad-id": { skillName: "x", skillId: 42 },
        "global:not-an-object": "playbook-builder",
        ["k".repeat(300)]: SKILL,
      },
    });

    expect(skills).toEqual({
      "global:kept": {
        skillName: "playbook-builder",
        skillDisplayName: "Build a playbook",
      },
    });
  });

  test("reads anything that is not the stored shape as no skills", () => {
    for (const persisted of [null, "x", { skills: null }, { skills: "x" }]) {
      expect(mergeStored(persisted).skills).toEqual({});
    }
  });

  test("keeps the 50 most recently written threads", () => {
    for (let index = 0; index < 51; index += 1) {
      setThreadActiveSkill(globalThread(`thread-${index}`), SKILL);
    }
    setThreadActiveSkill(globalThread("thread-1"), SKILL);
    setThreadActiveSkill(globalThread("thread-51"), SKILL);

    const keys = Object.keys(useThreadActiveSkillStore.getState().skills);
    expect(keys).toHaveLength(50);
    expect(keys).not.toContain(getChatThreadKey(globalThread("thread-0")));
    expect(keys).not.toContain(getChatThreadKey(globalThread("thread-2")));
    expect(keys).toContain(getChatThreadKey(globalThread("thread-1")));
    expect(keys.at(-1)).toBe(getChatThreadKey(globalThread("thread-51")));
  });

  test("reopens a builder thread with its durable skill after cache eviction", () => {
    const builder = globalThread("builder");
    setThreadActiveSkill(builder, SKILL);
    for (let index = 0; index < 51; index += 1) {
      setThreadActiveSkill(globalThread(`newer-${index}`), SKILL);
    }
    const cached =
      useThreadActiveSkillStore.getState().skills[getChatThreadKey(builder)];
    expect(cached).toBeUndefined();
    expect(
      resolveThreadActiveSkill(
        {
          threadExists: true,
          lastActivityAt: "2026-07-08T10:00:00.000Z",
          activeSkill: SKILL,
        },
        cached,
      ),
    ).toEqual(SKILL);
  });

  test("saving settings alone preserves the draft skill unless the server supplies one", () => {
    const draft = {
      threadExists: true,
      lastActivityAt: null,
      activeSkill: null,
    };
    expect(resolveThreadActiveSkill(draft, SKILL)).toEqual(SKILL);
    const saved = { skillName: "review" };
    expect(
      resolveThreadActiveSkill({ ...draft, activeSkill: saved }, SKILL),
    ).toEqual(saved);
  });

  test("durable thread state overrides stale cache entries, including ordinary chats", () => {
    expect(
      resolveThreadActiveSkill(
        {
          threadExists: true,
          lastActivityAt: "2026-07-08T10:00:00.000Z",
          activeSkill: null,
        },
        SKILL,
      ),
    ).toBeUndefined();
    const saved = { skillName: "review" };
    expect(
      resolveThreadActiveSkill(
        {
          threadExists: true,
          lastActivityAt: "2026-07-08T10:00:00.000Z",
          activeSkill: saved,
        },
        SKILL,
      ),
    ).toEqual(saved);
    expect(
      resolveThreadActiveSkill(
        { threadExists: false, lastActivityAt: null, activeSkill: null },
        SKILL,
      ),
    ).toEqual(SKILL);
  });

  test("a stored list over the cap keeps its newest entries", () => {
    const stored = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`global:t-${index}`, SKILL]),
    );
    const keys = Object.keys(mergeStored({ skills: stored }).skills);
    expect(keys).toHaveLength(50);
    expect(keys.at(0)).toBe("global:t-10");
  });
});

// A surface learns a thread's skill only from the thread it read, so the
// key it read under must be the key its skill-carrying runtime uses.
test("a thread's skill leaves its cache key unchanged", () => {
  const threadRef = globalThread("thread-1");
  const queryKey = (context: ChatThreadOptionsContext) =>
    chatThreadOptions({
      activeOrganizationId: "org-1",
      context,
      key: threadRef,
    }).queryKey;

  expect(
    queryKey({ allowMissingThread: true, getActiveSkill: () => SKILL }),
  ).toEqual(queryKey({ allowMissingThread: true }));
});

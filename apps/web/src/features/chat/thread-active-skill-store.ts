import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import type { BuiltInSkillId } from "@stll/skills";

import {
  type ActiveSkillChatContext,
  isActiveSkillContext,
} from "@/components/inspector/inspector-active-skill";
import { browserStateStorage } from "@/lib/account/browser-storage";
import {
  followStorageOwner,
  userScopedStateStorage,
} from "@/lib/account/user-scoped-storage";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { getChatThreadKey } from "@/lib/chat-thread-ref";

/** The built-in skill that interviews a user and saves a playbook. */
export const PLAYBOOK_BUILDER_SKILL_NAME =
  "playbook-builder" as const satisfies BuiltInSkillId;

/** The built-in skill that researches, writes and saves a skill. */
export const SKILL_BUILDER_SKILL_NAME =
  "skill-builder" as const satisfies BuiltInSkillId;

const MAX_THREAD_ACTIVE_SKILLS = 50;
const MAX_THREAD_KEY_LENGTH = 256;

/**
 * Cached skill selections for drafts and inspector handoffs. Existing
 * threads restore their authoritative skill from the server.
 */
type PersistedThreadActiveSkillState = {
  /** Oldest first; a write moves its thread to the end. */
  skills: Record<string, ActiveSkillChatContext>;
};

type ThreadActiveSkillStore = PersistedThreadActiveSkillState & {
  setSkill: (threadKey: string, skill: ActiveSkillChatContext) => void;
};

const retainNewest = (
  entries: readonly (readonly [string, ActiveSkillChatContext])[],
): Record<string, ActiveSkillChatContext> =>
  Object.fromEntries(entries.slice(-MAX_THREAD_ACTIVE_SKILLS));

const readPersistedState = (
  persisted: unknown,
): PersistedThreadActiveSkillState => {
  if (
    typeof persisted !== "object" ||
    persisted === null ||
    !("skills" in persisted) ||
    typeof persisted.skills !== "object" ||
    persisted.skills === null
  ) {
    return { skills: {} };
  }
  const valid: [string, ActiveSkillChatContext][] = [];
  for (const [threadKey, skill] of Object.entries(persisted.skills)) {
    if (
      threadKey.length <= MAX_THREAD_KEY_LENGTH &&
      isActiveSkillContext(skill)
    ) {
      valid.push([threadKey, skill]);
    }
  }
  return { skills: retainNewest(valid) };
};

export const useThreadActiveSkillStore = create<ThreadActiveSkillStore>()(
  persist(
    (set) => ({
      skills: {},
      setSkill: (threadKey, skill) => {
        set((state) => {
          const retained = Object.entries(state.skills).filter(
            ([key]) => key !== threadKey,
          );
          retained.push([threadKey, skill]);
          return { skills: retainNewest(retained) };
        });
      },
    }),
    {
      name: "stella.chat.threadActiveSkill",
      storage: createJSONStorage(() =>
        userScopedStateStorage(browserStateStorage("local")),
      ),
      partialize: ({ skills }) => ({ skills }),
      version: 1,
      merge: (persisted, current) => ({
        ...current,
        ...readPersistedState(persisted),
      }),
    },
  ),
);

followStorageOwner(useThreadActiveSkillStore);

const selectionKey = (threadKey: string, organizationId: string) =>
  `${organizationId}:${threadKey}`;

export const setThreadActiveSkill = (
  threadRef: ChatThreadRef,
  skill: ActiveSkillChatContext,
  organizationId?: string,
): void => {
  const threadKey = getChatThreadKey(threadRef);
  useThreadActiveSkillStore
    .getState()
    .setSkill(
      organizationId === undefined
        ? threadKey
        : selectionKey(threadKey, organizationId),
      skill,
    );
};

/** Linked selections belong to the organization that authorized them. */
export const readThreadActiveSkill = (
  skills: PersistedThreadActiveSkillState["skills"],
  threadKey: string,
  organizationId: string,
) => skills[selectionKey(threadKey, organizationId)] ?? skills[threadKey];

export const useThreadActiveSkill = (
  threadRef: ChatThreadRef,
  organizationId: string,
): ActiveSkillChatContext | undefined => {
  const threadKey = getChatThreadKey(threadRef);
  return useThreadActiveSkillStore((state) =>
    readThreadActiveSkill(state.skills, threadKey, organizationId),
  );
};

/** Saving model or search settings creates a row before the first message. */
export const resolveThreadActiveSkill = (
  thread: {
    threadExists: boolean;
    lastActivityAt: string | null;
    activeSkill: ActiveSkillChatContext | null;
  },
  cachedSkill: ActiveSkillChatContext | undefined,
): ActiveSkillChatContext | undefined =>
  thread.activeSkill ??
  (thread.threadExists && thread.lastActivityAt !== null
    ? undefined
    : cachedSkill);

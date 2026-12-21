import { create } from "zustand";

type ThreadSavedSkillState = {
  /** The skill each open chat last saved, by thread. */
  savedSkillIds: Readonly<Record<string, string>>;
  recordSavedSkill: (threadId: string, skillId: string) => void;
};

/**
 * Which skill a chat has saved, for the page that opened the chat to build
 * one. In memory only: a reopened chat reads it from its own messages again.
 */
export const useThreadSavedSkillStore = create<ThreadSavedSkillState>()(
  (set) => ({
    savedSkillIds: {},
    recordSavedSkill: (threadId, skillId) =>
      set((state) =>
        state.savedSkillIds[threadId] === skillId
          ? state
          : { savedSkillIds: { ...state.savedSkillIds, [threadId]: skillId } },
      ),
  }),
);

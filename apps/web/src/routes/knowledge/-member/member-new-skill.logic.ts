import type { InspectorTab } from "@/components/inspector/inspector-store-types";
import { SKILL_BUILDER_SKILL_NAME } from "@/features/chat/thread-active-skill-store";
import type { ChatThreadId } from "@/lib/chat-thread-ref";

const buildChats = (tabs: readonly InspectorTab[]) =>
  tabs.filter(
    (tab) =>
      tab.type === "chat" &&
      tab.activeSkill?.skillName === SKILL_BUILDER_SKILL_NAME,
  );

type ResolveBuildThreadArgs = {
  freshThread: ChatThreadId;
  /** The chat the address names. */
  requestedThread: string | undefined;
  tabs: readonly InspectorTab[];
};

/**
 * The chat a visit to the page builds in. The address names a chat only while
 * that chat is open and builds a skill: any other conversation keeps the skill
 * it runs with. Without one, a build chat nobody has sent a message in is
 * continued, so what was typed there stays and no empty chats pile up.
 */
export const resolveBuildThread = ({
  freshThread,
  requestedThread,
  tabs,
}: ResolveBuildThreadArgs): string => {
  const open = buildChats(tabs);
  const continued =
    open.find(({ id }) => id === requestedThread) ??
    open.findLast((tab) => tab.type === "chat" && tab.started === undefined);
  return continued?.id ?? freshThread;
};

type FollowedBuildThreadArgs = {
  activeId: string | null;
  tabs: readonly InspectorTab[];
  threadId: string;
};

/**
 * The open chat the page follows: its own, or, once that one is gone, the
 * build chat in front. Starting over in the chat gives its tab a new thread.
 */
export const followedBuildThread = ({
  activeId,
  tabs,
  threadId,
}: FollowedBuildThreadArgs): string | undefined => {
  const open = buildChats(tabs);
  return (
    open.find(({ id }) => id === threadId) ??
    open.find(({ id }) => id === activeId)
  )?.id;
};

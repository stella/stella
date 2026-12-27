import type { SkillBuildChat } from "@stll/api-contract/skill-build";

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
  previous?: { threadId: ChatThreadId; started: boolean } | undefined;
  freshThread: ChatThreadId;
  /** The chat the address names. */
  requestedThread: string | undefined;
  tabs: readonly InspectorTab[];
};

type BuildThread =
  | {
      /** An address without a thread names the draft or a fresh chat. */
      type: "unnamed";
      verifyOnReturn?: true;
      threadId: string;
    }
  | {
      /** The open build chat the address names. */
      type: "open";
      threadId: string;
    }
  | {
      /** A chat that is not open; the server knows whether it builds a skill. */
      type: "linked";
      threadId: string;
    };

/**
 * The chat a visit to the page builds in: the one the address names, open or
 * not. Without one, a build chat nobody has sent a message in is continued, so
 * what was typed there stays and no empty chats pile up.
 */
export const resolveBuildThread = ({
  freshThread,
  previous,
  requestedThread,
  tabs,
}: ResolveBuildThreadArgs): BuildThread => {
  const open = buildChats(tabs);
  if (requestedThread !== undefined) {
    return {
      type:
        open.some(({ id }) => id === requestedThread) ||
        (previous?.threadId === requestedThread && !previous.started)
          ? "open"
          : "linked",
      threadId: requestedThread,
    };
  }
  const unsent = open.findLast(
    (tab) => tab.type === "chat" && tab.started === undefined,
  );
  if (!unsent && previous?.started) {
    return {
      type: "unnamed",
      threadId: previous.threadId,
      verifyOnReturn: true,
    };
  }
  return {
    type: "unnamed",
    threadId: unsent?.id ?? previous?.threadId ?? freshThread,
  };
};

type LinkedThreadRead = {
  chat: SkillBuildChat;
  /** The latest read failed; `chat` is what an earlier one answered. */
  hasFailed: boolean;
  isFetchedThisVisit: boolean;
  isFetching: boolean;
};

/**
 * What to do with a chat the address names. An earlier answer is enough to
 * open it, but only one read on this visit may replace it with a new chat.
 */
export const linkedThreadState = ({
  chat,
  hasFailed,
  isFetchedThisVisit,
  isFetching,
}: LinkedThreadRead): "failed" | "open" | "pending" | "unavailable" => {
  if (chat === "build") {
    return "open";
  }
  if (isFetching) {
    return "pending";
  }
  if (hasFailed) {
    return "failed";
  }
  return isFetchedThisVisit ? "unavailable" : "pending";
};

type FollowedBuildThreadArgs = {
  activeId: string | null;
  tabs: readonly InspectorTab[];
  /** The chat the address names. */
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

/**
 * The chat the address has to name instead of `threadId`, so that a reload
 * returns to the chat that is open; undefined when it names it already, or
 * when no build chat is open and the page keeps showing its last one.
 */
export const threadToAddress = (
  followed: FollowedBuildThreadArgs,
): string | undefined => {
  const open = followedBuildThread(followed);
  return open === followed.threadId ? undefined : open;
};

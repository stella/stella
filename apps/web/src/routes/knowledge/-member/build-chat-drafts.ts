import { isChatDraftEmpty, useChatDraftStore } from "@/lib/chat-draft-store";
import { type ChatThreadId, getChatThreadKey } from "@/lib/chat-thread-ref";

type Builder = { organizationId: string; userId: string };
type Visit = Builder & { threadId: ChatThreadId; started: boolean };

// Keep only references in this window. Read the composer on return, after
// its final edit has flushed, even when navigation followed the last key.
const visits = new Map<ChatThreadId, Visit>();

const hasDraft = (threadId: ChatThreadId) =>
  !isChatDraftEmpty(
    useChatDraftStore
      .getState()
      .getDraft(getChatThreadKey({ scope: "global", threadId })),
  );

export const rememberBuildChat = (visit: Visit) => {
  const prior = visits.get(visit.threadId);
  for (const id of visits.keys()) {
    if (id === visit.threadId || !hasDraft(id)) {
      visits.delete(id);
    }
  }
  // A tab can close before the build read catches up with its first send.
  const started =
    visit.started ||
    (prior?.started === true &&
      prior.organizationId === visit.organizationId &&
      prior.userId === visit.userId);
  visits.set(visit.threadId, { ...visit, started });
};

export const previousBuildChat = (
  owner: Builder,
  requestedThread: string | undefined,
) =>
  Array.from(visits.values()).findLast(
    (visit) =>
      visit.organizationId === owner.organizationId &&
      visit.userId === owner.userId &&
      (requestedThread === undefined
        ? hasDraft(visit.threadId)
        : visit.threadId === requestedThread),
  );

import { useRef, useState } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import {
  canSendInThread,
  type ChatThreadSeat,
  isThreadShared,
  type QueuedMessageRights,
  queuedMessageRights,
  threadPersonName,
  threadSeatOf,
  viewerActsOnTurn,
} from "@stll/api-contract/chat-thread-seat";
import {
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  type ChatThreadAccess,
  type ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";
import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";

import { useOpenThread } from "@/components/open-thread";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { answeredRefusal } from "@/state/chat-attachments";
import type { SendRefusal } from "@/state/chat-attachments";
import type { ChatEntry, ChatMessagesPage } from "@/state/chat-messages";
import {
  chatThreadPersonOf,
  continueInOwnChat,
  namedPeople,
} from "@/state/chat-thread-shares";
import { listMemberCandidates } from "@/state/matters";
import type { MemberCandidate } from "@/state/matters";

/**
 * Where the signed-in member sits in the thread, as its latest read says,
 * and which of its turns are theirs to act on: a turn is its sender's
 * alone, so only they retry, edit or answer what it asks. A
 * message the page does not name yet is one on its way from this phone.
 */
export const useThreadSeat = ({
  firstPage,
  source,
}: {
  firstPage: Pick<ChatMessagesPage, "access" | "authorship">;
  source: AccessTokenSource;
}): {
  readonly access: ChatThreadAccess;
  readonly seat: ChatThreadSeat;
  /** Whether anyone besides its owner reads the thread now. */
  readonly shared: boolean;
  readonly actsOn: (entry: ChatEntry | undefined) => boolean;
  /** What the member may do with a message someone queued. */
  readonly queuedRightsOf: (senderUserId: string) => QueuedMessageRights;
  /**
   * Who a user id is in this chat, as far as the phone knows (the
   * organization's members, read once the chat is shared, and everyone the
   * chat's pages named); undefined while the chat names no one.
   */
  readonly personOf:
    ((userId: string) => ChatThreadPerson | undefined) | undefined;
  /** The signed-in member as this chat names them, once known. */
  readonly self: ChatThreadPerson | undefined;
  /**
   * Takes the thread's latest read; true when it was shared or private and
   * no longer is, so every loaded page names its authors anew.
   */
  readonly read: (
    page: Pick<ChatMessagesPage, "access" | "authorship">,
  ) => boolean;
  /** Learns who an older page names; the seat itself stays as it was. */
  readonly readOlder: (authorship: ChatMessagesPage["authorship"]) => void;
} => {
  const [access, setAccess] = useState(firstPage.access);
  const [named, setNamed] = useState(() =>
    namedPeople(new Map(), firstPage.authorship),
  );
  // The organization's members: undefined until read, null when the member
  // may not read them (the chat's own pages name its people then).
  const [members, setMembers] = useState<
    readonly MemberCandidate[] | null | undefined
  >();
  const membersAsked = useRef(false);
  const readMembers = () => {
    if (membersAsked.current) {
      return;
    }
    membersAsked.current = true;
    void (async () => {
      const read = await listMemberCandidates({ fetch, source });
      setMembers(Result.isOk(read) ? read.value : null);
    })();
  };
  useMountEffect(() => {
    if (isThreadShared(firstPage.access)) {
      readMembers();
    }
  });
  // A session another transition owns names no one, so no turn is theirs.
  const viewerUserId = source.session()?.userId ?? "";
  const seat = threadSeatOf(access);
  const shared = isThreadShared(access);
  // A chat others wrote in keeps naming them once no one else reads it.
  const namesPeople = shared || named.size > 0;
  const personOf = (userId: string) =>
    chatThreadPersonOf({ members, named, userId });
  return {
    access,
    seat,
    shared,
    personOf: namesPeople ? personOf : undefined,
    self:
      namesPeople && viewerUserId !== "" ? personOf(viewerUserId) : undefined,
    queuedRightsOf: (senderUserId) =>
      queuedMessageRights({ seat, senderUserId, viewerUserId }),
    // A viewer acts on no turn, not even one they sent before their share
    // became view-only.
    actsOn: (entry) =>
      canSendInThread(seat) &&
      viewerActsOnTurn({
        authorOf: entry?.author ?? null,
        viewerUserId,
      }),
    // An older page only adds people: those a later read named stay as
    // that read named them.
    readOlder: (older) => {
      setNamed(
        (known) => new Map([...namedPeople(new Map(), older), ...known]),
      );
    },
    read: (page) => {
      setAccess(page.access);
      setNamed((known) => namedPeople(known, page.authorship));
      const sharedNow = isThreadShared(page.access);
      if (sharedNow) {
        readMembers();
      }
      return sharedNow !== shared;
    },
  };
};

/**
 * Orders reads that overlap: each started read gets a check that answers
 * whether it is still the newest, so an overtaken read shows nothing.
 */
export const useNewestRead = (): (() => () => boolean) => {
  const newest = useRef(0);
  return useLatestCallback(() => {
    newest.current += 1;
    const mine = newest.current;
    return () => mine === newest.current;
  });
};

/**
 * Whether a co-worker's send was refused by the shared scope lock, so the
 * composer offers the viewer's way out, Continue in my own chat; the
 * notice itself says to ask the owner, so nobody else's send offers it.
 */
export const scopeLockedFor = (
  seat: ChatThreadSeat,
  refusal: SendRefusal | undefined,
): boolean => {
  const answered = answeredRefusal(refusal);
  return (
    seat.type === "cowork" &&
    typeof answered === "object" &&
    answered.type === "shared-chat" &&
    answered.code === CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked
  );
};

type ThreadScope = {
  readonly matterId: string | undefined;
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

/**
 * Copies a chat shared with the reader, whole, into a private chat of their
 * own and opens it. A retry after a lost answer reuses the copy's id, kept
 * with the chat it copies, so it never makes two copies.
 */
const useContinueInOwnChat = ({ matterId, source, threadId }: ThreadScope) => {
  const t = useTranslations("chat");
  const openThread = useOpenThread();
  const { end } = useSession();
  const pendingCopy = useRef<{
    sourceThreadId: string;
    newThreadId: string;
  } | null>(null);
  const [state, setState] = useState<"idle" | "copying" | "failed">("idle");

  const start = async () => {
    const pending = pendingCopy.current;
    const copy =
      pending?.sourceThreadId === threadId
        ? pending
        : { sourceThreadId: threadId, newThreadId: randomUUID() };
    pendingCopy.current = copy;
    setState("copying");
    const result = await continueInOwnChat({
      fetch,
      matterId,
      newThreadId: copy.newThreadId,
      source,
      threadId,
    });
    if (Result.isError(result)) {
      if (result.error._tag === "SignedOutError") {
        end(source);
        return;
      }
      setState("failed");
      return;
    }
    pendingCopy.current = null;
    setState("idle");
    openThread({
      matterId,
      threadId: result.value.threadId,
      title:
        result.value.title.trim() === "" ? t("untitled") : result.value.title,
    });
  };

  return { start, state };
};

/** "Continue in my own chat", and why the last try did not, if it did not. */
export const ContinueInOwnChatButton = (scope: ThreadScope) => {
  const t = useTranslations("chat.share");
  const copy = useContinueInOwnChat(scope);
  return (
    <View className="items-center gap-1">
      <Button
        loading={copy.state === "copying"}
        onPress={() => {
          void copy.start();
        }}
        size="sm"
        variant="outline"
      >
        {t("continueInOwnChat")}
      </Button>
      {copy.state === "failed" ? (
        <Text variant="error">{t("continueFailed")}</Text>
      ) : null}
    </View>
  );
};

/**
 * Where the composer sits in a chat the reader can only read: who can send
 * in it, and the way to carry on in a chat of their own.
 */
export const ChatThreadViewOnlyFooter = ({
  owner,
  ...scope
}: ThreadScope & { owner: ChatThreadPerson }) => {
  const t = useTranslations("chat.share");
  const name = threadPersonName(owner);
  return (
    <View className="gap-2 px-3 py-3" testID="chat-view-only-footer">
      <Text className="text-center" variant="caption">
        {name === null
          ? t("readerFooterFormerOwner")
          : t("readerFooter", { name })}
      </Text>
      <ContinueInOwnChatButton {...scope} />
    </View>
  );
};
